/**
 * Local AI's Upscale (the desktop ComfyUI plan, stage 6): Real-ESRGAN
 * ncnn downloaded on request, run by the desktop app without ComfyUI, from the
 * editor and as an account job.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deflateRawSync, crc32 } from "node:zlib";
import { buildChecklist, type ComfyFacts } from "../lib/desktop/comfy/checklist";
import { featureById } from "../lib/desktop/comfy/features";
import { desktopFleetForm, desktopRunsArgs, desktopUpscaleResult } from "../lib/desktop/comfy/fleet-job";
import {
	keptFromZip,
	parseFfmpegInfo,
	realEsrganArgs,
	realEsrganAssetFor,
	UPSCALE_MAX_FRAMES,
	UPSCALE_MAX_SOURCE_SEC,
	upscaleModelFor,
	upscaleSourceKind,
} from "../lib/desktop/comfy/upscale";
import { readZip, unsafeZipName } from "../lib/desktop/node/zip-read";
import { desktopGpuInstanceId, OWN_GPU_PROVIDER, ownGpuTakesComfy } from "../lib/fleet/own-gpu";
import { MAX_FRAMES, MAX_SOURCE_SEC } from "../workers/ai-image-video/src/upscale-job.mjs";

const read = (p: string) => readFileSync(p, "utf8");

/** A zip with one stored and one deflated entry, as a release zip has them. */
function makeZip(files: { name: string; data: Buffer; deflate: boolean }[]): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const f of files) {
		const body = f.deflate ? deflateRawSync(f.data) : f.data;
		const name = Buffer.from(f.name);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(f.deflate ? 8 : 0, 8);
		local.writeUInt32LE(crc32(f.data), 14);
		local.writeUInt32LE(body.length, 18);
		local.writeUInt32LE(f.data.length, 22);
		local.writeUInt16LE(name.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(f.deflate ? 8 : 0, 10);
		central.writeUInt32LE(crc32(f.data), 16);
		central.writeUInt32LE(body.length, 20);
		central.writeUInt32LE(f.data.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(offset, 42);
		locals.push(local, name, body);
		centrals.push(central, name);
		offset += 30 + name.length + body.length;
	}
	const dir = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(dir.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, dir, end]);
}

test("the zip reader unpacks stored and deflated entries, and only those asked for", () => {
	const model = Buffer.from("weights ".repeat(500));
	const zip = makeZip([
		{ name: "realesrgan-ncnn-vulkan", data: Buffer.from("#!program"), deflate: false },
		{ name: "models/realesr-animevideov3-x2.bin", data: model, deflate: true },
		{ name: "onepiece_demo.mp4", data: Buffer.from("demo"), deflate: false },
	]);
	const entries = readZip(zip, keptFromZip);
	assert.deepEqual(
		entries.map((e) => e.name),
		["realesrgan-ncnn-vulkan", "models/realesr-animevideov3-x2.bin"],
	);
	assert.equal(entries[1].data.toString(), model.toString());
	assert.throws(() => readZip(Buffer.from("not a zip at all, not even close to one")), /not a zip/);
	assert.throws(() => readZip(makeZip([{ name: "../evil", data: Buffer.from("x"), deflate: false }])), /unsafe path/);
	for (const bad of ["/etc/passwd", "a/../../b", "C:/x", "a\\b"]) assert.ok(unsafeZipName(bad), bad);
	assert.ok(!unsafeZipName("models/x.bin"));
});

test("the upstream release is pinned per system", () => {
	const mac = realEsrganAssetFor("darwin", "arm64");
	assert.ok(mac && /realesrgan-ncnn-vulkan-20220424-macos\.zip$/.test(mac.url));
	assert.equal(realEsrganAssetFor("darwin", "x64"), mac, "the Mac program is universal");
	assert.equal(realEsrganAssetFor("win32", "arm64")?.program, "realesrgan-ncnn-vulkan.exe");
	assert.match(realEsrganAssetFor("linux", "x64")?.url ?? "", /ubuntu\.zip$/);
	assert.equal(realEsrganAssetFor("linux", "arm64"), null, "no Linux ARM build");
	for (const a of [mac, realEsrganAssetFor("win32", "x64"), realEsrganAssetFor("linux", "x64")]) assert.match(a?.sha256 ?? "", /^[0-9a-f]{64}$/);
	assert.ok(keptFromZip("vcomp140.dll") && !keptFromZip("input.jpg") && !keptFromZip("README_macos.md"));
});

test("the same model choice and limits as the GPU panel and the boxes", () => {
	assert.deepEqual(upscaleModelFor(false, 4), { model: "realesrgan-x4plus", scale: 4 });
	assert.deepEqual(upscaleModelFor(true, 4), { model: "realesr-animevideov3", scale: 4 });
	assert.deepEqual(upscaleModelFor(false, 2), { model: "realesr-animevideov3", scale: 2 });
	assert.deepEqual(upscaleModelFor(true, 3), { model: "realesr-animevideov3", scale: 3 });
	assert.equal(UPSCALE_MAX_SOURCE_SEC, MAX_SOURCE_SEC);
	assert.equal(UPSCALE_MAX_FRAMES, MAX_FRAMES);
	assert.deepEqual(realEsrganArgs("in", "out", "m", 2, "models"), ["-i", "in", "-o", "out", "-n", "m", "-s", "2", "-m", "models", "-f", "png"]);
	assert.equal(upscaleSourceKind("video/quicktime"), "video");
	assert.equal(upscaleSourceKind("", "clip.webm"), "video");
	assert.equal(upscaleSourceKind("application/pdf", "a.pdf"), null);
});

