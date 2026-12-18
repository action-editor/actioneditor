/**
 * Words of a title in a colour, weight or slope of their own
 * (packages/actioneditor-core/src/text/styled-runs.ts): the runs follow the
 * text as it changes, a PowerPoint title brings them, and they survive a load
 * and a save.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { breakParagraph, breaksInside } from "../packages/actioneditor-core/src/text/line-breaks";
import { clearRange, lineOffsets, looksOver, restyleRange, runsForText, runsFromSpecs, segmentsOf, styledLines, type StyledRuns } from "../packages/actioneditor-core/src/text/styled-runs";
import { fontUsage, projectFontFamilies } from "../lib/fonts/web-fonts";
import { bulletGlyph, fontFileWeight, type PptxParagraph, type PptxRun, type PptxScenes, type PptxShapeItem, type PptxTextBody } from "../lib/doc-parse/pptx-scene";
import { engineClipsFromSideband } from "../lib/editor/engine-clips-from-sideband";
import { buildExtensionsFromEngines } from "../lib/editor/ext-sync";
import { type ShotstackEdit, shotstackToOpenReel } from "../lib/template/converter";
import { pptxScenesToEdit } from "../lib/template/pptx-to-template";

const big: StyledRuns = { text: "Big concept", runs: [{ start: 0, end: 3, color: "#ff6633" }] };

test("runs follow the text they were made for", () => {
	assert.deepEqual(runsForText(big, "Big concept"), [{ start: 0, end: 3, color: "#ff6633" }]);
	assert.deepEqual(runsForText(big, "Bigger concept"), [{ start: 0, end: 6, color: "#ff6633" }], "typed at the end of a run joins it");
	assert.deepEqual(runsForText(big, "A Big concept"), [{ start: 2, end: 5, color: "#ff6633" }], "text before moves it");
	assert.deepEqual(runsForText(big, "Bi"), [{ start: 0, end: 2, color: "#ff6633" }], "a typewriter's prefix");
	assert.deepEqual(runsForText(big, "Small concept"), [{ start: 0, end: 5, color: "#ff6633" }], "a replaced word keeps its run");
	assert.deepEqual(runsForText(big, "Big idea"), [{ start: 0, end: 3, color: "#ff6633" }], "a change after it leaves it");
	assert.deepEqual(runsForText(undefined, "x"), []);
});

test("a line is cut into pieces at run edges", () => {
	const runs = runsForText(big, "Big concept");
	assert.deepEqual(segmentsOf(runs, 0, 11).map((s) => [s.start, s.end, s.run?.color ?? null]), [
		[0, 3, "#ff6633"],
		[3, 11, null],
	]);
	assert.deepEqual(segmentsOf(runs, 4, 11).map((s) => [s.start, s.end]), [[4, 11]]);
});

test("lines wrap at spaces, measured piece by piece, and keep their offsets", () => {
	// A stand-in canvas: every character is 10 px wide, bold ones 12.
	let font = "";
	const ctx = {
		set font(v: string) {
			font = v;
		},
		get font() {
			return font;
		},
		measureText: (t: string) => ({ width: t.length * (font.includes(" 700 ") ? 12 : 10) }),
	} as unknown as CanvasRenderingContext2D;
	const base = { fontFamily: "Inter", fontSize: 20, fontWeight: 400, fontStyle: "normal", color: "#fff" };
	const text = "Big concept here\nnext";
	const runs = [{ start: 0, end: 3, fontWeight: 700 }];
	const lines = styledLines(ctx, text, runs, base, 120);
	assert.deepEqual(lines.map((l) => text.slice(l.start, l.end)), ["Big concept", "here", "next"]);
	assert.deepEqual(lines.map((l) => l.para), [0, 0, 1], "each line knows its paragraph");
	// "Big concept" is 36 + 80 = 116 px with the bold word: under 120, so it holds.
	assert.deepEqual(styledLines(ctx, text, runs, base, 115).map((l) => text.slice(l.start, l.end)), ["Big", "concept", "here", "next"]);
});

function run(text: string, color: string, over: Partial<PptxRun> = {}): PptxRun {
	return { text, font: "Red Hat Display Black", size: 48, bold: false, italic: false, underline: false, strike: false, allCaps: false, color, alpha: 1, ...over };
}

const body: PptxTextBody = {
	paragraphs: [
		{
			runs: [run("Big", "#ff6633"), run(" concept", "#ffffff"), run(" now", "#ffffff", { italic: true })],
			level: 0,
			align: "left",
			bullet: null,
			lineSpacing: null,
			lineSpacingPoints: null,
			spaceBefore: 0,
			spaceAfter: 0,
			indent: 0,
			emptySize: 48,
		},
	],
	anchor: "top",
	insets: { left: 7, top: 4, right: 7, bottom: 4 },
	wrap: true,
	vertical: null,
};

const title: PptxShapeItem = {
	kind: "shape",
	name: "Title",
	id: "Title",
	transform: { x: 100, y: 100, width: 500, height: 120, rotation: 0, flipH: false, flipV: false },
	origin: "slide",
	placeholder: "title",
	groups: [],
	geometry: { type: "preset", name: "rect", adjust: {} },
	fill: { type: "none" },
	line: null,
	text: body,
	connector: false,
};

const deck: PptxScenes = {
	width: 960,
	height: 540,
	fonts: [],
	notes: [],
	mediaPaths: [],
	readMedia: async () => null,
	slides: [{ number: 1, hidden: false, background: { type: "solid", color: "#000000", alpha: 1 }, items: [title], notes: "", transition: null, advanceAfterMs: null, hasAnimations: false }],
};

const realLog = console.log;
async function quiet<T>(fn: () => T | Promise<T>): Promise<T> {
	console.log = () => {};
	try {
		return await fn();
	} finally {
		console.log = realLog;
	}
}

test("a PowerPoint title brings its coloured word, and it survives a load and a save", async () => {
	const result = await pptxScenesToEdit(deck, { assetUrl: async () => null });
	assert.ok(!result.notes.some((n) => (n.code as string) === "text_styles_merged"), "colour and slope are kept, so nothing is said to be lost");
	const clipId = result.scenes[0]!.items.find((i) => i.name === "Title")!.clipId;

	const project = await quiet(() => shotstackToOpenReel(result.edit as unknown as ShotstackEdit));
	const { textClips } = await quiet(() => engineClipsFromSideband(project as never, { measureCtx: null }));
	const clip = textClips.find((c) => c.id === clipId)!;
	assert.equal(clip.text, "Big concept now");
	assert.equal(clip.style.color, "#ffffff");
	assert.deepEqual(clip.styledRuns, {
		text: "Big concept now",
		runs: [
			{ start: 0, end: 3, color: "#ff6633" },
			{ start: 11, end: 15, fontStyle: "italic" },
		],
	});

	// A person edits the title, then saves: the runs are saved against the new text.
	const edited = { ...clip, text: "Big concept today" };
	const ext = buildExtensionsFromEngines({ titleEngine: { getAllTextClips: () => [edited] } } as never);
	assert.deepEqual(ext.clips?.[clipId]?.styledRuns, {
		text: "Big concept today",
		runs: [
			{ start: 0, end: 3, color: "#ff6633" },
			{ start: 11, end: 17, fontStyle: "italic" },
		],
	});

	// A different size comes in as the run's own size (px), a different family as the run's own family.
	const withRuns = (runs: PptxRun[]) => ({ ...deck, slides: [{ ...deck.slides[0]!, items: [{ ...title, text: { ...body, paragraphs: [{ ...body.paragraphs[0]!, runs }] } }] }] });
	const sized = await pptxScenesToEdit(withRuns([run("Big", "#ff6633", { size: 60, underline: true }), run(" concept", "#ffffff")]), { assetUrl: async () => null });
	assert.ok(!sized.notes.some((n) => (n.code as string) === "text_styles_merged"));
	const sizedProject = await quiet(() => shotstackToOpenReel(sized.edit as unknown as ShotstackEdit));
	const sizedClip = (await quiet(() => engineClipsFromSideband(sizedProject as never, { measureCtx: null }))).textClips[0]!;
	assert.deepEqual(sizedClip.styledRuns?.runs, [{ start: 0, end: 3, color: "#ff6633", fontSize: 120, underline: true }], "60 pt at 2 px a point, underlined");
	const serif = await pptxScenesToEdit(withRuns([run("Big", "#ff6633", { font: "Georgia" }), run(" concept", "#ffffff")]), { assetUrl: async () => null });
	assert.deepEqual(serif.notes, []);
	const serifProject = await quiet(() => shotstackToOpenReel(serif.edit as unknown as ShotstackEdit));
	const serifClip = (await quiet(() => engineClipsFromSideband(serifProject as never, { measureCtx: null }))).textClips[0]!;
	assert.deepEqual(serifClip.styledRuns?.runs, [{ start: 0, end: 3, fontFamily: "Georgia", color: "#ff6633", fontWeight: 400 }], "Georgia, and lighter than the bold title");
});

test("lines break at spaces, and between emoji, but a long Latin word stays whole", () => {
	const fits = (text: string, max: number) => (a: number, b: number) => [...text.slice(a, b)].length <= max;
	const cut = (text: string, max: number) => breakParagraph(text, fits(text, max)).map((l) => text.slice(l.start, l.end));
	assert.deepEqual(cut("one two three", 7), ["one two", "three"]);
	assert.deepEqual(cut("unbreakable word", 4), ["unbreakable", "word"]);
	assert.deepEqual(cut("✋👆👉👍🙂😀", 4), ["✋👆👉👍", "🙂😀"]);
	assert.deepEqual(cut("Hi 你好世界", 4), ["Hi 你", "好世界"]);
	assert.deepEqual(breaksInside("👨‍👩‍👧x"), [8], "a family emoji is one grapheme");
});

test("a word wider than the box is cut only when the style says so, and empty paragraphs keep their line", () => {
	const fits = (text: string, max: number) => (a: number, b: number) => [...text.slice(a, b)].length <= max;
	const cut = (text: string, max: number, breakWords?: boolean) => breakParagraph(text, fits(text, max), { breakWords }).map((l) => text.slice(l.start, l.end));
	assert.deepEqual(cut("Competitor", 6), ["Competitor"]);
	assert.deepEqual(cut("Competitor", 6, true), ["Compet", "itor"]);
	assert.deepEqual(cut("a Competitor", 6, true), ["a", "Compet", "itor"], "a word too long for any line starts a line of its own, then is cut");
	assert.deepEqual(cut("ok fine", 6, true), ["ok", "fine"], "words that fit break at spaces as before");
	assert.deepEqual(breakParagraph("", () => true), [{ start: 0, end: 0 }]);
});

test("paragraphs are a set space apart, lines of one paragraph are not", () => {
	const { y, height } = lineOffsets([{ para: 0 }, { para: 0 }, { para: 1 }, { para: 2 }], 20, 8);
	assert.deepEqual(y, [0, 20, 48, 76]);
	assert.equal(height, 96);
	assert.deepEqual(lineOffsets([{ para: 0 }, { para: 1 }], 20).y, [0, 20], "no spacing, as before");
});

test("an embedded font's weight is read from its header", () => {
	// An Embedded OpenType header: weight at 28, magic 0x504C at 34 (little-endian).
	const eot = new Uint8Array(40);
	const v = new DataView(eot.buffer);
	v.setUint32(28, 900, true);
	v.setUint16(34, 0x504c, true);
	assert.equal(fontFileWeight(eot), 900);
	// A TrueType file with an OS/2 table: usWeightClass 4 bytes into it.
	const ttf = new Uint8Array(64);
	const t = new DataView(ttf.buffer);
	t.setUint32(0, 0x00010000);
	t.setUint16(4, 1);
	ttf.set([..."OS/2"].map((c) => c.charCodeAt(0)), 12);
	t.setUint32(20, 32);
	t.setUint16(36, 600);
	assert.equal(fontFileWeight(ttf), 600);
	assert.equal(fontFileWeight(new Uint8Array(8)), null);
});

function para(runs: PptxRun[], over: Partial<PptxParagraph> = {}): PptxParagraph {
	return { runs, level: 0, align: "left", bullet: null, lineSpacing: null, lineSpacingPoints: null, spaceBefore: 6, spaceAfter: 0, indent: 0, emptySize: 18, ...over };
}

test("PowerPoint paragraph spacing, highlights, long words and embedded bold faces come in", async () => {
	const plain = (text: string, over: Partial<PptxRun> = {}) => run(text, "#ffffff", { font: "Red Hat Display", size: 18, ...over });
	const box = (paragraphs: PptxParagraph[], width = 500): PptxShapeItem => ({ ...title, name: "Body", id: "Body", placeholder: null, transform: { ...title.transform, width, height: 300 }, text: { ...body, paragraphs } });
	const sceneDeck = (item: PptxShapeItem, boldWeights?: Record<string, number>): PptxScenes => ({ ...deck, ...(boldWeights ? { boldWeights } : {}), slides: [{ ...deck.slides[0]!, items: [item] }] });
	const extOf = async (d: PptxScenes) => {
		const result = await pptxScenesToEdit(d, { assetUrl: async () => null });
		const project = await quiet(() => shotstackToOpenReel(result.edit as unknown as ShotstackEdit));
		const { textClips } = await quiet(() => engineClipsFromSideband(project as never, { measureCtx: null }));
		return textClips;
	};

	// Three spaced bullets with no line breaks: one clip, the gap between them.
	const spaced = await extOf(sceneDeck(box([para([plain("One")]), para([plain("Two")]), para([plain("Three", { highlight: "#ffff00" })])])));
	assert.equal(spaced.length, 1);
	assert.equal(spaced[0]!.text, "One\nTwo\nThree");
	assert.equal(spaced[0]!.style.paragraphSpacing, 12, "6 pt before each paragraph, at 2 px a point");
	assert.deepEqual(spaced[0]!.styledRuns?.runs, [{ start: 8, end: 13, highlight: "#ffff00" }]);
	const saved = buildExtensionsFromEngines({ titleEngine: { getAllTextClips: () => spaced } } as never).clips?.[spaced[0]!.id];
	assert.equal(saved?.paragraphSpacing, 12, "a save keeps the spacing");
	assert.equal(saved?.styledRuns?.runs[0]?.highlight, "#ffff00", "and the highlight");

	// A heading and its text split by a line break, with space between paragraphs:
	// the editor would put that space at the line break too, so each paragraph is its own clip.
	const broken = await extOf(sceneDeck(box([para([plain("Save time", { bold: true }), plain("\n"), plain("Streamline")]), para([plain("Cut costs", { bold: true }), plain("\n"), plain("Optimize")])])));
	assert.deepEqual(broken.map((c) => c.text), ["Save time\nStreamline", "Cut costs\nOptimize"]);
	assert.ok(broken.every((c) => !c.style.paragraphSpacing));
	// The deck embeds a 900 face as Red Hat Display's bold: bold words use it.
	const heavy = await extOf({ ...sceneDeck(box([para([plain("Save time", { bold: true }), plain(" now")])])), boldWeights: { "red hat display": 900 } });
	assert.equal(Number(heavy[0]!.style.fontWeight), 900, "the clip's own weight is the bold heading's");
	assert.deepEqual(heavy[0]!.styledRuns?.runs, [{ start: 9, end: 13, fontWeight: 400 }]);

	// A long word in a narrow box is cut, as PowerPoint does; a short one is left alone.
	const narrow = await extOf(sceneDeck(box([para([plain("Competitor")], { spaceBefore: 0 })], 60)));
	assert.equal(narrow[0]!.style.breakWords, true);
	const wide = await extOf(sceneDeck(box([para([plain("Competitor")], { spaceBefore: 0 })], 400)));
	assert.ok(!wide[0]!.style.breakWords);
});

test("a bigger run makes its line taller, and a hanging indent narrows a paragraph's later lines", () => {
	assert.deepEqual(lineOffsets([{ para: 0 }, { para: 0, scale: 2 }, { para: 1 }], 20), { y: [0, 30, 60], height: 80 });
	const fits = (text: string) => (a: number, b: number, first: boolean) => b - a <= (first ? 10 : 7);
	const text = "aaaa bbbb cccc dddd";
	assert.deepEqual(breakParagraph(text, fits(text)).map((l) => text.slice(l.start, l.end)), ["aaaa bbbb", "cccc", "dddd"]);

	let font = "";
	const ctx = {
		set font(v: string) { font = v; },
		get font() { return font; },
		measureText: (t: string) => ({ width: t.length * 10 }),
	} as unknown as CanvasRenderingContext2D;
	const base = { fontFamily: "Inter", fontSize: 20, fontWeight: 400, fontStyle: "normal", color: "#fff" };
	const text2 = "• one two three";
	const lines = styledLines(ctx, text2, [{ start: 2, end: 5, fontSize: 40 }], base, 100, { hangBullets: true });
	assert.deepEqual(lines.map((l) => [text2.slice(l.start, l.end), l.scale ?? 1, l.indent ?? 0]), [["• one two", 2, 0], ["three", 1, 20]], "the first line holds the bigger run; the next starts under the text, after \"• \" (20 px)");

	// A tab stop right of the bullet: the first line's text starts there too, and the line is measured so.
	const tabbed = styledLines(ctx, text2, [], base, 100, { hangBullets: true, bulletTab: 40 });
	assert.deepEqual(
		tabbed.map((l) => [text2.slice(l.start, l.end), l.indent ?? 0, l.tab ?? null]),
		[["• one", 0, { at: 2, x: 40 }], ["two", 40, null], ["three", 40, null]],
		"40 + \"one two\" (70) is wider than 100, so \"two\" goes down; later lines are 60 wide",
	);
});

test("a tool call's runs: by words or offsets, later ones win, mistakes are named", () => {
	const text = "Save time, save money";
	assert.deepEqual(runsFromSpecs(text, [{ match: "time", color: "#f00", bold: true }]), { runs: [{ start: 5, end: 9, color: "#f00", fontWeight: 700 }] });
	assert.deepEqual(runsFromSpecs(text, [{ match: "ave", occurrence: "all", italic: true }]), {
		runs: [{ start: 1, end: 4, fontStyle: "italic" }, { start: 12, end: 15, fontStyle: "italic" }],
	});
	assert.deepEqual((runsFromSpecs(text, [{ match: "save", occurrence: 1, fontFamily: "Lora", underline: true }]) as { runs?: unknown[] }).runs?.[0], { start: 11, end: 15, fontFamily: "Lora", underline: true }, "case matters");
	assert.deepEqual(runsFromSpecs(text, [{ start: 0, end: 9, color: "#f00" }, { start: 5, end: 9, color: "#00f", fontSize: 80 }]), {
		runs: [{ start: 0, end: 5, color: "#f00" }, { start: 5, end: 9, color: "#00f", fontSize: 80 }],
	});
	assert.match((runsFromSpecs(text, [{ match: "cheap", color: "#f00" }]) as { error: string }).error, /"cheap" is not in the text/);
	assert.match((runsFromSpecs(text, [{ match: "time" }]) as { error: string }).error, /sets no style/);
	assert.match((runsFromSpecs(text, [{ start: 3, end: 99, bold: true }]) as { error: string }).error, /0 <= start < end <= 21/);
	assert.match((runsFromSpecs(text, [{ match: "time", occurrence: 2, bold: true }]) as { error: string }).error, /appears 1 time/);
});

test("the fonts a title's own words use are loaded, not only the clip's", () => {
	const clip = {
		text: "Plain and bold and serif",
		style: { fontFamily: "Inter", fontWeight: 400 },
		styledRuns: { text: "Plain and bold and serif", runs: [{ start: 10, end: 14, fontWeight: 700 }, { start: 19, end: 24, fontFamily: "Lora" }] },
	};
	const use = fontUsage({ textClips: [clip] });
	assert.deepEqual([...use.get("inter")!.weights].sort(), [400, 700], "the bold word needs Inter 700");
	assert.deepEqual([...use.get("lora")!.weights], [400]);
	assert.deepEqual([...use.get("lora")!.chars].sort().join(""), "efirs");
	assert.deepEqual(projectFontFamilies({ textClips: [clip] }).sort(), ["Inter", "Lora"]);
});

test("PowerPoint's hanging bullet indent comes in", async () => {
	const bullet = (t: string) => para([run(t, "#ffffff", { font: "Inter", size: 16 })], { bullet: "•", indent: 18, firstIndent: -18, spaceBefore: 0 });
	const item: PptxShapeItem = { ...title, name: "List", id: "List", placeholder: null, text: { ...body, paragraphs: [bullet("one"), bullet("two")] } };
	const result = await pptxScenesToEdit({ ...deck, slides: [{ ...deck.slides[0]!, items: [item] }] }, { assetUrl: async () => null });
	const project = await quiet(() => shotstackToOpenReel(result.edit as unknown as ShotstackEdit));
	const clip = (await quiet(() => engineClipsFromSideband(project as never, { measureCtx: null }))).textClips[0]!;
	assert.equal(clip.style.hangBullets, true);
	assert.equal(clip.style.bulletTab, 36, "the text starts 18 pt (36 px) right of the bullet, PowerPoint's tab stop");
	const saved = buildExtensionsFromEngines({ titleEngine: { getAllTextClips: () => [clip] } } as never).clips?.[clip.id];
	assert.equal(saved?.hangBullets, true);
	assert.equal(saved?.bulletTab, 36);
});

test("a bullet keeps its own colour and size, and a symbol-font bullet is drawn as its picture", async () => {
	assert.equal(bulletGlyph("╸", "Raleway"), "-", "Google Slides' dash: the browser's stand-in for it is a block");
	assert.equal(bulletGlyph("§", "Wingdings"), "▪");
	assert.equal(bulletGlyph("ü", "Wingdings"), "✓");
	assert.equal(bulletGlyph("·", "Symbol"), "•");
	assert.equal(bulletGlyph("•", "Arial"), "•");
	assert.equal(bulletGlyph("➢", null), "➢");

	const bullet = (t: string) =>
		para([run(t, "#ffffff", { font: "Inter", size: 16 })], { bullet: "-", indent: 18, firstIndent: -18, spaceBefore: 0, bulletColor: "#ff5a1f", bulletSize: 24 });
	const item: PptxShapeItem = { ...title, name: "List", id: "List", placeholder: null, text: { ...body, paragraphs: [bullet("one"), bullet("two")] } };
	const result = await pptxScenesToEdit({ ...deck, slides: [{ ...deck.slides[0]!, items: [item] }] }, { assetUrl: async () => null });
	const project = await quiet(() => shotstackToOpenReel(result.edit as unknown as ShotstackEdit));
	const clip = (await quiet(() => engineClipsFromSideband(project as never, { measureCtx: null }))).textClips[0]!;
	assert.equal(clip.text, "- one\n- two");
	assert.deepEqual(clip.styledRuns?.runs, [{ start: 0, end: 1, color: "#ff5a1f" }, { start: 6, end: 7, color: "#ff5a1f" }], "orange, and no bigger than the text it leads");

	// Rutland's ╸ is a heavy dash: no web font has it, so it is a bold hyphen.
	const heavy = { ...bullet("one"), bulletBold: true };
	const heavyItem: PptxShapeItem = { ...item, text: { ...body, paragraphs: [heavy] } };
	const heavyResult = await pptxScenesToEdit({ ...deck, slides: [{ ...deck.slides[0]!, items: [heavyItem] }] }, { assetUrl: async () => null });
	const heavyProject = await quiet(() => shotstackToOpenReel(heavyResult.edit as unknown as ShotstackEdit));
	const heavyClip = (await quiet(() => engineClipsFromSideband(heavyProject as never, { measureCtx: null }))).textClips[0]!;
	assert.deepEqual(heavyClip.styledRuns?.runs, [{ start: 0, end: 1, color: "#ff5a1f", fontWeight: 700 }]);
});


test("the text panel styles the selected words: settings add up, null hands one back, equal neighbours join", () => {
	// "Get a free trial today": "free trial" is 6..16.
	let runs = restyleRange([], 6, 16, { fontWeight: 700 });
	assert.deepEqual(runs, [{ start: 6, end: 16, fontWeight: 700 }]);
	runs = restyleRange(runs, 11, 16, { color: "#ff0000" });
	assert.deepEqual(runs, [{ start: 6, end: 11, fontWeight: 700 }, { start: 11, end: 16, fontWeight: 700, color: "#ff0000" }], "the colour adds to the bold");
	runs = restyleRange(runs, 11, 16, { color: null });
	assert.deepEqual(runs, [{ start: 6, end: 16, fontWeight: 700 }], "colour handed back: the two halves look the same again and join");
	runs = restyleRange(runs, 6, 11, { fontWeight: null });
	assert.deepEqual(runs, [{ start: 11, end: 16, fontWeight: 700 }], "a run with nothing left is dropped");
	assert.deepEqual(restyleRange(runs, 3, 3, { color: "#000" }), runs, "an empty selection changes nothing");

	const mixed = [{ start: 0, end: 4, color: "#111" }, { start: 6, end: 10, underline: true, fontWeight: 700 }];
	assert.deepEqual(clearRange(mixed, 2, 8), [{ start: 0, end: 2, color: "#111" }, { start: 8, end: 10, underline: true, fontWeight: 700 }]);
	assert.deepEqual(looksOver(mixed, 2, 8), [mixed[0], null, mixed[1]], "what the buttons read: each piece's run, or the clip's style");
});
