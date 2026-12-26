import assert from "node:assert/strict";
import { test } from "node:test";
import {
	aspectInFractions,
	type CropRect,
	type CropResizeHandle,
	fitCropToAspect,
	resizeCropLocked,
} from "../packages/actioneditor-editor/editor/preview/crop-aspect";

const FULL: CropRect = { x: 0, y: 0, width: 1, height: 1 };
const SOURCES = [
	{ width: 1920, height: 1080 },
	{ width: 1080, height: 1920 },
	{ width: 1000, height: 1000 },
];
const SHAPES = [9 / 16, 16 / 9, 1, 4 / 3, 3 / 4];
const HANDLES: CropResizeHandle[] = ["nw", "ne", "sw", "se", "n", "s", "e", "w"];

const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} is not ${b}`);
const inside = (c: CropRect) =>
	assert.ok(c.x >= -1e-9 && c.y >= -1e-9 && c.x + c.width <= 1 + 1e-9 && c.y + c.height <= 1 + 1e-9, JSON.stringify(c));

test("1:1 on a 16:9 picture is a centred square of pixels", () => {
	const crop = fitCropToAspect(FULL, aspectInFractions(1, SOURCES[0]));
	near(crop.width * 1920, 1080, "width");
	near(crop.height * 1080, 1080, "height");
	near(crop.x, (1 - crop.width) / 2, "x");
});

test("each shape button gives that shape in pixels", () => {
	for (const source of SOURCES)
		for (const shape of SHAPES) {
			const crop = fitCropToAspect(FULL, aspectInFractions(shape, source));
			near((crop.width * source.width) / (crop.height * source.height), shape, "shape");
			inside(crop);
		}
});

test("dragging any handle keeps the shape and stays in the picture", () => {
	for (const source of SOURCES)
		for (const shape of SHAPES) {
			const aspect = aspectInFractions(shape, source);
			const start = fitCropToAspect({ x: 0.2, y: 0.1, width: 0.5, height: 0.6 }, aspect);
			for (const handle of HANDLES)
				for (const dx of [-2, -0.1, 0, 0.1, 2])
					for (const dy of [-2, -0.1, 0, 0.1, 2]) {
						const crop = resizeCropLocked(start, handle, dx, dy, aspect);
						near(crop.width / crop.height, aspect, `${handle} ${dx},${dy}`);
						assert.ok(crop.width > 0 && crop.height > 0);
						inside(crop);
					}
		}
});

test("a corner drag holds the opposite corner", () => {
	const start = { x: 0.2, y: 0.2, width: 0.4, height: 0.4 };
	const crop = resizeCropLocked(start, "nw", 0.1, 0.1, 1);
	near(crop.x + crop.width, 0.6, "right");
	near(crop.y + crop.height, 0.6, "bottom");
	near(crop.width, 0.3, "width");
});
