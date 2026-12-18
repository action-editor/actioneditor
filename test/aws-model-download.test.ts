import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, existsSync, readlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildManifest } from "../workers/aws/ai-image-video/models-manifest.mjs";
import { bucketRegion, entitled, handle, presignGet, verifyDocument } from "../workers/aws/model-links/handler.mjs";
import { groupForPath, groupsForJob, holdDownload, missingGroups, requestGroups, waitForModels } from "../workers/gpu-panel/model-download.mjs";

test("model files fall into the groups the jobs need", () => {
	assert.equal(groupForPath("comfy-models/diffusion_models/qwen_image_fp8_e4m3fn.safetensors"), "image");
	assert.equal(groupForPath("comfy-models/vae/qwen_image_vae.safetensors"), "image");
	assert.equal(groupForPath("comfy-models/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors"), "image");
	assert.equal(groupForPath("comfy-models/diffusion_models/flux-2-klein-4b-fp8.safetensors"), "edit");
	assert.equal(groupForPath("comfy-models/text_encoders/qwen_3_4b.safetensors"), "edit");
	assert.equal(groupForPath("comfy-models/loras/wan2.2_i2v_A14b_low_noise_lora_rank64_lightx2v_4step_1022.safetensors"), "video");
	assert.equal(groupForPath("comfy-models/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors"), "video");
	assert.equal(groupForPath("comfy-models/diffusion_models/wan2.2_s2v_14B_fp8_scaled.safetensors"), "talking");
	assert.equal(groupForPath("comfy-models/text_encoders/models_t5_umt5-xxl-enc-bf16.pth"), "talking");
	assert.equal(groupForPath("comfy-models/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors"), "t2v");
	assert.equal(groupForPath("comfy-models/trellis/dinov2_vitl14_reg4_pretrain.pth"), "mesh");
	assert.equal(groupForPath("comfy-models/rembg/u2net.onnx"), "other", "no cutout group: U²-Net is gone (D18)");
	assert.equal(groupForPath("hf-cache/hub/blobs/59/59c2"), "voice");
	assert.equal(groupForPath("comfy-models/put_here.txt"), "other");
	assert.deepEqual(groupsForJob("txt2img"), ["image"]);
	assert.deepEqual(groupsForJob("narrate", {}), []);
	assert.deepEqual(groupsForJob("narrate", { refAudio: "x" }), ["voice"]);
	assert.ok(groupsForJob("interview").includes("other"));
	// An account still waits for its own models, not the whole download.
	assert.deepEqual(groupsForJob("fleet_still", { stillTool: "editor_generate_image", stillArgs: {} }), ["image"]);
	assert.deepEqual(groupsForJob("fleet_still", { stillArgs: { removeBackground: true } }), ["image"]);
	assert.deepEqual(groupsForJob("fleet_still", { stillTool: "editor_compose_image", stillArgs: {} }), ["image", "edit"]);
	assert.deepEqual(groupsForJob("product_mesh"), ["image", "edit", "mesh"]);
});

test("a job waits for its groups, asks for them first, and stops on a download error", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ec-models-"));
	// No status file: the image with the weights built in waits for nothing.
	await waitForModels(dir, ["image"]);
	writeFileSync(join(dir, ".status.json"), JSON.stringify({ state: "downloading", doneBytes: 5e9, totalBytes: 134e9, groups: { image: "waiting" } }));
	assert.deepEqual(missingGroups(dir, ["image", "edit"]), ["image", "edit"]);
	requestGroups(dir, ["edit"]);
	const phases: string[] = [];
	let ticks = 0;
	await waitForModels(dir, ["image"], {
		pollMs: 1,
		onProgress: (p) => phases.push(p),
		sleep: async () => {
			ticks++;
			if (ticks === 2) writeFileSync(join(dir, ".status.json"), JSON.stringify({ state: "downloading", groups: { image: "done" } }));
		},
	});
	assert.match(phases[0], /Downloading models for Text to image \(5 of 134 GB/);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, ".wanted.json"), "utf8")).groups, ["image", "edit"]);
	writeFileSync(join(dir, ".status.json"), JSON.stringify({ state: "error", error: "disk too small", groups: {} }));
	await assert.rejects(waitForModels(dir, ["edit"], { sleep: async () => {} }), /disk too small/);
});