test("a video's size, frame rate, length and sound from ffmpeg -i", () => {
	const out = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a.mp4':
  Duration: 00:00:05.04, start: 0.000000, bitrate: 1205 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 1280x720 [SAR 1:1 DAR 16:9], 1070 kb/s, 23.98 fps, 23.98 tbr, 24k tbn (default)
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 128 kb/s (default)
At least one output file must be specified`;
	assert.deepEqual(parseFfmpegInfo(out), { width: 1280, height: 720, fps: 23.98, durationSec: 5.04, hasAudio: true });
	const silent = "  Duration: 00:01:02.50, start\n  Stream #0:0: Video: vp9, yuv420p(tv), 480x854, 30 tbr, 1k tbn\n";
	assert.deepEqual(parseFfmpegInfo(silent), { width: 480, height: 854, fps: 30, durationSec: 62.5, hasAudio: false });
	assert.equal(parseFfmpegInfo("  Stream #0:0: Audio: aac, 44100 Hz"), null);
});

test("the checklist's Upscale row reads the helper, not ComfyUI", () => {
	const facts: ComfyFacts = {
		version: "0.47.1",
		os: "posix",
		devices: [{ name: "mps", type: "mps", vramGb: 16 }],
		ramGb: 16,
		nodes: new Set(),
		models: {},
		argv: [],
	} as unknown as ComfyFacts;
	const row = (helpers: Parameters<typeof buildChecklist>[2]) => buildChecklist(facts, new Set(), helpers).rows.find((r) => r.id === "upscale");
	assert.equal(featureById("upscale")?.engine, "helper");
	assert.deepEqual(
		{ status: row({ upscale: { installed: false, downloadBytes: 51_817_124 } })?.status, beta: row({})?.beta },
		{ status: "download", beta: true },
	);
	assert.equal(row({ upscale: { installed: false, downloadBytes: 51_817_124 } })?.downloadBytes, 51_817_124);
	assert.equal(row({ upscale: { installed: true, downloadBytes: 1 } })?.status, "ready");
	assert.equal(row({ upscale: { installed: false, downloadBytes: null } })?.status, "not-here", "no build for this computer");
	assert.ok(buildChecklist(facts, new Set(), { upscale: { installed: true, downloadBytes: 1 } }).readyKinds.includes("upscale"));
});

test("account upscale jobs reach the desktop only when Upscale is ready there", () => {
	const machine = {
		instanceId: desktopGpuInstanceId("owner-1", "desktop-ab12cd"),
		provider: OWN_GPU_PROVIDER,
		dedicatedUserId: "owner-1",
		features: { local_upscale: "pass" as const },
	};
	const job = { userId: "owner-1", tool: "editor_upscale_video", args: { video: "https://cdn/x.mp4", scale: 2 } };
	assert.equal(ownGpuTakesComfy(machine, job), true);
	assert.equal(ownGpuTakesComfy({ ...machine, features: { local_upscale: "fail" as const } }, job), false);
	assert.equal(desktopRunsArgs("editor_upscale_video", { video: "not a url" }), false);
	assert.deepEqual(desktopFleetForm("editor_upscale_video", { video: "https://cdn/x.mp4", scale: 3 }, []), {
		kind: "upscale",
		video: true,
		fields: { scale: "3" },
		imageUrls: ["https://cdn/x.mp4"],
	});
	assert.deepEqual(desktopFleetForm("editor_upscale_video", { image: "https://cdn/a.png", width: 2048 }, []), {
		kind: "upscale",
		video: false,
		fields: { width: "2048" },
		imageUrls: ["https://cdn/a.png"],
	});
	const result = desktopUpscaleResult("https://cdn/up.mp4", { width: 2560, height: 1440, scale: 2 });
	assert.equal(result.ok, true);
	assert.equal(result.width, 2560);
});

test("the editor tries this computer first, and the app keeps to its pins", () => {
	assert.match(read("packages/actioneditor-editor/services/mcp-relay-handlers.ts"), /const local = await ops\.upscaleOnThisComputer\(context, args, onProgress, signal\);\n\tif \(local\) return local;/);
	const native = read("desktop/src/native/realesrgan.ts");
	assert.match(native, /if \(sum !== asset\.sha256\) throw/);
	assert.match(native, /readZip\(zip, keptFromZip\)/);
	assert.match(read("desktop/src/comfy.ts"), /if \(kind === "upscale"\) return submitUpscale\(form, res\);/);
	const assets = JSON.parse(read("third-party/assets.json")) as { assets: { id: string; source: string }[] };
	assert.match(assets.assets.find((a) => a.id === "desktop-realesrgan-ncnn")?.source ?? "", /v0\.2\.5\.0/);
});
