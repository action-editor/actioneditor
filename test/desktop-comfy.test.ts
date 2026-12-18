/**
 * Local AI in the desktop app (the desktop ComfyUI plan, stage 1): the
 * requirements table, the probe and checklist, the extra model paths file,
 * the job API's form handling, and a locked workflow sent to a ComfyUI that
 * is not this box's own (setComfyOrigin + opts.graph). The ComfyUI is a small
 * fake on a loopback port: no GPU, no Python.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { buildChecklist, type ComfyFacts, comfyFolderFromPaths, comfyPlatform, listensOnNetwork, parseSystemStats, probeComfy } from "../lib/desktop/comfy/checklist";
import { featureById, LOCAL_AI_FEATURES, modelFoldersNeeded } from "../lib/desktop/comfy/features";
import { imageSize, LOCAL_KEY_PATTERN, localInfo, publicLocalJob, workflowRuns } from "../lib/desktop/comfy/job-api";
import {
	comfyDesktopBasePath,
	comfyDesktopConfigPath,
	MODEL_PATHS_KEY,
	modelPathsEntry,
	modelPathsFileFor,
	normalizeComfyOrigin,
	withModelPathsEntry,
	withoutModelPathsEntry,
} from "../lib/desktop/comfy/model-paths";
import txt2imgWorkflow from "../workers/ai-image-video/comfy/workflows/txt2img.json";
import { runLockedWorkflow, setComfyOrigin } from "../workers/ai-image-video/src/comfy-runtime.mjs";

const GB = 2 ** 30;
const generate = featureById("generate-image");
const edit = featureById("edit-image");

function facts(over: Partial<ComfyFacts> = {}): ComfyFacts {
	const all = new Set(LOCAL_AI_FEATURES.flatMap((f) => f.nodes));
	const models: Record<string, string[]> = {};
	for (const feature of LOCAL_AI_FEATURES) {
		for (const file of feature.files) (models[file.folder] ??= []).push(file.name);
	}
	return {
		version: "0.3.60",
		os: "posix",
		python: "3.12.9",
		torch: "2.7.1+cu128",
		ramGb: 64,
		devices: [{ name: "cuda:0 NVIDIA GeForce RTX 4090 : cudaMallocAsync", type: "cuda", vramGb: 24 }],
		argv: ["/home/me/ComfyUI/main.py", "--port", "8188"],
		nodes: all,
		models,
		...over,
	};
}

test("the requirements table comes from the boxes' own stack plan and workflows", () => {
	assert.ok(generate?.built && edit?.built);
	assert.ok(generate.nodes.includes("KSampler") || generate.nodes.length > 3, "txt2img lists its nodes");
	assert.ok(generate.files.some((f) => f.name.startsWith("qwen_image")), "Qwen-Image weights are listed");
	assert.ok(edit.files.some((f) => /klein/.test(f.name)), "klein weights are listed");
	for (const file of [...generate.files, ...edit.files]) {
		assert.ok(file.minBytes > 0, `${file.name} has a size`);
		assert.match(file.url, /^https:\/\//, `${file.name} comes from https`);
		assert.ok(file.folder && !file.folder.includes(".."), `${file.name} has a model folder`);
	}
	assert.ok(modelFoldersNeeded().includes("diffusion_models"));
	assert.equal(featureById("animate-image")?.built, true, "Animate image on built-in nodes (stage 3)");
	assert.equal(featureById("talking-video")?.built, true, "Talking video on built-in S2V nodes (D14)");
});

test("system stats: fields read, older ComfyUI tolerated", () => {
	const parsed = parseSystemStats({
		system: { os: "nt", python_version: "3.12", comfyui_version: "0.3.60", ram_total: 32 * GB, argv: ["main.py"] },
		devices: [{ name: "cuda:0 NVIDIA GeForce RTX 3060", type: "cuda", vram_total: 12 * GB }],
	});
	assert.equal(parsed.ramGb, 32);
	assert.equal(parsed.devices[0].vramGb, 12);
	assert.equal(comfyPlatform(parsed), "nvidia-windows");
	assert.deepEqual(parseSystemStats(null).devices, []);
	assert.equal(comfyPlatform({ os: "posix", devices: [{ name: "mps", type: "mps", vramGb: 16 }] }), "apple");
	assert.equal(comfyPlatform({ os: "posix", devices: [{ name: "cuda:0 AMD Radeon RX 7900 XTX", type: "cuda", vramGb: 24 }] }), "amd");
});

test("checklist: ready, download, restart, update ComfyUI, not here", () => {
	const ready = buildChecklist(facts());
	assert.equal(ready.rows.find((r) => r.id === "generate-image")?.status, "ready");
	assert.deepEqual([...ready.readyKinds].sort(), ["i2v", "i2v_draft", "image_edit", "image_edit_2511", "product_mesh", "t2v", "talking_s2v", "talking_scene", "txt2img", "video_5b"]);
	const animate = ready.rows.find((r) => r.id === "animate-image");
	assert.deepEqual([animate?.status, animate?.beta], ["ready", true]);
	const talking = ready.rows.find((r) => r.id === "talking-video");
	assert.deepEqual([talking?.status, talking?.beta], ["ready", true]);
	// Mac S2V reads the GGUF variant (stage 4, D12): fp8 files on disk do not count there.
	const macScene = buildChecklist({ ...facts(), os: "posix", devices: [{ name: "mps", type: "mps", vramGb: 64 }] }).rows.find((r) => r.id === "talking-scene");
	assert.deepEqual([macScene?.status, macScene?.beta], ["download", true]);
	assert.ok(macScene?.missingFiles.some((f) => f.name === "Wan2.2-S2V-14B-Q5_K_M.gguf"));

	const noKlein = facts();
	const kleinFile = edit!.files[0];
	noKlein.models = { ...noKlein.models, [kleinFile.folder]: noKlein.models[kleinFile.folder].filter((n) => n !== kleinFile.name) };
	const missing = buildChecklist(noKlein).rows.find((r) => r.id === "edit-image")!;
	assert.equal(missing.status, "download");
	assert.equal(missing.downloadBytes, kleinFile.minBytes);
	// Already in our folder but ComfyUI has not read it yet.
	const restart = buildChecklist(noKlein, new Set([`${kleinFile.folder}/${kleinFile.name}`])).rows.find((r) => r.id === "edit-image")!;
	assert.equal(restart.status, "restart");
	assert.equal(restart.downloadBytes, 0);

	// A file in a subfolder counts (ComfyUI lists "sub/name").
	const nested = facts();
	nested.models[kleinFile.folder] = nested.models[kleinFile.folder].map((n) => (n === kleinFile.name ? `flux2/${n}` : n));
	assert.equal(buildChecklist(nested).rows.find((r) => r.id === "edit-image")?.status, "ready");

	const old = facts({ nodes: new Set() });
	assert.equal(buildChecklist(old).rows.find((r) => r.id === "generate-image")?.status, "update-comfy");
	assert.deepEqual(buildChecklist(old).readyKinds, []);

	const mac = buildChecklist(facts({ devices: [{ name: "mps", type: "mps", vramGb: null }] }));
	const macRow = mac.rows.find((r) => r.id === "generate-image")!;
	assert.deepEqual([macRow.status, macRow.beta], ["download", true]);
	assert.deepEqual(macRow.missingFiles.map((f) => f.name).sort(), ["qwen-image-Q5_K_M.gguf", "qwen_2.5_vl_7b.safetensors"]);

	const small = buildChecklist(facts({ devices: [{ name: "cuda:0 NVIDIA GeForce RTX 3060", type: "cuda", vramGb: 12 }] }));
	assert.equal(small.rows.find((r) => r.id === "generate-image")?.slow, true);
	assert.equal(small.rows.find((r) => r.id === "edit-image")?.slow, false);

	const windows = buildChecklist(facts({ os: "nt" }));
	assert.equal(windows.rows.find((r) => r.id === "generate-image")?.beta, true);
});

test("a ComfyUI that listens on the network is noticed", () => {
	assert.equal(listensOnNetwork(["main.py"]), false);
	assert.equal(listensOnNetwork(["main.py", "--listen"]), true);
	assert.equal(listensOnNetwork(["main.py", "--listen", "--port", "8188"]), true);
	assert.equal(listensOnNetwork(["main.py", "--listen", "127.0.0.1"]), false);
	assert.equal(listensOnNetwork(["main.py", "--listen", "127.0.0.1,0.0.0.0"]), true);
});

test("addresses are kept to this computer", () => {
	assert.equal(normalizeComfyOrigin("127.0.0.1:8188"), "http://127.0.0.1:8188");
	assert.equal(normalizeComfyOrigin("http://localhost:8000/"), "http://localhost:8000");
	assert.equal(normalizeComfyOrigin("http://192.168.1.4:8188"), null);
	assert.equal(normalizeComfyOrigin("http://127.0.0.1:8188/prompt"), null);
	assert.equal(normalizeComfyOrigin("file:///etc/passwd"), null);
	assert.equal(normalizeComfyOrigin(""), null);
});

test("extra model paths file: found, entry added, replaced and removed, theirs kept", () => {
	assert.equal(modelPathsFileFor(["main.py", "--extra-model-paths-config", "/Users/me/Documents/ComfyUI/extra_models_config.yaml"], null), "/Users/me/Documents/ComfyUI/extra_models_config.yaml");
	assert.equal(modelPathsFileFor(["/home/me/ComfyUI/main.py"], null), "/home/me/ComfyUI/extra_model_paths.yaml");
	assert.equal(modelPathsFileFor(["C:\\ComfyUI\\main.py"], null), "C:\\ComfyUI\\extra_model_paths.yaml");
	assert.equal(modelPathsFileFor(["main.py"], "C:\\ComfyUI\\", "\\"), "C:\\ComfyUI\\extra_model_paths.yaml");
	assert.equal(modelPathsFileFor(["main.py"], null), null);

	const entry = modelPathsEntry("C:\\Users\\Me's\\models", ["vae", "diffusion_models", "vae"]);
	assert.equal(entry, `${MODEL_PATHS_KEY}:\n    base_path: 'C:\\Users\\Me''s\\models'\n    diffusion_models: diffusion_models\n    vae: vae\n`);

	const theirs = "# my paths\ncomfyui:\n    base_path: /data/\n    checkpoints: models/checkpoints/\n";
	const added = withModelPathsEntry(theirs, entry);
	assert.ok(added.startsWith(theirs.trimEnd()));
	assert.ok(added.includes(entry));
	const again = withModelPathsEntry(added, modelPathsEntry("/new", ["vae"]));
	assert.equal(again.split(`${MODEL_PATHS_KEY}:`).length, 2, "one entry of ours, replaced in place");
	assert.ok(again.includes("base_path: '/new'"));
	assert.ok(again.includes("checkpoints: models/checkpoints/"));
	assert.equal(withModelPathsEntry(null, entry), entry);
	// Ours in the middle of theirs: what follows stays.
	const middle = withModelPathsEntry(`${entry}\nother:\n    base_path: /x\n`, modelPathsEntry("/y", ["vae"]));
	assert.ok(middle.includes("other:\n    base_path: /x"));
	assert.equal(withoutModelPathsEntry(added)?.trim(), theirs.trim());
	assert.equal(withoutModelPathsEntry(entry), null);
});

test("ComfyUI Desktop's settings file and its base path", () => {
	assert.equal(comfyDesktopConfigPath("darwin", "/Users/me", {}), "/Users/me/Library/Application Support/ComfyUI/config.json");
	assert.equal(comfyDesktopConfigPath("win32", "C:\\Users\\me", { APPDATA: "C:\\Users\\me\\AppData\\Roaming" }), "C:\\Users\\me\\AppData\\Roaming\\ComfyUI\\config.json");
	assert.equal(comfyDesktopConfigPath("linux", "/home/me", {}), "/home/me/.config/ComfyUI/config.json");
	assert.equal(comfyDesktopBasePath('{"installState":"installed","basePath":"/Users/me/Documents/ComfyUI"}'), "/Users/me/Documents/ComfyUI");
	assert.equal(comfyDesktopBasePath("not json"), null);
	assert.equal(comfyDesktopBasePath(null), null);
});

test("job API: forms become workflow runs", () => {
	let n = 0;
	const random = () => (n++ % 10) / 10;
	const runs = workflowRuns("txt2img", { fields: { prompt: " a lake ", count: "3", width: "1000", height: "1500" }, images: {} }, random);
	assert.ok(Array.isArray(runs));
	assert.equal(runs.length, 3);
	assert.equal(runs[0].workflow, "txt2img");
	assert.equal(runs[0].inputs.prompt, "a lake");
	assert.equal(runs[0].inputs.width, 1008);
	assert.equal(runs[0].inputs.height, 1504);
	assert.equal(new Set(runs.map((r) => r.inputs.seed)).size, 3, "each picture its own seed");

	const edits = workflowRuns("image_edit", { fields: { prompt: "make it night", seed: "42" }, images: { image: "/tmp/a.png", image2: "/tmp/b.png" } });
	assert.ok(Array.isArray(edits));
	assert.deepEqual(edits[0], { workflow: "flux2_klein_edit", inputs: { prompt: "make it night", seed: 42, image1: "/tmp/a.png", image2: "/tmp/b.png" } });

	assert.deepEqual(workflowRuns("image_edit", { fields: { prompt: "x" }, images: {} }), { error: "The job needs an image." });
	assert.deepEqual(workflowRuns("txt2img", { fields: {}, images: {} }), { error: "The job needs a prompt." });
	assert.ok("error" in (workflowRuns("i2v", { fields: { prompt: "x" }, images: {} }) as object));
});

test("job API: info lists only ready kinds; a job's files by path", () => {
	assert.match("lg_0123456789abcdef0123456789abcdef", LOCAL_KEY_PATTERN);
	const info = localInfo(["txt2img"], false);
	assert.deepEqual(info.kinds.map((k) => k.kind), ["txt2img"]);
	assert.equal(info.ready.comfy, true);
	assert.ok(info.kinds[0].fields.find((f) => f.type === "frame")?.options?.length);
	assert.deepEqual(localInfo([], false).kinds, []);
	const pub = publicLocalJob({
		id: "0123456789abcdef",
		kind: "txt2img",
		status: "done",
		error: null,
		files: [{ path: "/tmp/x.png", name: "x.png", type: "image/png" }],
		progress: { value: 100, max: 100 },
		createdAt: 0,
	});
	assert.deepEqual(pub.files, ["/api/v1/jobs/0123456789abcdef/files/0"]);
	assert.equal(pub.outputName, "x.png");
	assert.ok(!JSON.stringify(pub).includes("/tmp/"), "no path on disk leaves the app");
});

test("picture sizes from the first bytes", () => {
	const png = new Uint8Array(24);
	png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	new DataView(png.buffer).setUint32(16, 1920);
	new DataView(png.buffer).setUint32(20, 1080);
	assert.deepEqual(imageSize(png), { width: 1920, height: 1080 });
	// JPEG: SOI, an APP0 of length 4, then SOF0 with height 600, width 800.
	const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0, 0, 0]);
	assert.deepEqual(imageSize(jpeg), { width: 800, height: 600 });
	assert.equal(imageSize(new Uint8Array([1, 2, 3])), null);
});

// ─── A fake ComfyUI ──────────────────────────────────────────────────────────

const ONE_PIXEL_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

function fakeComfy() {
	const prompts: { prompt: Record<string, { inputs: Record<string, unknown> }>; client_id: string }[] = [];
	const uploads: string[] = [];
	const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		const url = new URL(req.url ?? "/", "http://x");
		const send = (status: number, body: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		};
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks);
		if (url.pathname === "/system_stats") {
			return send(200, {
				system: { os: "posix", python_version: "3.12", comfyui_version: "0.3.60", ram_total: 64 * GB, argv: ["/srv/ComfyUI/main.py"] },
				devices: [{ name: "cuda:0 NVIDIA GeForce RTX 4090", type: "cuda", vram_total: 24 * GB }],
			});
		}
		// As ComfyUI 0.47 answers it (seen 2026-12-03): models/ and output/ per folder.
		if (url.pathname === "/internal/folder_paths") {
			return send(200, { checkpoints: ["/srv/ComfyUI/models/checkpoints", "/srv/ComfyUI/output/checkpoints"], vae: ["/srv/ComfyUI/models/vae"] });
		}
		if (url.pathname === "/object_info") return send(200, Object.fromEntries([...generate!.nodes, ...edit!.nodes].map((n) => [n, {}])));
		if (url.pathname.startsWith("/models/")) {
			const folder = decodeURIComponent(url.pathname.slice("/models/".length));
			return send(200, generate!.files.filter((f) => f.folder === folder).map((f) => f.name));
		}
		if (url.pathname === "/upload/image") {
			uploads.push(body.toString("latin1"));
			return send(200, { name: `uploaded-${uploads.length}.png` });
		}
		if (url.pathname === "/prompt") {
			prompts.push(JSON.parse(body.toString("utf8")));
			return send(200, { prompt_id: `p${prompts.length}` });
		}
		if (url.pathname.startsWith("/history/")) {
			const id = url.pathname.slice("/history/".length);
			return send(200, { [id]: { status: { status_str: "success", completed: true }, outputs: { 9: { images: [{ filename: `${id}.png`, subfolder: "", type: "output" }] } } } });
		}
		if (url.pathname === "/view") {
			res.writeHead(200, { "content-type": "image/png" });
			return res.end(ONE_PIXEL_PNG);
		}
		send(404, {});
	});
	return new Promise<{ origin: string; prompts: typeof prompts; uploads: string[]; close: () => void }>((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const port = (server.address() as AddressInfo).port;
			resolve({ origin: `http://127.0.0.1:${port}`, prompts, uploads, close: () => server.close() });
		});
	});
}

test("probe against a ComfyUI: nodes and model folders, then a ready row", async () => {
	const comfy = await fakeComfy();
	try {
		const probe = await probeComfy(comfy.origin);
		assert.ok(probe.up);
		if (!probe.up) return;
		assert.equal(probe.facts.version, "0.3.60");
		assert.equal(probe.facts.folder, "/srv/ComfyUI");
		assert.equal(buildChecklist(probe.facts).rows.find((r) => r.id === "generate-image")?.status, "ready");
		// Edit's files are not there: download.
		assert.equal(buildChecklist(probe.facts).rows.find((r) => r.id === "edit-image")?.status, "download");
		const nothing = await probeComfy("http://127.0.0.1:9");
		assert.equal(nothing.up, false);
	} finally {
		comfy.close();
	}
});

test("a locked workflow runs on another ComfyUI with a graph passed in", async () => {
	const comfy = await fakeComfy();
	setComfyOrigin(comfy.origin);
	try {
		const result = (await runLockedWorkflow({
			name: "txt2img",
			graph: txt2imgWorkflow,
			inputs: { prompt: "a red boat", seed: 7, width: 768, height: 1344 },
		})) as { bytes: Uint8Array; contentType: string };
		assert.equal(Buffer.from(result.bytes).equals(ONE_PIXEL_PNG), true);
		assert.equal(result.contentType, "image/png");
		assert.equal(comfy.prompts.length, 1);
		const sent = JSON.stringify(comfy.prompts[0].prompt);
		assert.ok(sent.includes("a red boat"));
		assert.ok(sent.includes("1344"));
		// The graph passed in is not changed: the next job starts from the locked copy.
		assert.ok(!JSON.stringify(txt2imgWorkflow).includes("a red boat"));
	} finally {
		setComfyOrigin("");
		comfy.close();
	}
});

test("ComfyUI's own folder comes from /internal/folder_paths, not under --base-directory", () => {
	const mac = { checkpoints: ["/Users/a/ComfyUI/models/checkpoints", "/Users/a/ComfyUI/output/checkpoints"] };
	assert.equal(comfyFolderFromPaths(mac, ["main.py", "--port", "8188"]), "/Users/a/ComfyUI");
	assert.equal(comfyFolderFromPaths({ checkpoints: ["C:\\ComfyUI\\models\\checkpoints"] }, ["main.py"]), "C:\\ComfyUI");
	assert.equal(comfyFolderFromPaths(mac, ["main.py", "--base-directory", "/data"]), null, "models/ is not beside main.py then");
	assert.equal(comfyFolderFromPaths({ checkpoints: ["/elsewhere/ckpts"] }, ["main.py"]), null);
	assert.equal(comfyFolderFromPaths(null, ["main.py"]), null);
	// A plain `python main.py` names no folder; the reported one gives the file.
	assert.equal(modelPathsFileFor(["main.py"], null), null);
	assert.equal(modelPathsFileFor(["main.py"], comfyFolderFromPaths(mac, ["main.py"])), "/Users/a/ComfyUI/extra_model_paths.yaml");
});
