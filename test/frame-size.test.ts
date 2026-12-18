import assert from "node:assert/strict";
import { test } from "node:test";
import {
	chooseFramePlan,
	frameFit,
	layoutCutouts,
	parseFrameSpec,
	resolveStillSize,
	resolveVideoSize,
} from "../workers/gpu-panel/frame-size.mjs";

test("aspect text accepts ratios and explicit pixels", () => {
	assert.equal(parseFrameSpec("9:16")?.ratio, 9 / 16);
	assert.equal(parseFrameSpec("9 / 16")?.ratio, 9 / 16);
	assert.equal(parseFrameSpec("1.91:1")?.ratio, 1.91);
	assert.equal(parseFrameSpec("2.35")?.ratio, 2.35);
	assert.deepEqual(parseFrameSpec("1080x1920"), { width: 1080, height: 1920 });
	assert.equal(parseFrameSpec(""), null);
});

test("a named still ratio uses its preset and a custom ratio keeps its shape", () => {
	assert.deepEqual(resolveStillSize({ aspectRatio: "9:16" }), { width: 768, height: 1344 });
	assert.deepEqual(resolveStillSize({ aspectRatio: "1:1" }), { width: 1024, height: 1024 });
	const custom = resolveStillSize({ aspectRatio: "2.35:1" });
	assert.ok(custom);
	assert.ok(Math.abs(custom.width / custom.height - 2.35) < 0.05);
	const exact = resolveStillSize({ width: 800, height: 1000 });
	assert.equal(exact.width % 16, 0);
	assert.equal(exact.height % 16, 0);
});

test("video sizes stay inside the Wan frame", () => {
	assert.deepEqual(resolveVideoSize({ aspectRatio: "9:16" }), { width: 480, height: 832 });
	assert.deepEqual(resolveVideoSize({ aspectRatio: "16:9" }), { width: 832, height: 480 });
	const wide = resolveVideoSize({ aspectRatio: "2.35:1" });
	assert.ok(wide);
	assert.ok(Math.max(wide.width, wide.height) <= 832);
	assert.ok(Math.min(wide.width, wide.height) <= 480);
	assert.ok(Math.abs(wide.width / wide.height - 2.35) < 0.08);
});

test("a small new edge is inpainted and a large shape change is a new background", () => {
	assert.equal(frameFit(1024, 1024, 1024, 1024).plan, "same");
	assert.equal(frameFit(1000, 1000, 1040, 1080).plan, "ends");
	assert.equal(frameFit(1024, 1024, 1024, 1088).plan, "ends");
	assert.equal(frameFit(1024, 1024, 1024, 1152).plan, "sides");
	assert.equal(frameFit(1920, 1080, 768, 1344).plan, "sides");
	assert.equal(chooseFramePlan(frameFit(1920, 1080, 768, 1344), "inpaint"), "sides");
	assert.equal(chooseFramePlan(frameFit(1024, 1024, 1024, 1088), "inpaint"), "ends");
	assert.equal(chooseFramePlan(frameFit(1024, 1024, 1024, 1024), "redraw"), "sides");
	assert.equal(chooseFramePlan(frameFit(1024, 1024, 1024, 1024), "auto", { background: true }), "sides");
});

test("several subjects share the bottom of the frame", () => {
	const boxes = layoutCutouts(768, 1344, [
		{ width: 400, height: 800 },
		{ width: 400, height: 800 },
	]);
	assert.equal(boxes.length, 2);
	assert.ok(boxes[0].x >= 0);
	assert.ok(boxes[1].x > boxes[0].x);
	assert.ok(boxes[1].x + boxes[1].width <= 768);
	assert.ok(boxes[0].y + boxes[0].height <= 1344);
});
