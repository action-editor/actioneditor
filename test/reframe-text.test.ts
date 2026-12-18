import assert from "node:assert/strict";
import test from "node:test";
import {
	fitAxisToText,
	indexedTextAt,
	markPersistentText,
	textClippedRatio,
} from "../packages/actioneditor-core/src/ai/auto-reframe-engine";
import { sanitizeTextRows } from "../lib/source/vision/persist";
import { SET_TEXT_MIN_SEC, toIndexedTextRegions } from "../lib/source/vision/reframe-text";
import { textRegionsToZones } from "../lib/video-template/layout-engine";

test("slide avoid zones normalize by the image, not the detector's canvas", () => {
	// A caption across the lower middle of a 1920x1080 image.
	const [zone] = textRegionsToZones([{ x: 480, y: 810, width: 960, height: 108 }], 1920, 1080);
	const want = { x: 0.25, y: 0.75, w: 0.5, h: 0.1 };
	for (const k of ["x", "y", "w", "h"] as const) {
		assert.ok(Math.abs(zone[k] - want[k]) < 1e-9, `${k}: ${zone[k]}`);
	}
	const [edge] = textRegionsToZones([{ x: 1800, y: 1000, width: 300, height: 200 }], 1920, 1080);
	assert.ok(edge.x + edge.w <= 1 && edge.y + edge.h <= 1, "clamped to the canvas");
	assert.deepEqual(textRegionsToZones([{ x: 1, y: 1, width: 1, height: 1 }], 0, 0), []);
});
import {
	buildTextSpans,
	ctcDecode,
	pickRead,
	textBoxesFromProbMap,
	textSimilarity,
} from "../workers/ai-image-video/src/text-ocr.mjs";

test("CTC drops blanks and repeats and maps the last class to a space", () => {
	const keys = ["Y", "O", "U", "C", "A", "N"];
	const classes = keys.length + 2;
	const row = (c: number, p = 0.9) => {
		const r = new Array(classes).fill((1 - p) / (classes - 1));
		r[c] = p;
		return r;
	};
	// Y Y O U _ space C A N N, with blanks (class 0) between repeats.
	const steps = [row(1), row(1), row(2), row(3), row(classes - 1), row(4), row(5), row(6), row(0), row(6)];
	const out = ctcDecode(new Float32Array(steps.flat()), steps.length, classes, keys);
	assert.equal(out.text, "YOU CANN");
	assert.ok(out.confidence > 0.85);
	assert.deepEqual(ctcDecode(new Float32Array(row(0).concat(row(0))), 2, classes, keys), {
		text: "",
		confidence: 0,
	});
});

test("Latin lines take the English read; CJK lines keep the multilingual one", () => {
	const multi = { text: "THISCHANGEDEVERYTHING", confidence: 0.99 };
	const english = { text: "THIS CHANGED EVERYTHING", confidence: 0.97 };
	assert.equal(pickRead(multi, english).text, "THIS CHANGED EVERYTHING");
	assert.equal(pickRead({ text: "大促销", confidence: 0.95 }, { text: "XIJ", confidence: 0.7 }).text, "大促销");
	assert.equal(pickRead(multi, { text: "TH1S", confidence: 0.3 }).text, multi.text, "weak English read loses");
});

test("OCR flicker of one character still counts as the same line", () => {
	assert.equal(textSimilarity("THIS CHANGED EVERYTHING", "this changed everything!"), 1);
	assert.ok(textSimilarity("THIS CHANGED EVERYTHING", "THIS CHANGFD EVERYTHING") >= 0.9);
	assert.ok(textSimilarity("YOU CAN", "MAKE MONEY") < 0.5);
});

test("frames merge into spans; a new caption in the same place starts a new one", () => {
	const box = { x: 700, y: 800, width: 500, height: 100, score: 0.95 };
	const line = (text: string, dx = 0) => ({ ...box, x: box.x + dx, text, textScore: 0.95 });
	const frames = [
		{ t: 0, lines: [line("YOU CAN")] },
		{ t: 0.5, lines: [line("YOU CAN", 4)] },
		{ t: 1, lines: [line("YOU CAN")] },
		{ t: 1.5, lines: [line("MAKE MONEY")] },
		{ t: 2, lines: [line("MAKE MONEY")] },
		// A one-frame title in the corner: brief text is still a span.
		{ t: 2.5, lines: [line("MAKE MONEY"), { x: 40, y: 40, width: 300, height: 60, score: 0.9, text: "LIVE", textScore: 0.9 }] },
		{ t: 3, lines: [] },
		{ t: 3.5, lines: [] },
	];
	const spans = buildTextSpans(frames, 0.5, 1920, 1080);
	assert.deepEqual(
		spans.map((s: { text: string; tSec: number; tEndSec: number }) => [s.text, s.tSec, s.tEndSec]),
		[
			["YOU CAN", 0, 1.5],
			["MAKE MONEY", 1.5, 3],
			["LIVE", 2.5, 3],
		],
	);
	assert.equal(spans[0].box.width, 504, "span box is the union of its frames");
	assert.equal(spans[0].frameWidth, 1920);
});

