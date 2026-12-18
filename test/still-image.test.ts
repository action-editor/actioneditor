import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	cropRgb,
	decodeImageBytes,
	extractVideoFrame,
	letterboxRgb,
	parsePpm,
	resizeRgb,
	videoFrameArgs,
} from "../workers/ai-image-video/src/still-image.mjs";

function flat(width: number, height: number, rgb: [number, number, number]) {
	const data = new Uint8Array(width * height * 3);
	for (let i = 0; i < data.length; i += 3) data.set(rgb, i);
	return { data, width, height };
}

test("a PPM gives its size and pixels, comments allowed, and a short one is refused", () => {
	const head = Buffer.from("P6\n# made by a test\n2 1\n255\n");
	const frame = parsePpm(Buffer.concat([head, Buffer.from([1, 2, 3, 4, 5, 6])]));
	assert.equal(frame.width, 2);
	assert.equal(frame.height, 1);
	assert.deepEqual([...frame.data], [1, 2, 3, 4, 5, 6]);
	assert.throws(() => parsePpm(Buffer.concat([head, Buffer.from([1, 2])])), /short/);
	assert.throws(() => parsePpm(Buffer.alloc(0)), /did not return/);
});

test("a flat colour stays flat at any size, up or down", () => {
	for (const [w, h] of [[224, 224], [512, 512], [64, 36], [1500, 900]]) {
		const out = resizeRgb(flat(1280, 720, [10, 128, 250]), w, h);
		assert.equal(out.length, w * h * 3);
		for (let i = 0; i < out.length; i += 3) {
			assert.deepEqual([out[i], out[i + 1], out[i + 2]], [10, 128, 250]);
		}
	}
});

test("shrinking averages fine detail instead of sampling it", () => {
	const width = 400;
	const data = new Uint8Array(width * 4 * 3);
	for (let y = 0; y < 4; y++) {
		for (let x = 0; x < width; x++) data.fill(x % 2 ? 255 : 0, (y * width + x) * 3, (y * width + x + 1) * 3);
	}
	const out = resizeRgb({ data, width, height: 4 }, 40, 4);
	for (const v of out) assert.ok(Math.abs(v - 127.5) < 8, `one pixel stripes average out, got ${v}`);
});

test("the same size comes back untouched", () => {
	const frame = flat(8, 8, [1, 2, 3]);
	assert.equal(resizeRgb(frame, 8, 8), frame.data);
});

test("a crop takes the box's pixels and stays inside the frame", () => {
	const data = new Uint8Array(20 * 20 * 3);
	data.fill(200, (5 * 20 + 6) * 3, (5 * 20 + 7) * 3);
	const crop = cropRgb({ data, width: 20, height: 20 }, { x: 6, y: 5, width: 10, height: 10 });
	assert.equal(crop.width, 10);
	assert.equal(crop.height, 10);
	assert.deepEqual([...crop.data.subarray(0, 3)], [200, 200, 200]);
	const over = cropRgb({ data, width: 20, height: 20 }, { x: 15, y: -4, width: 40, height: 12 });
	assert.deepEqual([over.width, over.height], [20, 12]);
});

test("the letterbox scales into the top left and pads with black", () => {
	const scale = 640 / 1280;
	const out = letterboxRgb(flat(1280, 720, [50, 60, 70]), 640, scale);
	assert.equal(out.length, 640 * 640 * 3);
	assert.deepEqual([...out.subarray(0, 3)], [50, 60, 70]);
	const lastInside = (359 * 640 + 639) * 3;
	assert.deepEqual([...out.subarray(lastInside, lastInside + 3)], [50, 60, 70]);
	const below = 360 * 640 * 3;
	assert.deepEqual([...out.subarray(below, below + 3)], [0, 0, 0]);
});

test("the frame grab seeks only past zero", () => {
	assert.deepEqual(videoFrameArgs("/v.mp4", 4).slice(0, 4), ["-ss", "4", "-i", "/v.mp4"]);
	assert.deepEqual(videoFrameArgs("/v.mp4", 0).slice(0, 2), ["-i", "/v.mp4"]);
	assert.ok(videoFrameArgs("/v.mp4", 4).includes("ppm"));
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

test("real ffmpeg: an image and a video frame decode with their size", { skip: !hasFfmpeg }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "still-image-"));
	try {
		const png = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=32x18", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"]);
		const image = await decodeImageBytes(new Uint8Array(png.stdout));
		assert.deepEqual([image.width, image.height], [32, 18]);
		assert.ok(image.data[0] > 200 && image.data[1] < 60);
		const video = join(dir, "v.mp4");
		spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x36:r=10:d=2", "-pix_fmt", "yuv420p", video]);
		const frame = await extractVideoFrame(video, { ss: 1, durationSec: 2 });
		assert.deepEqual([frame.width, frame.height], [64, 36]);
		const past = await extractVideoFrame(video, { ss: 99, durationSec: 2 });
		assert.deepEqual([past.width, past.height], [64, 36], "a seek past the end falls back");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
