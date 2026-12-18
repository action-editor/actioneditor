/**
 * PowerPoint import fidelity fixes found on real decks:
 * see-through shapes reach the editor, frames and one-corner tabs are drawn as
 * themselves, pictures carry their frame's outline, tables follow their own
 * column widths and draw their borders, weight names become weights.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { PptxFill, PptxGeometry, PptxItem, PptxScenes, PptxShapeItem, PptxSlide, PptxTableItem, PptxTextBody } from "../lib/doc-parse/pptx-scene";
import { shapeClipFromSideband } from "../lib/editor/engine-clips-from-sideband";
import { type ShotstackEdit, shotstackToOpenReel } from "../lib/template/converter";
import { fontFace, pictureOutline, type PptxAssetRequest, type PptxImportResult, pptxScenesToEdit, turnedAnchor, wrappedLines } from "../lib/template/pptx-to-template";

const realLog = console.log;
async function quiet<T>(fn: () => T | Promise<T>): Promise<T> {
	console.log = () => {};
	try {
		return await fn();
	} finally {
		console.log = realLog;
	}
}

const preset = (name: string, adjust: Record<string, number> = {}): PptxGeometry => ({ type: "preset", name, adjust });

function body(text: string, font = "Open Sans"): PptxTextBody {
	return {
		paragraphs: [
			{
				runs: [{ text, font, size: 24, bold: false, italic: false, underline: false, strike: false, allCaps: false, color: "#111111", alpha: 1 }],
				level: 0,
				align: "left",
				bullet: null,
				lineSpacing: null,
				lineSpacingPoints: null,
				spaceBefore: 0,
				spaceAfter: 0,
				indent: 0,
				emptySize: 24,
			},
		],
		anchor: "top",
		insets: { left: 7, top: 4, right: 7, bottom: 4 },
		wrap: true,
		vertical: null,
	};
}

const base = (name: string, x: number, y: number, w: number, h: number) => ({
	name,
	id: name,
	transform: { x, y, width: w, height: h, rotation: 0, flipH: false, flipV: false },
	origin: "slide" as const,
	placeholder: null,
	groups: [],
});

function shape(name: string, geometry: PptxGeometry, fill: PptxFill, over: Partial<PptxShapeItem> = {}): PptxShapeItem {
	return { kind: "shape", ...base(name, 100, 100, 200, 100), geometry, fill, line: null, text: null, connector: false, ...over };
}

const border = { color: "#000000", alpha: 1, width: 2, dash: null, headEnd: "none" as const, tailEnd: "none" as const };

const table: PptxTableItem = {
	kind: "table",
	// Google Slides writes a 236 pt square frame for every table, whatever its size.
	...base("Table 1", 36, 300, 236.22, 236.22),
	columns: [300, 200],
	rows: [{ height: 40, cells: [
		{ text: body("A"), fill: { type: "solid", color: "#eeeeee", alpha: 1 }, colSpan: 1, rowSpan: 1, merged: false, borders: { left: border, right: border, top: border, bottom: border } },
		{ text: body("B"), fill: { type: "none" }, colSpan: 1, rowSpan: 1, merged: false },
	] }],
	styled: false,
};

function slide(items: PptxItem[]): PptxSlide {
	return { number: 1, hidden: false, background: { type: "solid", color: "#ffffff", alpha: 1 }, items, notes: "", transition: null, advanceAfterMs: null, hasAnimations: false };
}

const deck: PptxScenes = {
	width: 960,
	height: 540,
	fonts: ["Open Sans"],
	notes: [],
	mediaPaths: ["ppt/media/image1.png"],
	readMedia: async () => new Uint8Array([1, 2, 3]),
	slides: [
		slide([
			// A darkening layer over a photo background: navy at 53 %.
			shape("Shade", preset("rect"), { type: "solid", color: "#142236", alpha: 0.53 }),
			shape("Frame", preset("frame", { adj1: 10000 }), { type: "solid", color: "#ffffff", alpha: 1 }),
			shape("Tab", preset("round1Rect", { adj: 50000 }), { type: "solid", color: "#ffffff", alpha: 1 }),
			shape("Pin", preset("teardrop"), { type: "solid", color: "#ff0000", alpha: 1 }),
			shape("Quarter", preset("pie", { adj1: 10800000, adj2: 16200000 }), { type: "solid", color: "#00aa00", alpha: 1 }),
			{
				kind: "picture",
				...base("Portrait", 500, 100, 200, 200),
				media: "ppt/media/image1.png",
				crop: { left: 0, top: 0, right: 0, bottom: 0 },
				alpha: 1,
				line: null,
				geometry: preset("ellipse"),
				browserCanShow: true,
			},
			shape("Title", preset("rect"), { type: "none" }, { placeholder: "title", text: body("Heading", "Red Hat Display Black") }),
			table,
		]),
	],
};

type Clip = Record<string, any>;

async function build() {
	const requests: PptxAssetRequest[] = [];
	const result = await pptxScenesToEdit(deck, {
		assetUrl: async (req) => {
			requests.push(req);
			return `local://${req.name}`;
		},
	});
	return { result, requests };
}

function clipsNamed(result: PptxImportResult, name: string): Clip[] {
	const ids = new Set(result.scenes.flatMap((s) => s.items.filter((i) => i.name === name).map((i) => i.clipId)));
	return (result.edit.timeline as { tracks: { clips: Clip[] }[] }).tracks.flatMap((t) => t.clips).filter((c) => ids.has(c.id));
}

const svgOf = (clip: Clip) => decodeURIComponent(String(clip.asset.src).replace(/^data:image\/svg\+xml[^,]*,/, ""));

test("a see-through shape keeps its see-through in the editor", async () => {
	const { result } = await build();
	const [shade] = clipsNamed(result, "Shade");
	assert.equal(shade!.asset.fill.opacity, 0.53);
	const project = await quiet(() => shotstackToOpenReel(result.edit as unknown as ShotstackEdit));
	const data = project._shotstack!.shapeClipData![shade!.id] as Record<string, unknown>;
	assert.equal(data.fillOpacity, 0.53, "the loader keeps the fill's opacity");
	const live = shapeClipFromSideband(shade!.id, data) as { style: { fill: { opacity: number } } };
	assert.equal(live.style.fill.opacity, 0.53, "and the editor's shape draws with it");
	const solid = shapeClipFromSideband("x", { fillColor: "#ffffff" }) as { style: { fill: { opacity: number } } };
	assert.equal(solid.style.fill.opacity, 1, "a shape without one stays solid");
});

test("frames have a hole; one-corner tabs, pins and pie slices are drawn as themselves", async () => {
	const { result } = await build();
	const frame = svgOf(clipsNamed(result, "Frame")[0]!);
	assert.match(frame, /fill-rule="evenodd"/);
	assert.equal((/<path d="([^"]+)"/.exec(frame)?.[1]?.match(/M/g) ?? []).length, 2, "outer box and the hole");
	const tab = /<path d="([^"]+)"/.exec(svgOf(clipsNamed(result, "Tab")[0]!))?.[1] ?? "";
	assert.equal((tab.match(/A/g) ?? []).length, 1, "one rounded corner");
	assert.match(svgOf(clipsNamed(result, "Pin")[0]!), /Q/, "the pin's point");
	assert.match(svgOf(clipsNamed(result, "Quarter")[0]!), /<path d="M[\d.]+ [\d.]+L[\d.]+ [\d.]+A/, "a slice from the centre");
	for (const name of ["Frame", "Tab", "Pin", "Quarter"]) {
		assert.ok(!result.notes.some((n) => n.item === name && n.code === "shape_approximated"), `${name} is not approximated`);
	}
});

test("a picture in an oval frame is stored cut to the oval", async () => {
	const { requests } = await build();
	const req = requests.find((r) => r.name === "Portrait");
	assert.ok(req?.shape, "the outline goes with the picture");
	assert.match(req.shape.d, /A/);
	assert.deepEqual([req.shape.width, req.shape.height], [200, 200]);
	assert.equal(pictureOutline(preset("rect"), 10, 10), null, "a plain rectangle needs no cut");
	const custom = pictureOutline({ type: "path", d: "M0 0 L10 0 L10 10 Z", width: 10, height: 10 }, 200, 100);
	assert.deepEqual([custom?.scaleX, custom?.scaleY], [20, 10], "a custom outline keeps its own units, scaled");
	// A path in EMUs (Google Slides writes them) scales by about 0.0001: kept to six figures, not rounded to 0.0002.
	const emu = pictureOutline({ type: "path", d: "M0 0 L12192000 0 L12192000 1348058 Z", width: 12192000, height: 1348058 }, 1920, 212.3);
	assert.ok(Math.abs(emu!.scaleX * 12192000 - 1920) < 0.1, `scale ${emu!.scaleX}`);
});

test("a table follows its own column widths and draws its borders", async () => {
	const { result } = await build();
	const fills = clipsNamed(result, "Table 1 r1c1").filter((c) => c.asset.type === "shape");
	// 300 pt at 2 px a point, not squeezed into the 236 pt frame.
	assert.equal(fills[0]!.width, 600);
	const [borders] = clipsNamed(result, "Table 1 borders");
	assert.ok(borders, "one clip for the borders");
	assert.equal((svgOf(borders).match(/<line /g) ?? []).length, 4);
	assert.match(svgOf(borders), /viewBox="0 0 1004 84"/, "the whole table, 500 × 40 pt, and half a 2 pt line (2 px) on each side");
});

test("a weight in the font's name becomes the weight", async () => {
	assert.deepEqual(fontFace("Red Hat Display Black"), { family: "Red Hat Display", weight: 900, italic: false });
	assert.deepEqual(fontFace("Montserrat Extra Bold Italic"), { family: "Montserrat", weight: 800, italic: true });
	assert.deepEqual(fontFace("Raleway"), { family: "Raleway", weight: null, italic: false });
	assert.deepEqual(fontFace("Arial Black"), { family: "Archivo Black", weight: null, italic: false }, "a stand-in wins");
	assert.deepEqual(fontFace("Black"), { family: "Black", weight: null, italic: false }, "a one-word name is left alone");
	const { result } = await build();
	const [title] = clipsNamed(result, "Title");
	assert.equal(title!.asset.font.family, "Red Hat Display");
	assert.equal(title!.asset.font.weight, 900);
	assert.ok(result.fontsReplaced.some((r) => r.from === "Red Hat Display Black" && r.to === "Red Hat Display 900"));
});

test("the parser: slide number fields, outline-only paths, colours turned by hueOff", async () => {
	const JSZip = (await import("jszip")).default;
	const { parsePptxScenes } = await import("../lib/doc-parse/pptx-scene");
	const { pptxTestDeck, sp, xfrm, body: txBody } = await import("./fixtures/pptx-deck");
	const zip = await JSZip.loadAsync(await pptxTestDeck());
	const path = "ppt/slides/slide1.xml";
	const extra = [
		sp(901, "Number", {
			spPr: xfrm(0, 0, 914400, 457200),
			txBody: txBody('<a:p><a:fld id="{00000000-1234-1234-1234-123412341234}" type="slidenum"><a:rPr lang="en-US"/><a:t>‹#›</a:t></a:fld></a:p>'),
		}),
		sp(902, "Icon", {
			spPr: `${xfrm(0, 0, 914400, 914400)}<a:custGeom><a:pathLst><a:path w="10" h="10"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="10" y="0"/></a:lnTo><a:lnTo><a:pt x="10" y="10"/></a:lnTo><a:close/></a:path><a:path w="10" h="10" fill="none"><a:moveTo><a:pt x="0" y="5"/></a:moveTo><a:lnTo><a:pt x="10" y="5"/></a:lnTo></a:path></a:pathLst></a:custGeom><a:solidFill><a:srgbClr val="00FFFF"/></a:solidFill><a:ln w="12700"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:ln>`,
		}),
		sp(903, "Turned", {
			spPr: `${xfrm(0, 0, 914400, 914400)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FF0000"><a:hueOff val="7200000"/></a:srgbClr></a:solidFill>`,
		}),
	].join("");
	const xml = (await zip.file(path)!.async("string")).replace("</p:spTree>", `${extra}</p:spTree>`);
	zip.file(path, xml);
	const deck = await parsePptxScenes(await zip.generateAsync({ type: "uint8array" }));
	const items = deck.slides.flatMap((s) => s.items.map((i) => ({ slide: s.number, item: i })));
	const number = items.find((x) => x.item.name === "Number")!;
	assert.equal((number.item as PptxShapeItem).text?.paragraphs[0]?.runs[0]?.text, String(number.slide), "the slide's own number, not ‹#›");
	const icon = items.find((x) => x.item.name === "Icon")!.item as PptxShapeItem;
	assert.equal(icon.geometry.type, "path");
	if (icon.geometry.type === "path") {
		assert.equal(icon.geometry.d, "M0 0 L10 0 L10 10 Z");
		assert.equal(icon.geometry.lineOnly, "M0 5 L10 5", "fill=\"none\" paths are kept apart");
	}
	const turned = items.find((x) => x.item.name === "Turned")!.item as PptxShapeItem;
	assert.deepEqual(turned.fill, { type: "solid", color: "#00ff00", alpha: 1 }, "red turned 120° is green");

	// Drawn: the outline-only path is not filled.
	const result = await pptxScenesToEdit(deck, { assetUrl: async () => null });
	const iconClip = clipsNamed(result, "Icon")[0]!;
	assert.match(svgOf(iconClip), /<path d="M0 5 L10 5"[^>]* fill="none"/);
});

test("a table style the deck defines colours and lines the cells that set none of their own", async () => {
	const JSZip = (await import("jszip")).default;
	const { parsePptxScenes } = await import("../lib/doc-parse/pptx-scene");
	const { pptxTestDeck } = await import("./fixtures/pptx-deck");
	const zip = await JSZip.loadAsync(await pptxTestDeck());
	const ln = (c: string) => `<a:ln w="25400"><a:solidFill><a:srgbClr val="${c}"/></a:solidFill></a:ln>`;
	zip.file(
		"ppt/tableStyles.xml",
		`<?xml version="1.0"?><a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A}"><a:tblStyle styleId="{5C22544A}" styleName="Test">` +
			`<a:wholeTbl><a:tcTxStyle><a:srgbClr val="112233"/></a:tcTxStyle><a:tcStyle><a:tcBdr><a:left>${ln("FF0000")}</a:left><a:right>${ln("FF0000")}</a:right><a:top>${ln("FF0000")}</a:top><a:bottom>${ln("FF0000")}</a:bottom><a:insideH>${ln("00FF00")}</a:insideH><a:insideV>${ln("0000FF")}</a:insideV></a:tcBdr><a:fill><a:solidFill><a:srgbClr val="EEEEEE"/></a:solidFill></a:fill></a:tcStyle></a:wholeTbl>` +
			`<a:firstRow><a:tcTxStyle><a:srgbClr val="FFFFFF"/></a:tcTxStyle><a:tcStyle><a:fill><a:solidFill><a:srgbClr val="333333"/></a:solidFill></a:fill></a:tcStyle></a:firstRow>` +
			"</a:tblStyle></a:tblStyleLst>",
	);
	// The fixture's table: row 1 one spanning header cell with its own grey fill; row 2 cells A and B.
	const slide = "ppt/slides/slide1.xml";
	zip.file(slide, (await zip.file(slide)!.async("string")).replace("<a:tblPr>", '<a:tblPr firstRow="1">'));
	const deck = await parsePptxScenes(await zip.generateAsync({ type: "uint8array" }));
	const tableItem = deck.slides.flatMap((s) => s.items).find((i) => i.name === "Table 10") as PptxTableItem;
	assert.ok(tableItem, "the table");
	const [header] = tableItem.rows[0]!.cells;
	const [a, b] = tableItem.rows[1]!.cells;
	assert.deepEqual(header!.fill, { type: "solid", color: "#dddddd", alpha: 1 }, "a cell's own fill wins over the style");
	assert.equal(header!.text?.paragraphs[0]?.runs[0]?.color, "#ffffff", "the first row's text colour");
	assert.deepEqual(a!.fill, { type: "solid", color: "#eeeeee", alpha: 1 }, "the whole-table fill");
	assert.equal(a!.text?.paragraphs[0]?.runs[0]?.color, "#112233");
	assert.equal(a!.borders?.left?.color, "#ff0000", "the table's outer edge");
	assert.equal(a!.borders?.right?.color, "#0000ff", "between columns");
	assert.equal(a!.borders?.top?.color, "#00ff00", "between rows");
	assert.equal(b!.borders?.right?.color, "#ff0000");
	assert.ok(!deck.notes.some((n) => n.code === "table_style"), "a style the deck defines is not reported");
});

test("a square path gradient has square rings: four triangles meeting at the focus", async () => {
	const stops = [{ position: 0, color: "#ffffff", alpha: 1 }, { position: 1, color: "#000000", alpha: 1 }];
	const fill = (path: "rect" | "circle", focus = { x: 0.5, y: 0.5 }): PptxFill => ({ type: "gradient", angle: 0, stops, radial: { path, focus } });
	const result = await pptxScenesToEdit(
		{ ...deck, slides: [slide([shape("Square", preset("ellipse"), fill("rect")), shape("Corner", preset("ellipse"), fill("rect", { x: 0, y: 0 })), shape("Round", preset("ellipse"), fill("circle"))])] },
		{ assetUrl: async () => null },
	);
	const square = svgOf(clipsNamed(result, "Square")[0]!);
	assert.match(square, /<pattern id="(g\d+)"[^>]*>/);
	assert.equal(square.match(/<polygon /g)?.length, 4);
	assert.equal(square.match(/<linearGradient /g)?.length, 4);
	assert.match(square, /fill="url\(#g\d+\)"/, "the shape is filled with the pattern");
	// The 200 × 100 pt box at 2 px a point: rings run from the centre to each edge.
	assert.match(square, /x1="200" y1="100" x2="200" y2="0"/, "up to the top edge");
	assert.match(square, /x1="200" y1="100" x2="400" y2="100"/, "out to the right edge");
	// A focus in the corner has only the two sides it does not touch.
	assert.equal(svgOf(clipsNamed(result, "Corner")[0]!).match(/<polygon /g)?.length, 2);
	assert.match(svgOf(clipsNamed(result, "Round")[0]!), /<radialGradient /, "a circle path stays a circle");
});

test("a one-word title wider than its estimate stays one line, so a bottom-anchored box does not lift it", async () => {
	assert.equal(wrappedLines("Hello!", 96, 273), 1, "one word never wraps");
	assert.equal(wrappedLines("I am here because I love to give presentations.", 14, 150), 3, "words wrap between words");
	assert.equal(wrappedLines("", 24, 100), 1);
	// Rutland slide 3: "Hello!" at 96 pt, bottom-anchored in a 273 × 94 pt box, no insets.
	const hello = body("Hello!");
	hello.paragraphs[0]!.runs[0]!.size = 96;
	hello.paragraphs[0]!.emptySize = 96;
	const title = shape("Hello", preset("rect"), { type: "none" }, { ...base("Hello", 72, 87, 273, 94), placeholder: "title", text: { ...hello, anchor: "bottom", insets: { left: 0, top: 0, right: 0, bottom: 0 } } });
	const result = await quiet(() => pptxScenesToEdit({ ...deck, slides: [slide([title])] }, { assetUrl: async () => null }));
	const clip = clipsNamed(result, "Hello")[0]!;
	const top = Number((clip.asset as { top: number }).top);
	// 2 px a point: the line sits on the box's bottom (181 pt), its middle half a 115 pt line above.
	assert.ok(Math.abs(top - (181 - 96 * 1.2 / 2) * 2) < 2, `first line's middle at ${top}px`);
});

test("measured text breaks where the editor will draw it: a title that fits stays one line in a centred box", async () => {
	// Rutland slide 2: "Instructions for use" at 26 pt in a 250 pt box, centred. The average glyph says 260 pt (two lines); the font draws it in 245.
	const words = body("Instructions for use");
	words.paragraphs[0]!.runs[0]!.size = 26;
	words.paragraphs[0]!.emptySize = 26;
	const title = shape("Instructions", preset("rect"), { type: "none" }, { ...base("Instructions", 36, 0, 250, 111.7), placeholder: "title", text: { ...words, anchor: "middle", insets: { left: 0, top: 0, right: 0, bottom: 0 } } });
	const topOf = async (measureText?: (text: string, font: { family: string }, size: number) => number | null) => {
		const result = await quiet(() => pptxScenesToEdit({ ...deck, slides: [slide([title])] }, { assetUrl: async () => null, measureText }));
		return Number((clipsNamed(result, "Instructions")[0]!.asset as { top: number }).top);
	};
	const measured: string[] = [];
	const one = await topOf((text, font, size) => {
		measured.push(font.family);
		return [...text].length * size * 0.47;
	});
	assert.ok(measured.length > 0, "the measurer was asked");
	assert.ok(Math.abs(one - (111.7 / 2) * 2) < 2, `one line, centred: its middle at ${one}px`);
	const estimated = await topOf();
	assert.ok(Math.abs(estimated - (111.7 / 2 - 26 * 1.2 / 2) * 2) < 2, `estimated as two lines: ${estimated}px`);
	assert.ok(Math.abs((await topOf(() => null)) - estimated) < 0.5, "a font the page cannot measure falls back to the estimate");
});

test("a bold run is measured in its own weight: a line that only fits in the regular weight wraps", async () => {
	// Rutland slide 2: "…preview that says "Use as Google Slides Theme"." wraps to three lines because of its bold words.
	const mixed = body("aaaa ");
	const run = mixed.paragraphs[0]!.runs[0]!;
	run.size = 10;
	mixed.paragraphs[0]!.emptySize = 10;
	mixed.paragraphs[0]!.runs.push({ ...run, text: "bbbb", bold: true }, { ...run, text: " cccc" });
	const box = shape("Mixed", preset("rect"), { type: "none" }, { ...base("Mixed", 0, 0, 100, 50), text: { ...mixed, anchor: "bottom", insets: { left: 0, top: 0, right: 0, bottom: 0 } } });
	// Regular 4 pt a character, bold 20: the line is 20 + 80 + 20 = 120 pt, over the 100 pt box.
	const result = await quiet(() =>
		pptxScenesToEdit({ ...deck, slides: [slide([box])] }, { assetUrl: async () => null, measureText: (text, font, size) => [...text].length * size * (font.weight >= 700 ? 2 : 0.4) }),
	);
	const top = Number((clipsNamed(result, "Mixed")[0]!.asset as { top: number }).top);
	assert.ok(Math.abs(top - (50 - 24 + 6) * 2) < 2, `two lines on the box's bottom: first middle at ${top}px`);
});

test("a rotated text box turns about its centre: the anchor the editor turns about is moved there first", async () => {
	const f = { scale: 2, offsetX: 0, offsetY: 0 };
	assert.deepEqual(turnedAnchor(200, 240, { x: 100, y: 100, width: 200, height: 40, rotation: 0 }, f), { left: 200, top: 240 }, "an upright box keeps its anchor");
	const quarter = turnedAnchor(200, 240, { x: 100, y: 100, width: 200, height: 40, rotation: 90 }, f);
	assert.ok(Math.abs(quarter.left - 400) < 1e-9 && Math.abs(quarter.top - 40) < 1e-9, `a quarter turn clockwise puts the left end on top: ${JSON.stringify(quarter)}`);
	// Rutland slide 17: a label at -45° along a bar, its line centred in the box.
	const label = body("Step one");
	const box = shape("Label", preset("rect"), { type: "none" }, { ...base("Label", 100, 100, 200, 40), text: { ...label, anchor: "middle", insets: { left: 0, top: 0, right: 0, bottom: 0 } } });
	box.transform.rotation = -45;
	label.paragraphs[0]!.align = "center";
	const result = await quiet(() => pptxScenesToEdit({ ...deck, slides: [slide([box])] }, { assetUrl: async () => null }));
	const asset = clipsNamed(result, "Label")[0]!.asset as { left: number; top: number };
	// Centred text in a centred line: its anchor is the box's centre, which a turn leaves where it is.
	assert.ok(Math.abs(asset.left - 400) <= 1 && Math.abs(asset.top - 240) <= 1, `anchor at the centre: ${asset.left},${asset.top}`);
});

test("a round path gradient goes through its colours by the square of the distance, as PowerPoint draws it", async () => {
	const { squaredStops } = await import("../lib/template/pptx-to-template");
	// Rutland slide 39: #FFD966 at the centre to #FF9900 at the corners.
	const out = squaredStops([
		{ position: 0, color: "#ffd966", alpha: 1 },
		{ position: 1, color: "#ff9900", alpha: 1 },
	]);
	assert.equal(out.length, 17);
	assert.deepEqual(out[0], { position: 0, color: "#ffd966", alpha: 1 });
	assert.deepEqual(out[16], { position: 1, color: "#ff9900", alpha: 1 });
	assert.deepEqual(out[8], { position: 0.5, color: "#ffc94d", alpha: 1 }, "half way out, a quarter of the way to orange (PowerPoint's green there is 202 of 217→153)");
	assert.deepEqual(squaredStops([{ position: 0, color: "red", alpha: 1 }, { position: 0.25, color: "blue", alpha: 1 }]).map((s) => s.position), [0, 0.5], "named colours: only the offsets move");
});

test("an icon group's plain shapes come in as one SVG clip, each part where it was", async () => {
	const inGroup = (item: PptxShapeItem): PptxShapeItem => ({ ...item, groups: ["Icon"] });
	const ring = inGroup(shape("Ring", preset("donut"), { type: "solid", color: "#112233", alpha: 1 }, { transform: { x: 100, y: 100, width: 40, height: 40, rotation: 0, flipH: false, flipV: false } }));
	const dot = inGroup(shape("Dot", preset("ellipse"), { type: "solid", color: "#ff0000", alpha: 1 }, { transform: { x: 150, y: 110, width: 20, height: 20, rotation: 0, flipH: false, flipV: false } }));
	const bar = inGroup(shape("Bar", preset("rect"), { type: "solid", color: "#00ff00", alpha: 1 }, { transform: { x: 100, y: 150, width: 60, height: 10, rotation: 90, flipH: false, flipV: false } }));
	const label = shape("Label", preset("rect"), { type: "none" }, { text: body("Step one") });
	const result = await quiet(() => pptxScenesToEdit({ ...deck, slides: [slide([ring, dot, bar, label])] }, { assetUrl: async () => null }));
	const items = result.scenes[0]!.items;
	assert.deepEqual(items.filter((i) => i.name !== "Label" && !/background/.test(i.name)).map((i) => [i.name, i.kind]), [["Icon", "svg"]], "the three parts are one clip named for the group");
	const [icon] = clipsNamed(result, "Icon");
	const svg = svgOf(icon!);
	assert.equal((svg.match(/<svg\b/g) ?? []).length, 4, "each part keeps its own drawing inside the one SVG");
	assert.ok(svg.includes("#112233") && svg.includes("#ff0000") && svg.includes("#00ff00"), "every part's colour is kept");
	assert.match(svg, /rotate\(90 /, "the turned part is turned about its own centre");
	// Frame 1920×1080 over 960×540: scale 2. Ring 200–280, dot to x 340; the bar turned 90° about (260, 310) spans y 250–370.
	const bounds = { x: (0.5 + icon!.offset.x) * 1920 - icon!.width / 2, y: (0.5 - icon!.offset.y) * 1080 - icon!.height / 2 };
	assert.ok(Math.abs(bounds.x - 200) <= 1 && Math.abs(bounds.y - 200) <= 1, `the clip covers the group: ${JSON.stringify(bounds)} ${icon!.width}×${icon!.height}`);
	assert.ok(Math.abs(icon!.width - 140) <= 1 && Math.abs(icon!.height - 170) <= 1, `size ${icon!.width}×${icon!.height}`);
	assert.equal(clipsNamed(result, "Label").length, 1, "text outside the group stays its own clip");
});

test("WordArt plain text fills its box: a letter on a circle is as tall as its box, not the 18 pt default", async () => {
	const letter = body("S");
	const item = shape("Letter", preset("rect"), { type: "none" }, { transform: { x: 300, y: 175, width: 27, height: 35, rotation: 0, flipH: false, flipV: false }, text: { ...letter, warp: "textPlain" } });
	const narrow = (text: string, font: { weight: number }, sizePt: number) => text.length * sizePt * (font.weight >= 700 ? 0.6 : 0.55);
	const result = await quiet(() => pptxScenesToEdit({ ...deck, slides: [slide([item])] }, { assetUrl: async () => null, measureText: narrow }));
	const [clip] = clipsNamed(result, "Letter");
	const size = clip!.asset.font.size / 2;
	assert.ok(size > 44 && size <= 48.7, `capitals fill the 35 pt box (about 48.6 pt): ${size}`);
	const plain = await quiet(() => pptxScenesToEdit({ ...deck, slides: [slide([{ ...item, text: letter }])] }, { assetUrl: async () => null }));
	assert.equal(clipsNamed(plain, "Letter")[0]!.asset.font.size / 2, 24, "without the warp it keeps its own size");
	// Too wide to fill the height: the width decides.
	const word = shape("Word", preset("rect"), { type: "none" }, { transform: { x: 300, y: 175, width: 60, height: 35, rotation: 0, flipH: false, flipV: false }, text: { ...body("SWOT"), warp: "textPlain" } });
	const wide = await quiet(() => pptxScenesToEdit({ ...deck, slides: [slide([word])] }, { assetUrl: async () => null, measureText: narrow }));
	const wsize = clipsNamed(wide, "Word")[0]!.asset.font.size / 2;
	assert.ok(wsize <= 60 / (4 * 0.55) + 0.1, `the word fits the box's width: ${wsize}`);
});
