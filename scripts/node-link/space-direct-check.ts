// Stage 2 check: the Space's direct mode run on this machine. It opens the
// live guest editor in its own Chromium, takes signed jobs from a paired device, runs them as editor
// tools, and keeps the export for the device to fetch. Reports the tab's requests to /api, all blocked.
// Also checks that the public /healthz says nothing but {"ok":true}: the rest is in the signed hello.
//
//   pnpm exec tsx scripts/node-link/space-direct-check.ts [--origin https://www.actioneditor.com] [--bundle]
//   pnpm exec tsx scripts/node-link/space-direct-check.ts --origin http://localhost:3000 --project <video file>
//     (stage 4: what a browser sends, packages/actioneditor-editor/services/space-render.ts: the video pushed,
//     project_put_local, editor_open, editor_export_video, the MP4 pulled back)
//   pnpm exec tsx scripts/node-link/space-direct-check.ts --url https://<user>-<space>.hf.space --device <key file> --node <node id>
//     (a real Space set up with scripts/node-link/space-keys.ts, which prints the node id; nothing is started here)
//
// Runs workers/browser-editor-space/node-direct/main.ts with tsx; the Space runs the bundled copy.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import zlib from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ulid } from "../../lib/node-link/bytes";
import { NodeClient } from "../../lib/node-link/client";
import { encodeNodeKey, formatTrustedKey, identityFromNodeKey } from "../../lib/node-link/env-keys";
import { generateIdentity } from "../../lib/node-link/identity";
import type { JobView } from "../../lib/node-link/protocol";
import { MemoryBlobStore } from "../../lib/node-link/stores";

const arg = (name: string, d: string) => {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 ? process.argv[i + 1] : d;
};

/** A solid-colour PNG, made here so the input really travels from the device to the Space. */
function png(w: number, h: number, rgb: [number, number, number]): Uint8Array {
	const chunk = (type: string, data: Buffer) => {
		const t = Buffer.from(type, "latin1");
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0);
		return Buffer.concat([len, t, data, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => rgb).flat())]);
	const raw = Buffer.concat(Array.from({ length: h }, () => row));
	return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

