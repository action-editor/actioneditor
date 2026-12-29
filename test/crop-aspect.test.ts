import assert from "node:assert/strict";
import { test } from "node:test";
import {
	aspectInFractions,
	CROP_SHAPES,
	type CropRect,
	type CropResizeHandle,
	centreOn,
	cropOfShape,
	fitCropToAspect,
	resizeCropLocked,
} from "../packages/actioneditor-editor/editor/preview/crop-aspect";

const FULL: CropRect = { x: 0, y: 0, width: 1, height: 1 };
const SOURCES = [
	{ width: 1920, height: 1080 },
	{ width: 1080, height: 1920 },
	{ width: 1000, height: 1000 },
];
const SHAPES = CROP_SHAPES.map((s) => s.value);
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

/** A crop's size in the picture's pixels. */
const pixels = (c: CropRect, source: { width: number; height: number }) => [Math.round(c.width * source.width), Math.round(c.height * source.height)];

test("trying several shapes gives each one as large as the first time", () => {
	const wide = SOURCES[0];
	const tried = [1, 9 / 16, 1, 16 / 9, 3 / 4, 16 / 9].map((shape) => pixels(cropOfShape(FULL, shape, wide), wide));
	assert.deepEqual(tried, [[1080, 1080], [608, 1080], [1080, 1080], [1920, 1080], [810, 1080], [1920, 1080]]);
});

test("a saved crop a shape button made is not cut smaller by the next shape", () => {
	for (const source of SOURCES)
		for (const first of SHAPES)
			for (const next of SHAPES) {
				// Applied, moved aside, and the crop window opened again.
				const saved = { ...cropOfShape(FULL, first, source), x: 0, y: 0 };
				const crop = cropOfShape(saved, next, source);
				const largest = cropOfShape(FULL, next, source);
				near(crop.width, largest.width, "width");
				near(crop.height, largest.height, "height");
				inside(crop);
			}
});

test("a size made by hand is the size every shape is cut from", () => {
	const wide = SOURCES[0];
	const byHand = { x: 0.3, y: 0.1, width: 800 / 1920, height: 800 / 1080 };
	const tried = [9 / 16, 16 / 9, 1].map((shape) => pixels(cropOfShape(byHand, shape, wide), wide));
	assert.deepEqual(tried, [[450, 800], [800, 450], [800, 800]]);
});

test("a crop moved by hand keeps its place in the next shape, inside the picture", () => {
	const wide = SOURCES[0];
	const square = cropOfShape(FULL, 1, wide);
	for (const x of [0, 0.1, 0.2, 1 - square.width]) {
		const moved = { ...square, x };
		const cutFrom = centreOn(FULL, moved);
		const middle = x + square.width / 2;
		const tall = cropOfShape(cutFrom, 9 / 16, wide);
		assert.deepEqual(pixels(tall, wide), [608, 1080]);
		near(tall.x + tall.width / 2, middle, "the middle");
		const all = cropOfShape(cutFrom, 16 / 9, wide);
		assert.deepEqual(pixels(all, wide), [1920, 1080]);
		inside(all);
		// The whole picture has no other place; the square goes back to the one it was moved to.
		near(cropOfShape(cutFrom, 1, wide).x, x, "x");
	}
});