test("the manifest lists files with size, checksum and group, and links as they are", async () => {
	const root = mkdtempSync(join(tmpdir(), "ec-store-"));
	mkdirSync(join(root, "comfy-models/vae"), { recursive: true });
	mkdirSync(join(root, "hf-cache/hub/blobs"), { recursive: true });
	mkdirSync(join(root, "hf-cache/hub/snapshots"), { recursive: true });
	writeFileSync(join(root, "comfy-models/vae/qwen_image_vae.safetensors"), "vae");
	writeFileSync(join(root, "hf-cache/hub/blobs/abc"), "blob");
	symlinkSync("../blobs/abc", join(root, "hf-cache/hub/snapshots/model.bin"));
	writeFileSync(join(root, ".status.json"), "{}");
	const m = await buildManifest(root, { version: "v1" });
	assert.equal(m.totalBytes, 7);
	assert.deepEqual(m.links, [{ path: "hf-cache/hub/snapshots/model.bin", link: "../blobs/abc" }]);
	const vae = m.files.find((f) => f.path.endsWith("qwen_image_vae.safetensors"));
	assert.ok(vae);
	assert.equal(vae.group, "image");
	assert.equal(vae.sha256, createHash("sha256").update("vae").digest("hex"));
	assert.ok(!m.files.some((f) => f.path === ".status.json"));
});

test("presigned GET matches AWS's own example", () => {
	// "Authenticating Requests: Using Query Parameters (AWS Signature Version 4)", Amazon S3 API reference.
	const url = presignGet({
		bucket: "examplebucket",
		region: "us-east-1",
		host: "examplebucket.s3.amazonaws.com",
		key: "test.txt",
		credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
		expires: 86400,
		now: new Date("2013-05-24T00:00:00Z"),
	});
	assert.match(url, /X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404$/);
});

function signedDoc(doc: Record<string, unknown>) {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const document = JSON.stringify(doc, null, 2);
	const signature = createSign("RSA-SHA256").update(document).sign(privateKey, "base64");
	const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
	return { document, signature, certs: { [String(doc.region)]: pem } };
}

test("links only for a verified document from our listing or our own account", async () => {
	const doc = { accountId: "111122223333", region: "eu-north-1", instanceId: "i-1", marketplaceProductCodes: ["abc123"] };
	const { document, signature, certs } = signedDoc(doc);
	assert.equal(verifyDocument(document, signature, certs).ok, true);
	assert.equal(verifyDocument(document.replace("i-1", "i-2"), signature, certs).ok, false);
	assert.equal(verifyDocument(document, signature, {}).ok, false);
	assert.equal(entitled(doc, { PRODUCT_CODES: "abc123" }), true);
	assert.equal(entitled(doc, { PRODUCT_CODES: "zzz", TEST_ACCOUNTS: "111122223333" }), true);
	assert.equal(entitled(doc, { PRODUCT_CODES: "zzz" }), false);
	const buckets = { "us-east-1": "b-use1", "eu-central-1": "b-euc1" };
	assert.equal(bucketRegion("eu-north-1", buckets), "eu-central-1");
	assert.equal(bucketRegion("us-east-1", buckets), "us-east-1");
	const env = { PRODUCT_CODES: "abc123", BUCKETS: JSON.stringify(buckets), AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "secret", AWS_SESSION_TOKEN: "tok" };
	const ok = await handle({ body: JSON.stringify({ document, signature, version: "v1", paths: ["comfy-models/vae/a.safetensors"] }) }, { env, certs, now: () => new Date("2026-11-27T00:00:00Z") });
	assert.equal(ok.statusCode, 200);
	const body = JSON.parse(ok.body);
	assert.equal(body.region, "eu-central-1");
	assert.match(body.urls["comfy-models/vae/a.safetensors"], /^https:\/\/b-euc1\.s3\.eu-central-1\.amazonaws\.com\/models\/v1\/comfy-models\/vae\/a\.safetensors\?.*X-Amz-Security-Token=tok/);
	const denied = await handle({ body: JSON.stringify({ document, signature, version: "v1", paths: [] }) }, { env: { ...env, PRODUCT_CODES: "other" }, certs });
	assert.equal(denied.statusCode, 403);
	const traversal = await handle({ body: JSON.stringify({ document, signature, version: "v1", paths: ["../etc/passwd"] }) }, { env, certs });
	assert.equal(traversal.statusCode, 400);
});