async function main() {
	const origin = arg("origin", "https://www.actioneditor.com");
	const t0 = Date.now();
	const say = (s: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s  ${s}`);
	const remote = arg("url", "");
	if (remote && !arg("node", "")) throw new Error("--node <the Space's node id> is needed with --url (space-keys.ts printed it).");
	const space = await generateIdentity({ extractable: true });
	const device = remote ? await identityFromNodeKey(fs.readFileSync(arg("device", ""), "utf8")) : await generateIdentity();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "space-direct-"));
	const port = 47900 + Math.floor(Math.random() * 90);
	// --bundle runs the built file with plain node, as the Space does (build it first with build.mjs).
	const bundled = process.argv.includes("--bundle");
	const entry = bundled
		? [path.resolve(import.meta.dirname, "../../workers/browser-editor-space/dist/node-direct.mjs")]
		: [...process.execArgv, path.resolve(import.meta.dirname, "../../workers/browser-editor-space/node-direct/main.ts")];
	const child = remote ? null : spawn(process.execPath, entry, {
		env: {
			...process.env,
			PORT: String(port),
			AE_NODE_DIR: dir,
			AE_NODE_KEY: await encodeNodeKey(space),
			AE_TRUSTED_KEYS: formatTrustedKey(device.pubkey, "check-script"),
			AE_EDITOR_ORIGIN: origin,
			AE_NODE_NAME: "local direct check",
		},
		stdio: ["ignore", "inherit", "inherit"],
	});
	const base = remote ? remote.replace(/\/+$/, "") : `http://127.0.0.1:${port}`;
	const c = new NodeClient(device, { nodeId: remote ? arg("node", "") : space.nodeId, url: base });
	try {
		// The public check first (it also wakes a sleeping Space), then readiness from the signed hello.
		for (let i = 0; ; i++) {
			try {
				const r = await fetch(`${base}/healthz`);
				const text = await r.text();
				if (r.ok) {
					if (text !== '{"ok":true}') throw new Error(`/healthz shows more than {"ok":true}: ${text.slice(0, 200)}`);
					if ((await c.hello()).status?.ready) break;
				}
			} catch (e) {
				if (e instanceof Error && e.message.startsWith("/healthz shows")) throw e;
				if (i % 15 === 0) say(`waiting for the Space node (${e instanceof Error ? (e.cause as Error)?.message ?? e.message : String(e)})`);
			}
			if (i > 240) throw new Error("the Space node did not become ready in 4 minutes");
			await new Promise((r) => setTimeout(r, 1000));
		}
		const hello = await c.hello();
		say(`ready: ${JSON.stringify(hello.status)}`);
		say(`hello: ${hello.name}, ${hello.tools.length} tools (${hello.tools.slice(0, 8).join(", ")}…)`);

		const run = async (tool: string, args: Record<string, unknown>): Promise<JobView> => {
			const jobId = ulid();
			await c.submit({ jobId, tool, args });
			const v = await c.waitDone(jobId, { onChange: (x) => x.message && say(`  ${tool}: ${x.state} ${x.message}`) });
			say(`${tool} → ${v.state}${v.result?.error ? `: ${v.result.error.slice(0, 300)}` : `: ${JSON.stringify(v.result?.value).slice(0, 300)}`}`);
			return v;
		};

		const projectFile = arg("project", "");
		if (projectFile) {
			const video = new Uint8Array(fs.readFileSync(projectFile));
			const sha = createHash("sha256").update(video).digest("hex");
			await c.pushBlob(sha, video.length, async (a, b) => video.subarray(a, b));
			say(`pushed ${video.length} bytes of video`);
			const templateId = `local_${ulid().toLowerCase()}`;
			const edit = {
				timeline: { background: "#000000", tracks: [{ clips: [{ asset: { type: "video", src: "local://m1" }, start: 0, length: 3 }] }] },
				output: { format: "mp4", fps: 30, size: { width: 640, height: 360 } },
			};
			const put = await run("project_put_local", {
				templateId,
				name: "Sent from a device",
				edit,
				media: [{ blobId: "m1", src: `nl-blob:${sha}`, name: path.basename(projectFile), type: "video", metadata: { duration: 3, width: 640, height: 360 } }],
			});
			const opened = await run("editor_open", { templateId });
			const exp = await run("editor_export_video", { width: 640, height: 360, frameRate: 30, format: "mp4", codec: "h264", prepareSources: false });
			const out = exp.result?.outputs?.[0];
			if (put.state !== "done" || opened.state !== "done" || !out) {
				process.exitCode = 1;
				return;
			}
			const mine = new MemoryBlobStore();
			await c.pullBlob(out.sha256, out.size, mine);
			const file = path.join(dir, "..", `space-render-${Date.now()}.mp4`);
			fs.writeFileSync(file, await mine.read(out.sha256, 0, out.size));
			say(`export pulled back: ${out.size} bytes, ${out.mime} → ${file}`);
			say(`tab requests to /api blocked before leaving the machine: ${(await c.hello()).status?.apiBlocked}`);
			return;
		}

		await run("editor_state", {});
		await run("editor_add_text", { text: "Made on my own machine", start: 0, length: 2 });
		const exp = await run("editor_export_video", { width: 640, height: 360, format: "mp4" });
		const out = exp.result?.outputs?.[0];
		if (!out) throw new Error("the export made no output");
		const mine = new MemoryBlobStore();
		await c.pullBlob(out.sha256, out.size, mine);
		const head = await mine.read(out.sha256, 0, 12);
		const isMp4 = Buffer.from(head.subarray(4, 8)).toString("latin1") === "ftyp";
		say(`export pulled back: ${out.size} bytes, ${out.mime}, ${isMp4 ? "an MP4 (ftyp)" : `starts ${Buffer.from(head).toString("hex")}`}`);

		// An input from the device: pushed to the Space, named nl-blob:<sha> in the arguments.
		const picture = png(320, 180, [230, 60, 20]);
		const pictureSha = createHash("sha256").update(picture).digest("hex");
		await c.pushBlob(pictureSha, picture.length, async (a, b) => picture.subarray(a, b));
		say(`pushed a ${picture.length}-byte PNG to the Space`);
		const added = await run("editor_add_media", { kind: "image", src: `nl-blob:${pictureSha}`, start: 0, duration: 3 });
		const state = await run("editor_state", {});
		const images = (state.result?.value as { result?: { imageClipCount?: number } })?.result?.imageClipCount ?? 0;
		say(`image clips on the timeline: ${images}`);
		const exp2 = await run("editor_export_video", { width: 640, height: 360, format: "mp4" });
		const out2 = exp2.result?.outputs?.[0];
		say(`second export (with the picture): ${out2?.size} bytes`);
		if (added.state !== "done" || images < 1 || !out2 || out2.sha256 === out.sha256) process.exitCode = 1;

		say(`tab requests to /api blocked before leaving the machine: ${(await c.hello()).status?.apiBlocked}`);
		if (!isMp4) process.exitCode = 1;
	} finally {
		child?.kill("SIGTERM");
		if (child) await new Promise((r) => setTimeout(r, 1500));
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
