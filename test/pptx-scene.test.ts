/**
 * lib/doc-parse/pptx-scene.ts reads a deck as scenes: every item on every
 * slide with its place and style.
 * The deck (test/fixtures/pptx-deck.ts) is built by hand so each OOXML feature is checked on its own:
 * slide order from the presentation, the layout → master placeholder chain,
 * theme colours and fonts, master drawings, groups, crop, custom shapes,
 * tables, charts, media, notes, transitions, hidden slides.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import JSZip from "jszip";
import {
	autoNumber,
	parsePptxScenes,
	type PptxItem,
	type PptxShapeItem,
	resolvePartPath,
	textOfBody,
} from "../lib/doc-parse/pptx-scene";
import { body, NS, PNG, para, pptxTestDeck as deck, sp, xfrm } from "./fixtures/pptx-deck";

function byName<K extends PptxItem["kind"]>(items: PptxItem[], name: string, kind: K): Extract<PptxItem, { kind: K }> {
	const hit = items.find((i) => i.name === name);
	assert.ok(hit, `no item named ${name}`);
	assert.equal(hit.kind, kind, `${name} is ${hit.kind}`);
	return hit as Extract<PptxItem, { kind: K }>;
}

test("resolvePartPath and autoNumber", () => {
	assert.equal(resolvePartPath("ppt/slides/slide1.xml", "../media/image1.png"), "ppt/media/image1.png");
	assert.equal(resolvePartPath("ppt/presentation.xml", "slides/slide2.xml"), "ppt/slides/slide2.xml");
	assert.equal(resolvePartPath("ppt/slides/slide1.xml", "/ppt/media/a.png"), "ppt/media/a.png");
	assert.equal(autoNumber("arabicPeriod", 3), "3.");
	assert.equal(autoNumber("alphaLcParenR", 2), "b)");
	assert.equal(autoNumber("romanUcPeriod", 4), "IV.");
	assert.equal(autoNumber("alphaUcParenBoth", 28), "(AB)");
});

test("slide size, order from the presentation, hidden slides and master drawings", async () => {
	const deckScenes = await parsePptxScenes(await deck());
	assert.equal(deckScenes.width, 960);
	assert.equal(deckScenes.height, 540);
	assert.equal(deckScenes.slides.length, 2);
	const [first, second] = deckScenes.slides;
	// slide2.xml comes first, is hidden and turns the master's drawings off.
	assert.equal(first!.hidden, true);
	assert.deepEqual(
		first!.items.map((i) => i.name),
		["TextBox 1"],
	);
	assert.equal(second!.hidden, false);
	// The master's brand bar sits behind the slide's own items; placeholders of the
	// master and layout are prompts and never drawn.
	assert.equal(second!.items[0]!.name, "Brand bar");
	assert.equal(second!.items[0]!.origin, "master");
	assert.ok(!second!.items.some((i) => i.name === "Title Placeholder 1" || i.name === "Text Placeholder 2"));
});

test("backgrounds: the slide's own gradient, else the master's theme colour", async () => {
	const { slides } = await parsePptxScenes(await deck());
	assert.deepEqual(slides[0]!.background, {
		type: "gradient",
		angle: 90,
		stops: [
			{ position: 0, color: "#ffffff", alpha: 1 },
			{ position: 1, color: "#000000", alpha: 1 },
		],
	});
	assert.deepEqual(slides[1]!.background, { type: "solid", color: "#eeeeee", alpha: 1 });
});

test("placeholders take their box and text style from the layout and master", async () => {
	const { slides } = await parsePptxScenes(await deck());
	const items = slides[1]!.items;
	const title = byName(items, "Title 1", "shape");
	// No box on the slide or layout: the master's.
	assert.deepEqual(
		{ x: title.transform.x, y: title.transform.y, w: title.transform.width },
		{ x: 66, y: 28.75, w: 828 },
	);
	const run = title.text!.paragraphs[0]!.runs[0]!;
	assert.deepEqual(
		{ font: run.font, size: run.size, bold: run.bold, color: run.color },
		{ font: "Montserrat", size: 44, bold: true, color: "#1f2937" },
	);
	assert.equal(title.text!.paragraphs[0]!.align, "center");
	assert.equal(title.placeholder, "title");

	// The body's box is the layout's (matched by idx), its bullets the master's.
	const content = byName(items, "Content Placeholder 2", "shape");
	assert.equal(content.transform.y, 2000000 / 12700);
	const paras = content.text!.paragraphs;
	assert.deepEqual(
		paras.map((p) => [p.bullet, p.runs[0]!.text, p.runs[0]!.size, p.runs[0]!.font]),
		[
			["•", "Revenue up", 28, "Open Sans"],
			["•", "Costs down", 28, "Open Sans"],
			["1)", "First step", 18, "Open Sans"],
			["2)", "Second step", 18, "Open Sans"],
		],
	);
	assert.equal(paras[0]!.indent, 18);
	// An empty placeholder draws nothing.
	assert.ok(!items.some((i) => i.name === "Subtitle 3"));
});

test("text: mixed runs, line breaks, autofit, anchor and insets", async () => {
	const { slides, fonts } = await parsePptxScenes(await deck());
	const box = byName(slides[0]!.items, "TextBox 1", "shape");
	assert.equal(box.fill.type, "none");
	const p = box.text!.paragraphs[0]!;
	assert.equal(p.align, "right");
	assert.deepEqual(
		p.runs.map((r) => [r.text, r.size, r.bold, r.italic, r.underline, r.font, r.color]),
		[
			["Bold ", 10, true, false, false, "Georgia", "#123456"],
			["then plain", 10, false, true, true, "Open Sans", "#000000"],
			["\n", 9, false, false, false, "Open Sans", "#000000"],
			["next line", 10, false, false, false, "Open Sans", "#000000"],
		],
	);
	assert.equal(box.text!.anchor, "middle");
	assert.equal(box.text!.insets.left, 0);
	assert.equal(box.text!.insets.top, 3.6);
	assert.equal(textOfBody(box.text), "Bold then plain\nnext line");
	assert.deepEqual(fonts, ["Georgia", "Montserrat", "Open Sans"]);
});

test("shapes: groups, group fill, custom outlines, style refs, rotation, connectors", async () => {
	const { slides } = await parsePptxScenes(await deck());
	const items = slides[1]!.items;

	// The group scales its child space 2×: child (500000, 0, 500000²) → (2000000, 1000000, 1000000²).
	const inner = byName(items, "Inner box", "shape");
	assert.deepEqual(inner.transform, { x: 2000000 / 12700, y: 1000000 / 12700, width: 1000000 / 12700, height: 1000000 / 12700, rotation: 0, flipH: false, flipV: false });
	assert.deepEqual(inner.groups, ["Group 5"]);
	assert.deepEqual(inner.fill, { type: "solid", color: "#abcdef", alpha: 1 });
	assert.deepEqual(inner.geometry, { type: "preset", name: "ellipse", adjust: {} });

	const free = byName(items, "Freeform 6", "shape");
	assert.deepEqual(free.geometry, { type: "path", d: "M0 100 L50 0 L100 100 Z", width: 100, height: 100 });

	const rounded = byName(items, "Rounded Rectangle 7", "shape");
	assert.deepEqual(rounded.geometry, { type: "preset", name: "roundRect", adjust: { adj: 25000 } });
	assert.equal(rounded.transform.rotation, 90);
	assert.equal(rounded.transform.flipH, true);
	assert.deepEqual(rounded.fill, { type: "solid", color: "#00ff00", alpha: 1 });
	assert.deepEqual(
		{ color: rounded.line!.color, width: rounded.line!.width },
		{ color: "#800000", width: 2 },
	);
	// fontRef gives the text its colour.
	assert.equal(rounded.text!.paragraphs[0]!.runs[0]!.color, "#ffffff");

	const arrow = byName(items, "Straight Arrow Connector 8", "shape") as PptxShapeItem;
	assert.equal(arrow.connector, true);
	assert.deepEqual(
		{ width: arrow.line!.width, color: arrow.line!.color, tail: arrow.line!.tailEnd, head: arrow.line!.headEnd },
		{ width: 3, color: "#333333", tail: "triangle", head: "none" },
	);

	// The master's bar: accent1 at half luminance.
	assert.deepEqual(byName(items, "Brand bar", "shape").fill, { type: "solid", color: "#800000", alpha: 1 });
	assert.ok(!items.some((i) => i.name === "Hidden 12"));
});

test("pictures, media, tables and charts", async () => {
	const scenes = await parsePptxScenes(await deck());
	const items = scenes.slides[1]!.items;

	const pic = byName(items, "Picture 13", "picture");
	assert.equal(pic.media, "ppt/media/image1.png");
	assert.deepEqual(pic.crop, { left: 0.1, top: 0, right: 0.2, bottom: 0 });
	assert.equal(pic.alpha, 0.5);
	assert.equal(pic.geometry.type === "preset" && pic.geometry.name, "ellipse");
	assert.equal(pic.browserCanShow, true);
	assert.equal(byName(items, "Picture 14", "picture").browserCanShow, false);

	const clip = byName(items, "Clip 9", "media");
	assert.deepEqual(
		{ kind: clip.mediaKind, media: clip.media, url: clip.url, poster: clip.poster },
		{ kind: "video", media: "ppt/media/media1.mp4", url: null, poster: "ppt/media/image1.png" },
	);

	const table = byName(items, "Table 10", "table");
	assert.deepEqual(table.columns, [100, 100]);
	assert.equal(table.rows.length, 2);
	assert.equal(table.rows[0]!.cells[0]!.colSpan, 2);
	assert.equal(table.rows[0]!.cells[1]!.merged, true);
	assert.deepEqual(table.rows[0]!.cells[0]!.fill, { type: "solid", color: "#dddddd", alpha: 1 });
	assert.equal(textOfBody(table.rows[1]!.cells[1]!.text), "B");
	assert.equal(table.styled, true);

	const chart = byName(items, "Chart 11", "frame");
	assert.equal(chart.frameKind, "chart");
	assert.equal(chart.fallback, null);

	assert.deepEqual(scenes.mediaPaths, ["ppt/media/image1.png", "ppt/media/image2.emf", "ppt/media/media1.mp4"]);
	assert.deepEqual(await scenes.readMedia("ppt/media/image1.png"), new Uint8Array(PNG));
	assert.equal(await scenes.readMedia("ppt/media/missing.png"), null);
});

test("notes, transitions, animations and the import notes", async () => {
	const scenes = await parsePptxScenes(await deck());
	const s = scenes.slides[1]!;
	assert.equal(s.notes, "Say the numbers.\nThen pause.");
	assert.deepEqual(s.transition, { type: "fade", durationMs: 1000 });
	assert.equal(s.advanceAfterMs, 4000);
	assert.equal(s.hasAnimations, true);
	assert.equal(scenes.slides[0]!.transition, null);
	assert.deepEqual(
		scenes.notes.map((n) => `${n.slide}:${n.item ?? "-"}:${n.code}`).sort(),
		["2:-:animations", "2:Chart 11:chart_left_out", "2:Picture 14:picture_format", "2:Table 10:table_style"].sort(),
	);
});

test("a bare deck (no rels, theme or slide list) still reads", async () => {
	const zip = new JSZip();
	zip.file("ppt/presentation.xml", `<?xml version="1.0"?><p:presentation ${NS}><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`);
	zip.file(
		"ppt/slides/slide1.xml",
		`<?xml version="1.0"?><p:sld ${NS}><p:cSld><p:spTree>${sp(2, "Box", { spPr: xfrm(914400, 914400, 914400, 914400), txBody: body(para("Hello", "", ' sz="3200"')) })}</p:spTree></p:cSld></p:sld>`,
	);
	const scenes = await parsePptxScenes(await zip.generateAsync({ type: "uint8array" }));
	assert.equal(scenes.width, 720);
	const box = scenes.slides[0]!.items[0] as PptxShapeItem;
	assert.deepEqual(box.transform, { x: 72, y: 72, width: 72, height: 72, rotation: 0, flipH: false, flipV: false });
	assert.equal(box.text!.paragraphs[0]!.runs[0]!.size, 32);
	assert.deepEqual(scenes.slides[0]!.background, { type: "solid", color: "#ffffff", alpha: 1 });
});