test("the first-boot downloader fetches, checks and places every file, wanted groups first", { timeout: 60_000 }, async () => {
	const src = mkdtempSync(join(tmpdir(), "ec-src-"));
	const dest = mkdtempSync(join(tmpdir(), "ec-dest-"));
	const files: Record<string, Buffer> = {
		"comfy-models/diffusion_models/flux-2-klein-4b-fp8.safetensors": Buffer.alloc(3_000_000, 7),
		"comfy-models/vae/qwen_image_vae.safetensors": Buffer.from("vae-bytes"),
		"hf-cache/hub/blobs/abc": Buffer.from("blob"),
	};
	for (const [p, b] of Object.entries(files)) {
		mkdirSync(join(src, p, ".."), { recursive: true });
		writeFileSync(join(src, p), b);
	}
	const manifest = {
		version: "v1",
		totalBytes: Object.values(files).reduce((n, b) => n + b.length, 0),
		files: Object.entries(files).map(([path, b]) => ({ path, size: b.length, sha256: createHash("sha256").update(b).digest("hex"), group: groupForPath(path) })),
		links: [{ path: "hf-cache/hub/snapshots/model.bin", link: "../blobs/abc" }],
	};
	const order: string[] = [];
	const server = createServer((req, res) => {
		const url = new URL(req.url || "/", "http://x");
		if (url.pathname === "/latest/api/token") return res.end("tok");
		if (url.pathname === "/latest/dynamic/instance-identity/document") return res.end('{"region":"us-east-1"}');
		if (url.pathname === "/latest/dynamic/instance-identity/signature") return res.end("sig");
		if (url.pathname === "/links") {
			let raw = "";
			req.on("data", (c) => (raw += c));
			req.on("end", () => {
				const { paths } = JSON.parse(raw);
				const port = (server.address() as { port: number }).port;
				res.end(JSON.stringify({ region: "us-east-1", urls: Object.fromEntries(paths.map((p: string) => [p, `http://127.0.0.1:${port}/s3/${p}`])) }));
			});
			return;
		}
		if (url.pathname.startsWith("/s3/")) {
			const p = url.pathname.slice(4);
			if (!order.includes(p)) order.push(p);
			const b = files[p];
			const m = /bytes=(\d+)-(\d+)/.exec(String(req.headers.range));
			const [a, z] = m ? [Number(m[1]), Number(m[2])] : [0, b.length - 1];
			// The first piece of each file answers last, so later pieces pile up ahead of
			// the writer: a fixed buffer full of them deadlocked the first downloader.
			const send = () => {
				res.writeHead(206);
				res.end(b.subarray(a, z + 1));
			};
			if (a === 0 && b.length > 65536) setTimeout(send, 400);
			else send();
			return;
		}
		res.writeHead(404).end();
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	const cfgDir = mkdtempSync(join(tmpdir(), "ec-cfg-"));
	writeFileSync(join(cfgDir, "manifest.json"), JSON.stringify(manifest));
	writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ linkUrl: `http://127.0.0.1:${port}/links` }));
	writeFileSync(join(dest, ".wanted.json"), JSON.stringify({ groups: ["edit"] }));
	const code = await new Promise<number>((resolve) => {
		const child = spawn("python3", ["workers/aws/ai-image-video/ec-models-fetch.py"], {
			env: { ...process.env, EC_MODELS_DIR: dest, EC_MODELS_MANIFEST: join(cfgDir, "manifest.json"), EC_MODELS_CONFIG: join(cfgDir, "config.json"), EC_IMDS: `http://127.0.0.1:${port}`, EC_MODELS_WORKERS: "3", EC_MODELS_CHUNK: "65536" },
			stdio: "inherit",
		});
		child.on("exit", (c) => resolve(c ?? 1));
	});
	server.close();
	assert.equal(code, 0);
	for (const [p, b] of Object.entries(files)) assert.deepEqual(readFileSync(join(dest, p)), b);
	assert.equal(readlinkSync(join(dest, "hf-cache/hub/snapshots/model.bin")), "../blobs/abc");
	assert.equal(order[0], "comfy-models/diffusion_models/flux-2-klein-4b-fp8.safetensors");
	const status = JSON.parse(readFileSync(join(dest, ".status.json"), "utf8"));
	assert.equal(status.state, "done");
	assert.equal(status.doneBytes, manifest.totalBytes);
	assert.ok(existsSync(join(dest, ".manifest.json")));
	assert.equal(missingGroups(dest, ["image", "edit", "voice"]).length, 0);
});