test("DBNet map decodes one line, grows it, and drops specks", () => {
	const mapW = 100;
	const mapH = 50;
	const prob = new Float32Array(mapW * mapH);
	// A 40x6 text core at (30, 20).
	for (let y = 20; y < 26; y++) for (let x = 30; x < 70; x++) prob[y * mapW + x] = 0.9;
	// A 2x2 speck: below the minimum side, never a box.
	for (let y = 5; y < 7; y++) for (let x = 5; x < 7; x++) prob[y * mapW + x] = 0.95;
	const boxes = textBoxesFromProbMap(prob, mapW, mapH, { frameW: 1000, frameH: 500 });
	assert.equal(boxes.length, 1);
	const [b] = boxes;
	// grow = 40*6*1.6 / (2*46) ≈ 4.17 map px, then x10 to frame px.
	assert.ok(Math.abs(b.x - (30 - 4.174) * 10) < 0.5);
	assert.ok(Math.abs(b.width - (40 + 2 * 4.174) * 10) < 1);
	assert.ok(b.height > 60 && b.height < 150);
	assert.ok(b.score > 0.85);
});

test("DBNet map drops text shorter than 1% of the frame", () => {
	// Map and frame share a scale, so the grown line is about 7.6 px tall.
	const line = (mapW: number, mapH: number) => {
		const prob = new Float32Array(mapW * mapH);
		for (let y = 50; y < 53; y++) for (let x = 20; x < 80; x++) prob[y * mapW + x] = 0.9;
		return textBoxesFromProbMap(prob, mapW, mapH, { frameW: mapW, frameH: mapH });
	};
	assert.equal(line(100, 500).length, 1, "1% of 500 is 5 px");
	assert.equal(line(100, 1000).length, 0, "1% of 1000 is 10 px");
});

test("crop pans to take a caption whole before it grows", () => {
	// 1920-wide source, 608-wide 9:16 crop at x=600. Caption 520..1100 is cut.
	const fit = fitAxisToText({
		start: 600,
		length: 608,
		extent: 1920,
		text: [[520, 1100]],
		face: [700, 900],
		maxExpansion: 0.25,
	});
	assert.equal(fit.length, 608, "fits by moving, no growth");
	assert.ok(fit.start <= 520 && fit.start + fit.length >= 1100);
	assert.equal(fit.clipped, false);
	assert.equal(fit.changed, true);
});

test("crop grows up to the cap, then reports the cut", () => {
	const wide = fitAxisToText({
		start: 600,
		length: 608,
		extent: 1920,
		text: [[560, 1260]],
		face: null,
		maxExpansion: 0.25,
	});
	assert.equal(wide.length, 700, "700 px caption fits inside 608 * 1.25 = 760");
	assert.equal(wide.clipped, false);

	const tooWide = fitAxisToText({
		start: 600,
		length: 608,
		extent: 1920,
		text: [[200, 1700]],
		face: null,
		maxExpansion: 0.25,
	});
	assert.equal(tooWide.length, 760);
	assert.equal(tooWide.clipped, true);
});

test("text that cannot fit beside the face never pushes the face out", () => {
	// A backdrop sign to the right of the presenter: union is far wider than 760.
	const fit = fitAxisToText({
		start: 610,
		length: 608,
		extent: 1920,
		text: [[1180, 1793]],
		face: [830, 1000],
		maxExpansion: 0.25,
	});
	assert.equal(fit.clipped, true);
	assert.ok(fit.start <= 830, "face left edge in frame");
	assert.ok(fit.start + fit.length >= 1000, "face right edge in frame");
});

test("text the crop does not touch, or holds whole, leaves it alone", () => {
	const outside = fitAxisToText({
		start: 600,
		length: 608,
		extent: 1920,
		text: [[1400, 1800]],
		face: null,
		maxExpansion: 0.25,
	});
	assert.deepEqual(
		{ start: outside.start, length: outside.length, changed: outside.changed },
		{ start: 600, length: 608, changed: false },
	);
	const inside = fitAxisToText({
		start: 600,
		length: 608,
		extent: 1920,
		text: [[650, 1100]],
		face: null,
		maxExpansion: 0.25,
	});
	assert.equal(inside.changed, false);
});

