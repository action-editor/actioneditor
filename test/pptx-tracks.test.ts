/**
 * PowerPoint import: which track each clip goes on.
 * Tracks are by role (layout, pictures, shapes, tables, charts, text, titles,
 * footer), one clip kind each; clips that do not overlap share a track, and
 * clips that overlap keep the slide's front-to-back order.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { PptxFill, PptxGeometry, PptxItem, PptxScenes, PptxShapeItem, PptxSlide, PptxTextBody } from "../lib/doc-parse/pptx-scene";
import { type PptxImportResult, pptxScenesToEdit } from "../lib/template/pptx-to-template";

const solid = (color: string): PptxFill => ({ type: "solid", color, alpha: 1 });
const rect: PptxGeometry = { type: "preset", name: "rect", adjust: {} };
const triangle: PptxGeometry = { type: "preset", name: "triangle", adjust: {} };

function body(text: string): PptxTextBody {
	return {
		paragraphs: [
			{
				runs: [{ text, font: "Open Sans", size: 18, bold: false, italic: false, underline: false, strike: false, allCaps: false, color: "#000000", alpha: 1 }],
				level: 0,
				align: "left",
				bullet: null,
				lineSpacing: null,
				lineSpacingPoints: null,
				spaceBefore: 0,
				spaceAfter: 0,
				indent: 0,
				emptySize: 18,
			},
		],
		anchor: "top",
		insets: { left: 7, top: 4, right: 7, bottom: 4 },
		wrap: true,
		vertical: null,
	};
}

function shape(name: string, x: number, y: number, w: number, h: number, over: Partial<PptxShapeItem> = {}): PptxShapeItem {
	return {
		kind: "shape",
		name,
		id: name,
		transform: { x, y, width: w, height: h, rotation: 0, flipH: false, flipV: false },
		origin: "slide",
		placeholder: null,
		groups: [],
		geometry: rect,
		fill: solid("#3366cc"),
		line: null,
		text: null,
		connector: false,
		...over,
	};
}

function slide(number: number, items: PptxItem[]): PptxSlide {
	return { number, hidden: false, background: solid("#ffffff"), items, notes: "", transition: null, advanceAfterMs: null, hasAnimations: false };
}

const frame = (n: number) => shape(`Frame ${n}`, 10, 10, 940, 520, { origin: "layout", fill: { type: "none" }, line: { color: "#999999", alpha: 1, width: 1, dash: null, headEnd: "none", tailEnd: "none" } } as Partial<PptxShapeItem>);

const deck: PptxScenes = {
	width: 960,
	height: 540,
	fonts: ["Open Sans"],
	notes: [],
	mediaPaths: [],
	readMedia: async () => null,
	slides: [
		slide(1, [
			frame(1),
			shape("Title 1", 40, 30, 600, 60, { placeholder: "title", fill: { type: "none" }, text: body("Four steps") }),
			// Four boxes in a row, each with its label: they never overlap one another.
			...[0, 1, 2, 3].map((i) => shape(`Step ${i + 1}`, 40 + i * 220, 200, 200, 120, { text: body(`Step ${i + 1}`) })),
		]),
		slide(2, [
			frame(2),
			// A pile: a plain box, a triangle (SVG) over it, a plain box over that.
			shape("Under", 100, 100, 300, 200),
			shape("Middle", 150, 150, 300, 200, { geometry: triangle, fill: solid("#cc3333") }),
			shape("Over", 200, 200, 300, 200, { fill: solid("#33cc33") }),
			shape("Slide Number 9", 880, 500, 60, 30, { placeholder: "sldNum", fill: { type: "none" }, text: body("2") }),
		]),
	],
};

type Clip = Record<string, any> & { openreelTrack: { id: string; name: string } };

function tracks(result: PptxImportResult): Clip[][] {
	return (result.edit.timeline as { tracks: { clips: Clip[] }[] }).tracks.map((t) => t.clips);
}

/** Front first: the index of the track holding the named item's clip of the given asset type. */
function trackOf(result: PptxImportResult, name: string, type?: string): number {
	const ids = new Set(result.scenes.flatMap((s) => s.items.filter((i) => i.name === name).map((i) => i.clipId)));
	const all = tracks(result);
	const at = all.findIndex((clips) => clips.some((c) => ids.has(c.id) && (!type || c.asset.type === type)));
	assert.ok(at >= 0, `${name} ${type ?? ""} placed`);
	return at;
}

async function build() {
	return pptxScenesToEdit(deck, { assetUrl: async () => null });
}

test("tracks are named for what they hold, one kind of clip each", async () => {
	const result = await build();
	const all = tracks(result);
	const names = all.map((clips) => clips[0]!.openreelTrack.name);
	assert.equal(new Set(names).size, names.length, "no two tracks share a name");
	const bases = names.map((n) => n.replace(/ \d+$/, ""));
	for (const want of ["Background", "Layout shapes", "Shapes", "Text", "Titles", "Footer"]) assert.ok(bases.includes(want), `has ${want}: ${names.join(", ")}`);
	for (const clips of all) {
		const kinds = new Set(clips.map((c) => (c.asset.type === "rich-text" ? "text" : c.asset.type === "image" || c.asset.type === "video" ? "media" : "graphic")));
		assert.equal(kinds.size, 1, `${clips[0]!.openreelTrack.name} holds one kind`);
		assert.equal(new Set(clips.map((c) => c.openreelTrack.id)).size, 1);
	}
	assert.ok(all.length <= 8, `few tracks: ${names.join(", ")}`);
	assert.equal(names[names.length - 1], "Background", "the background is the rearmost track");
});

test("clips that do not overlap share a track; a layout drawing keeps one track across slides", async () => {
	const result = await build();
	const boxes = [1, 2, 3, 4].map((n) => trackOf(result, `Step ${n}`, "shape"));
	assert.equal(new Set(boxes).size, 1, "the four boxes share a track");
	const labels = [1, 2, 3, 4].map((n) => trackOf(result, `Step ${n}`, "rich-text"));
	assert.equal(new Set(labels).size, 1, "the four labels share a track");
	assert.ok(labels[0]! < boxes[0]!, "labels are in front of their boxes");
	assert.equal(trackOf(result, "Frame 1"), trackOf(result, "Frame 2"));
	assert.ok(trackOf(result, "Title 1") < trackOf(result, "Frame 1"));
});

test("overlapping clips keep the slide's order, also against the editor drawing SVGs after plain shapes", async () => {
	const result = await build();
	const under = trackOf(result, "Under");
	const middle = trackOf(result, "Middle");
	const over = trackOf(result, "Over");
	// The triangle can share the plain box's track: a graphics track draws SVGs after shapes.
	assert.ok(middle <= under);
	// A plain box over an SVG on one track would be drawn behind it: it needs a track in front.
	assert.ok(over < middle, "the top box is in front of the triangle");
	const names = tracks(result).map((clips) => clips[0]!.openreelTrack.name);
	assert.ok(names.includes("Shapes 1") && names.includes("Shapes 2"), "the second shapes track is numbered");
});
