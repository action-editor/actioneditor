/**
 * The CLIP picture input is one recipe in two files (the app's and the
 * boxes'): the same picture must give the same numbers from both, or a file
 * indexed in a tab stops matching one indexed on a box.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { CLIP_MEAN, CLIP_SIDE, CLIP_STD, clipInput } from "../lib/source/vision/shared/clip-input";
import { clipInput as boxClipInput } from "../workers/ai-image-video/src/clip-input.mjs";

function picture(width: number, height: number, channels: 3 | 4): Uint8Array {
	const data = new Uint8Array(width * height * channels);
	let seed = 7;
	for (let i = 0; i < data.length; i++) {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		data[i] = (seed >> 16) & 0xff;
	}
	return data;
}

test("the app's copy and the boxes' copy give the same numbers", () => {
	for (const [w, h, c] of [
		[1920, 1080, 3],
		[1080, 1920, 4],
		[1280, 720, 4],
		[100, 60, 3],
		[224, 224, 3],
	] as Array<[number, number, 3 | 4]>) {
		const data = picture(w, h, c);
		assert.deepEqual(clipInput(data, w, h, c), boxClipInput(data, w, h, c), `${w}×${h}`);
	}
});

test("a flat colour comes out as that colour, less the mean, over the spread", () => {
	const data = new Uint8Array(640 * 360 * 3);
	for (let i = 0; i < data.length; i += 3) data.set([255, 128, 0], i);
	const out = clipInput(data, 640, 360, 3);
	assert.equal(out.length, 3 * CLIP_SIDE * CLIP_SIDE);
	const plane = CLIP_SIDE * CLIP_SIDE;
	for (const [c, v] of [255, 128, 0].entries()) {
		const want = (v / 255 - CLIP_MEAN[c]) / CLIP_STD[c];
		for (const at of [0, plane - 1, plane / 2 + 17]) assert.ok(Math.abs(out[c * plane + at] - want) < 1e-5);
	}
});

test("RGB and RGBA of one picture agree, and the middle square is what is kept", () => {
	const w = 300;
	const h = 100;
	const rgb = new Uint8Array(w * h * 3);
	const rgba = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			// White only in the middle third: the square that is kept.
			const v = x >= 100 && x < 200 ? 255 : 0;
			rgb.fill(v, (y * w + x) * 3, (y * w + x) * 3 + 3);
			rgba.set([v, v, v, 9], (y * w + x) * 4);
		}
	}
	const a = clipInput(rgb, w, h, 3);
	assert.deepEqual(a, clipInput(rgba, w, h, 4));
	const white = (1 - CLIP_MEAN[0]) / CLIP_STD[0];
	assert.ok(Math.abs(a[0] - white) < 1e-5 && Math.abs(a[CLIP_SIDE - 1] - white) < 1e-5);
});

test("a box and a tab cut the same windows, embed the same frames of each and load the same weights", async () => {
	const box = await import("../workers/ai-image-video/src/segment-embed.mjs");
	const app = await import("../lib/source/vision/segments");
	const boxInput = await import("../workers/ai-image-video/src/clip-input.mjs");
	const appInput = await import("../lib/source/vision/shared/clip-input");
	assert.equal(box.SEGMENT_MODEL, app.SEGMENT_CLIP_MODEL);
	assert.equal(box.EMBED_FRAMES, app.SEGMENT_EMBED_FRAMES);
	for (const duration of [0, 0.4, 3, 8, 29.97, 61, 600, 1140, 4321.5, 3 * 3600]) {
		const boxWindows = box.segmentWindows(duration);
		const appWindows = app.segmentWindows(duration);
		assert.deepEqual(boxWindows, appWindows, `windows of a ${duration} s file`);
		for (const [i, w] of appWindows.entries()) {
			if (i > 40 && i < appWindows.length - 3) continue;
			assert.deepEqual(box.windowEmbedTimes(boxWindows[i]), app.segmentEmbedTimes(w), `frames of window ${i} of ${duration} s`);
		}
	}
	// One window from its frames: the unit mean, the same sum on both sides.
	const frames = [Float32Array.from([1, 0, 0]), Float32Array.from([0, 1, 0])];
	const flat = Float32Array.from([1, 0, 0, 0, 1, 0]);
	const boxMean = Array.from(box.meanUnit(frames) as ArrayLike<number>);
	const appMean = app.meanUnitVector(flat, 3, 2);
	for (let d = 0; d < 3; d++) assert.ok(Math.abs(boxMean[d] - appMean[d]) < 1e-6);
	// The weights: one pinned revision in the app, on the boxes and in the image bake.
	assert.equal(boxInput.CLIP_WEIGHTS_REVISION, appInput.CLIP_WEIGHTS_REVISION);
	assert.match(appInput.CLIP_WEIGHTS_REVISION, /^[0-9a-f]{40}$/);
	const { readFileSync } = await import("node:fs");
	assert.ok(readFileSync("workers/ai-image-video/scripts/bake-vision-weights.sh", "utf8").includes(appInput.CLIP_WEIGHTS_REVISION));
	const worker = readFileSync("packages/actioneditor-editor/services/browser-clip/clip.worker.ts", "utf8");
	assert.match(worker, /const revision = CLIP_WEIGHTS_REVISION;/);
	assert.equal(worker.match(/from_pretrained\(model, \{ revision, /g)?.length, 3, "the tokenizer and both models");
	assert.match(worker, /clipInput\(/, "the tab makes the input with the shared recipe, not the library's");
	// The frame a box asks ffmpeg for is the one a browser shows at that time.
	assert.equal(box.browserFrameSeek(10, 25), 9.962);
	assert.equal(box.browserFrameSeek(0.01, 30), 0);
	assert.equal(box.browserFrameSeek(5, 0), 5, "an unknown rate asks for the time itself");
});

test("a sentence the tab's tokenizer cut gets its end id back, as a box's tokenizer leaves it", async () => {
	const { CLIP_END_ID, CLIP_TEXT_MAX, endClipIds } = await import("../lib/source/vision/shared/clip-input");
	const { CLIP_TEXT_MAX: boxMax } = await import("../workers/ai-image-video/src/clip-tokenizer.mjs");
	assert.equal(CLIP_TEXT_MAX, boxMax);
	// transformers.js 3.5.1 on a 120-word sentence, 2026-11-14: 77 ids ending in a word.
	const cut = new BigInt64Array(CLIP_TEXT_MAX).fill(BigInt(525));
	cut[0] = BigInt(49406);
	endClipIds(cut);
	assert.equal(cut[CLIP_TEXT_MAX - 1], BigInt(CLIP_END_ID));
	assert.equal(cut[CLIP_TEXT_MAX - 2], BigInt(525), "nothing else moves");
	const short = BigInt64Array.from([49406, 320, 1125, 49407].map(BigInt));
	endClipIds(short);
	assert.deepEqual(Array.from(short, Number), [49406, 320, 1125, 49407]);
	const numbers = new Array(CLIP_TEXT_MAX).fill(525);
	endClipIds(numbers);
	assert.equal(numbers[CLIP_TEXT_MAX - 1], CLIP_END_ID);
	endClipIds(null);
	const worker = (await import("node:fs")).readFileSync("packages/actioneditor-editor/services/browser-clip/clip.worker.ts", "utf8");
	assert.match(worker, /endClipIds\(\(tokens\.input_ids as/);
});
