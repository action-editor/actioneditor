import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { extendFlatColor, probeImageSize, trimSolidBars } from "../workers/gpu-panel/reframe-still.mjs";
import { outpaintMarginMask, outpaintPadBox, outpaintPlateFilter } from "../workers/ai-image-video/src/frame-extend.mjs";

function ffmpegOk() {
	const probe = spawnSync("ffmpeg", ["-hide_banner", "-h", "filter=fillborders"], { encoding: "utf8" });
	return probe.status === 0 && probe.stdout.includes("fillborders");
}

function pixel(file: string, x: number, y: number): number[] {
	const probe = spawnSync("ffmpeg", [
		"-v", "error", "-i", file,
		"-vf", `format=rgb24,crop=1:1:${x}:${y}`,
		"-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
	]);
	assert.equal(probe.status, 0);
	return [...probe.stdout.subarray(0, 3)];
}

test("a letterboxed flat background extends that color, without the black bars", { skip: ffmpegOk() ? false : "ffmpeg fillborders is not installed" }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "reframe-"));
	try {
		const photo = join(dir, "photo.png");
		const barred = join(dir, "barred.png");
		const trimmed = join(dir, "trimmed.png");
		const extended = join(dir, "extended.png");
		const made = spawnSync("ffmpeg", [
			"-y", "-f", "lavfi", "-i", "color=c=0xF5F0EA:s=220x320",
			"-vf", "drawbox=x=70:y=40:w=80:h=220:color=red:t=fill",
			"-frames:v", "1", photo,
		]);
		assert.equal(made.status, 0);
		const padded = spawnSync("ffmpeg", [
			"-y", "-i", photo,
			"-vf", "pad=640:320:(ow-iw)/2:0:black",
			"-frames:v", "1", barred,
		]);
		assert.equal(padded.status, 0);
		const content = await trimSolidBars(barred, trimmed);
		const size = await probeImageSize(content);
		assert.ok(size.width < 400, `black bars should be cropped, width was ${size.width}`);
		assert.equal(size.height, 320);
		const filled = await extendFlatColor(content, extended, 400, 400);
		assert.equal(filled, true);
		const frame = await probeImageSize(extended);
		assert.deepEqual(frame, { width: 400, height: 400 });
		const corner = pixel(extended, 4, 4);
		assert.ok(corner[0] > 220 && corner[1] > 210 && corner[2] > 200, `corner should stay the photo color, got ${corner}`);
		assert.ok(corner.every((channel) => channel > 20), `corner should not be a black bar, got ${corner}`);
		const center = pixel(extended, 200, 200);
		assert.ok(center[0] > 180 && center[1] < 80, `the subject stays in the middle, got ${center}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an outpaint pad keeps the photo's pixels and smears that same edge", { skip: ffmpegOk() ? false : "ffmpeg fillborders is not installed" }, () => {
	const box = outpaintPadBox(1024, 1024, 1024, 1088);
	assert.deepEqual(
		{ pasteX: box.pasteX, pasteY: box.pasteY, left: box.left, right: box.right, top: box.top, bottom: box.bottom },
		{ pasteX: 0, pasteY: 32, left: 0, right: 0, top: 32, bottom: 32 },
	);
	const filter = outpaintPlateFilter(1024, 1024, 1024, 1088);
	assert.equal(filter.includes("force_original_aspect_ratio"), false);
	assert.match(filter, /overlay=0:32/);

	const dir = mkdtempSync(join(tmpdir(), "outpaint-pad-"));
	try {
		const photo = join(dir, "photo.png");
		const plate = join(dir, "plate.png");
		const made = spawnSync("ffmpeg", [
			"-y", "-f", "lavfi", "-i", "color=c=white:s=200x200",
			"-vf", "drawbox=x=40:y=0:w=4:h=200:color=red:t=fill",
			"-frames:v", "1", photo,
		]);
		assert.equal(made.status, 0);
		const padded = spawnSync("ffmpeg", [
			"-y", "-i", photo,
			"-filter_complex", outpaintPlateFilter(200, 200, 200, 264),
			"-frames:v", "1", plate,
		]);
		assert.equal(padded.status, 0, padded.stderr?.toString());
		const onPhoto = pixel(plate, 42, 32);
		assert.ok(onPhoto[0] > 200 && onPhoto[1] < 40, `the stripe stays at x=42, got ${onPhoto}`);
		let peak = -1;
		let peakX = 0;
		for (let x = 0; x < 200; x += 1) {
			const sample = pixel(plate, x, 8);
			const red = sample[0] - sample[1];
			if (red > peak) {
				peak = red;
				peakX = x;
			}
		}
		assert.ok(Math.abs(peakX - 42) <= 6, `the new strip should continue x=42, peak was x=${peakX}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the outpaint mask is white only on the new margin", { skip: ffmpegOk() ? false : "ffmpeg fillborders is not installed" }, async () => {
	const box = outpaintPadBox(64, 64, 64, 96);
	const mask = await outpaintMarginMask(64, 96, box);
	const dir = mkdtempSync(join(tmpdir(), "outpaint-mask-"));
	try {
		const file = join(dir, "mask.png");
		const { writeFileSync } = await import("node:fs");
		writeFileSync(file, mask);
		const margin = pixel(file, 32, 4);
		const photo = pixel(file, 32, 20);
		assert.ok(margin[0] > 200, `the new strip should be paintable, got ${margin}`);
		assert.ok(photo[0] < 20, `the photo should stay fixed, got ${photo}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