test("a running job holds the download, and the hold ends with the job or after HOLD_MAX", () => {
	const dir = mkdtempSync(join(tmpdir(), "ec-hold-"));
	// Nothing downloads (weights built in, or the download finished): no hold file.
	holdDownload(dir, "j0")();
	assert.equal(existsSync(join(dir, ".busy.json")), false);
	writeFileSync(join(dir, ".status.json"), JSON.stringify({ state: "done", groups: {} }));
	holdDownload(dir, "j0")();
	assert.equal(existsSync(join(dir, ".busy.json")), false);
	writeFileSync(join(dir, ".status.json"), JSON.stringify({ state: "downloading", groups: {} }));
	const release = holdDownload(dir, "j1");
	assert.equal(JSON.parse(readFileSync(join(dir, ".busy.json"), "utf8")).jobId, "j1");
	release();
	assert.equal(existsSync(join(dir, ".busy.json")), false);

	// The downloader's side: held while the file is fresh, for at most HOLD_MAX per job.
	const py = `
import importlib.util, json, os, sys, time
spec = importlib.util.spec_from_file_location("fetch", "workers/aws/ai-image-video/ec-models-fetch.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
class S:
    def update(self, **kw): pass
path = os.path.join(sys.argv[1], ".busy.json")
t = [time.time()]
h = m.Hold(S(), path=path, now=lambda: t[0], sleep=lambda s: None)
out = [h.held()]
json.dump({"jobId": "a"}, open(path, "w"))
out.append(h.held())
t[0] += 30; os.utime(path, (t[0], t[0])); out.append(h.held())
t[0] += m.HOLD_MAX; os.utime(path, (t[0], t[0])); out.append(h.held())
json.dump({"jobId": "b"}, open(path, "w")); os.utime(path, (t[0], t[0])); out.append(h.held())
t[0] += m.HOLD_FRESH + 1; out.append(h.held())
print(json.dumps(out))
`;
	const r = spawnSync("python3", ["-c", py, dir], { encoding: "utf8" });
	assert.equal(r.status, 0, r.stderr);
	// no file, fresh, still fresh, past HOLD_MAX, a new job, stale (panel gone)
	assert.deepEqual(JSON.parse(r.stdout), [false, true, true, false, true, false]);
});
