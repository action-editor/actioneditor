/**
 * The WebAssembly FFmpeg (FFmpegFallback) has no H.264 encoder: H.264 in a
 * browser comes from the browser's own encoder, and the desktop app's FFmpeg
 * makes it there. H.264 requests without the desktop app fail up front with
 * H264_UNAVAILABLE; working copies, clip cuts and conversions are VP8 WebM
 * instead (libvpx-vp9 crashes ffmpeg.wasm past about a second of video).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	FFmpegFallback,
	H264_UNAVAILABLE,
	PROXY_PRESETS,
} from "../packages/actioneditor-core/src/media/ffmpeg-fallback";

function fakeFFmpeg(exitCode = 0) {
	const runs: string[][] = [];
	const ff = new FFmpegFallback();
	const inner = {
		writeFile: async () => {},
		readFile: async () => new Uint8Array([1, 2, 3]),
		deleteFile: async () => {},
		on: () => {},
		off: () => {},
		exec: async (args: string[]) => {
			runs.push(args);
			return exitCode;
		},
	};
	Object.assign(ff as unknown as Record<string, unknown>, { ffmpeg: inner, loaded: true });
	(ff as unknown as { load: () => Promise<void> }).load = async () => {};
	return { ff, runs };
}

const input = new Blob(["source"], { type: "video/quicktime" });
const codecOf = (args: string[]) => args[args.indexOf("-c:v") + 1];
const h264OrVp9 = /libx264|libx265|libopenh264|h264|vp9/;

test("H.264 without the desktop app is refused before FFmpeg runs", async () => {
	const { ff, runs } = fakeFFmpeg();
	await assert.rejects(ff.transcodeToMp4(input), { message: H264_UNAVAILABLE });
	await assert.rejects(ff.transcodeToCompatible(input, undefined, { format: "mp4", videoCodec: "h264" }), {
		message: H264_UNAVAILABLE,
	});
	assert.deepEqual(runs, []);
});

test("working copies are VP8 WebM at the preset's bitrate", async () => {
	const { ff, runs } = fakeFFmpeg();
	const out = await ff.generateProxy(input, PROXY_PRESETS.low);
	assert.equal(out.type, "video/webm");
	assert.equal(runs.length, 1);
	const args = runs[0];
	assert.equal(codecOf(args), "libvpx");
	assert.equal(args[args.indexOf("-b:v") + 1], "1M");
	assert.equal(args[args.indexOf("-c:a") + 1], "libopus");
	assert.ok(args.at(-1)?.endsWith(".webm"));
});

test("a clip cut is a VP8 WebM of the window, starting at 0", async () => {
	const { ff, runs } = fakeFFmpeg();
	const out = await ff.trimToWebm(input, 5, 10, false);
	assert.equal(out.type, "video/webm");
	const args = runs[0];
	assert.deepEqual(args.slice(1, 3), ["-ss", "5"]);
	assert.equal(args[args.indexOf("-t") + 1], "10");
	assert.equal(codecOf(args), "libvpx");
	assert.ok(args.includes("-an"));
});

test("the default conversion is VP8, without the VP9-only -row-mt", async () => {
	const { ff, runs } = fakeFFmpeg();
	const out = await ff.transcodeToCompatible(input);
	assert.equal(out.type, "video/webm");
	assert.equal(codecOf(runs[0]), "libvpx");
	assert.ok(!runs[0].includes("-row-mt"));
});

test("no run ever names an H.264 encoder or VP9", async () => {
	const { ff, runs } = fakeFFmpeg();
	await ff.generateProxy(input, PROXY_PRESETS.high);
	await ff.trimToWebm(input, 0, 3);
	await ff.transcodeToCompatible(input);
	await ff.transcodeToMp4(input).catch(() => {});
	assert.equal(runs.length, 3);
	for (const args of runs) assert.ok(!args.some((a) => h264OrVp9.test(a)), args.join(" "));
});

test("a failed encode is an error, not an empty file", async () => {
	const { ff } = fakeFFmpeg(1);
	await assert.rejects(ff.generateProxy(input, PROXY_PRESETS.medium), /could not make the working copy/);
	await assert.rejects(ff.trimToWebm(input, 0, 3), /could not cut the clip/);
});