test("a box that holds still across stills is set text; captions are not", () => {
	const sign = (time: number) => ({
		time,
		x: 1228 + (time % 4),
		y: 131,
		width: 565,
		height: 307,
		confidence: 0.99,
	});
	const caption = (time: number, width: number) => ({
		time,
		x: 960 - width / 2,
		y: 800,
		width,
		height: 110,
		confidence: 0.99,
	});
	const marked = markPersistentText([
		sign(0),
		sign(2),
		sign(4),
		sign(6),
		caption(0, 450),
		caption(2, 900),
		caption(4, 300),
		caption(6, 620),
	]);
	assert.deepEqual(
		marked.map((r) => r.persistent),
		[true, true, true, true, false, false, false, false],
	);
	assert.equal(
		markPersistentText([sign(0), sign(2), sign(4)]).every((r) => !r.persistent),
		true,
		"three stills is not enough",
	);
});

test("index text applies between the stills that bracket a frame", () => {
	const regions = [
		{ time: 0, x: 10, y: 10, width: 100, height: 20, confidence: 0.9 },
		{ time: 4, x: 10, y: 400, width: 100, height: 20, confidence: 0.9 },
	];
	assert.equal(indexedTextAt(regions, 1.5).length, 1);
	assert.equal(indexedTextAt(regions, 2.5).length, 1);
	assert.equal(indexedTextAt(regions, 2.0).length, 0, "2s from both stills");
	assert.equal(indexedTextAt(regions, 9).length, 0);
});

test("stored boxes move to the clip clock and the video's pixels", () => {
	const out = toIndexedTextRegions(
		[
			{
				tSec: 64,
				tEndSec: null,
				x: 442,
				y: 836,
				width: 1037,
				height: 66,
				score: 0.99,
				frameWidth: 1920,
				frameHeight: 1080,
				text: null,
				textScore: null,
			},
			{
				tSec: 66,
				tEndSec: null,
				x: 1,
				y: 1,
				width: 1,
				height: 1,
				score: 1,
				frameWidth: 0,
				frameHeight: 0,
				text: null,
				textScore: null,
			},
		],
		{ startSec: 60, videoWidth: 960, videoHeight: 540 },
	);
	assert.equal(out.length, 1, "rows without frame size are dropped");
	assert.deepEqual(out[0], {
		time: 4,
		x: 221,
		y: 418,
		width: 518.5,
		height: 33,
		confidence: 0.99,
	});
	assert.equal(
		textClippedRatio([
			{ time: 0, cropX: 0, cropY: 0, cropWidth: 1, cropHeight: 1, scale: 1, textClipped: true },
			{ time: 1, cropX: 0, cropY: 0, cropWidth: 1, cropHeight: 1, scale: 1 },
		]),
		0.5,
	);
});

test("spans carry their end; long ones are set text, short ones are overlays", () => {
	const row = (tSec: number, tEndSec: number) => ({
		tSec,
		tEndSec,
		x: 100,
		y: 100,
		width: 400,
		height: 80,
		score: 0.95,
		frameWidth: 1280,
		frameHeight: 720,
		text: "LIVE",
		textScore: 0.95,
	});
	const [title, sign] = toIndexedTextRegions(
		[row(10, 16), row(0, SET_TEXT_MIN_SEC + 1)],
		{ startSec: 8, videoWidth: 1280, videoHeight: 720 },
	);
	assert.equal(title.endTime, 8);
	assert.equal(title.persistent, false, "a title held for 6s is an overlay");
	assert.equal(sign.persistent, true);
	assert.equal(markPersistentText([title, title, title, title, title])[0].persistent, false);
	// A 0.5s caption is on screen only inside its span (plus a quarter second).
	const flash = { time: 3, endTime: 3.5, x: 0, y: 0, width: 10, height: 10, confidence: 1 };
	assert.equal(indexedTextAt([flash], 3.2).length, 1);
	assert.equal(indexedTextAt([flash], 3.7).length, 1);
	assert.equal(indexedTextAt([flash], 4).length, 0);
	assert.equal(indexedTextAt([flash], 2.5).length, 0);
});

test("text rows without a usable box or frame size are not saved", () => {
	const good = {
		tSec: 2,
		score: 0.9,
		box: { x: 1, y: 2, width: 30, height: 10 },
		frameWidth: 1920,
		frameHeight: 1080,
	};
	assert.equal(
		sanitizeTextRows([
			good,
			{ ...good, box: { x: 1, y: 2, width: 0, height: 10 } },
			{ ...good, frameHeight: 0 },
			{ ...good, score: Number.NaN },
		]).length,
		1,
	);
});
