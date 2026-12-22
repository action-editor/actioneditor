/**
 * Karaoke captions enlarge the word being spoken, and both renderers moved the
 * cursor on by the word's *unenlarged* width — so the popped word grew into its
 * neighbour and "particle effects" was drawn as "particleeffects", but only while
 * one of those two words was active. That is why frame-by-frame review kept
 * missing it.
 *
 * The room a pop needs is now reserved for the whole line up front, so positions
 * are identical at every timestamp (a gap that opened only while a word was
 * active would fix the overlap by making the line jump sideways instead).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	CAPTION_ACTIVE_POP,
	captionPopScale,
	layoutCaptionRow,
	poppedWordX,
	spaceWidth,
} from "../packages/actioneditor-core/src/text/caption-layout";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

/** A measurer where every character is one unit wide, spaces included. */
const monospace = { measureText: (t: string) => ({ width: t.length }) };

test("a popped word cannot reach its neighbour", () => {
	// "particle" (8) and "effects" (7), one space between them.
	const { offsets, width } = layoutCaptionRow([8, 7], 1, CAPTION_ACTIVE_POP);
	const gap = offsets[1] - (offsets[0] + 8);
	const spill = ((CAPTION_ACTIVE_POP - 1) * 8) / 2;
	assert.ok(
		gap > spill,
		`a gap of ${gap} has to survive ${spill} of overhang, or the words touch`,
	);
	assert.ok(gap >= 1, "and it is never less than the space it replaces");
	assert.equal(width, offsets[1] + 7);
});

test("the room is reserved for the wider neighbour, either side", () => {
	// The pop can come from the word before the gap or the word after it.
	const short = layoutCaptionRow([2, 20], 1, CAPTION_ACTIVE_POP);
	const long = layoutCaptionRow([20, 2], 1, CAPTION_ACTIVE_POP);
	assert.ok(
		Math.abs(short.offsets[1] - 2 - (long.offsets[1] - 20)) < 1e-9,
		"the same pair needs the same gap whichever way round it is",
	);
	assert.ok(short.offsets[1] - 2 > ((CAPTION_ACTIVE_POP - 1) * 20) / 2);
});

test("positions do not depend on which word is active", () => {
	// The layout takes no time argument at all — that is the property. A caption
	// whose gaps opened and closed would be a line sliding under a reader.
	const first = layoutCaptionRow([5, 9, 4], 2, CAPTION_ACTIVE_POP);
	const second = layoutCaptionRow([5, 9, 4], 2, CAPTION_ACTIVE_POP);
	assert.deepEqual(first.offsets, second.offsets);
});

test("a style that does not resize anything lays out as words and spaces", () => {
	const { offsets, width } = layoutCaptionRow([3, 4, 5], 1, 1);
	assert.deepEqual(offsets, [0, 4, 9]);
	assert.equal(width, 14, "3 + 1 + 4 + 1 + 5");
	assert.equal(captionPopScale("bounce"), 1);
	assert.equal(captionPopScale("typewriter"), 1);
	assert.equal(captionPopScale(undefined), 1);
});

test("preview and export agree on how big the active word gets", () => {
	// Preview grew it by 1.15 and export by 1.1, so a line that fit in the editor
	// could still collide in the MP4.
	assert.equal(captionPopScale("word-highlight"), CAPTION_ACTIVE_POP);
	// The export's drawings live beside the registry now (they were in video-engine.ts).
	const engine = read("packages/actioneditor-core/src/text/caption-draw-builtins.ts");
	assert.match(
		engine,
		/Math\.round\(fontSize \* pop\)/,
		"the export must scale the active word by the shared factor",
	);
	assert.doesNotMatch(
		engine,
		/Math\.round\(fontSize \* 1\.1\)/,
		"and not by a number of its own",
	);
});

test("edge cases do not produce a NaN offset", () => {
	assert.deepEqual(layoutCaptionRow([], 1, 1.15), { offsets: [], width: 0 });
	assert.deepEqual(layoutCaptionRow([6], 1, 1.15), { offsets: [0], width: 6 });
	// A pop factor below 1 reserves nothing rather than overlapping backwards.
	assert.deepEqual(layoutCaptionRow([3, 3], 1, 0.5).offsets, [0, 4]);
});

test("a space measures as a space, or as the room between two letters", () => {
	assert.equal(spaceWidth(monospace), 1);
	// Some canvas implementations report nothing for whitespace on its own; laying
	// out with a zero gap is exactly the bug being fixed.
	const trimsWhitespace = {
		measureText: (t: string) => ({ width: t.replace(/ /g, "").length }),
	};
	assert.ok(
		spaceWidth(trimsWhitespace) > 0,
		"when even two letters apart measures nothing, fall back to a fraction of a glyph rather than to no gap",
	);
	const trimsTrailingOnly = {
		measureText: (t: string) => ({ width: t.trimEnd().length }),
	};
	assert.equal(spaceWidth(trimsTrailingOnly), 1, "measured across two letters");
});

test("a popped word grows from its middle", () => {
	assert.equal(poppedWordX(100, 20, 24), 98, "half the growth goes left");
	assert.equal(poppedWordX(100, 20, 20), 100, "an unpopped word does not move");
});

test("both renderers go through the shared layout", () => {
	// The export's caption drawings: moved out of video-engine.ts, unchanged.
	const engine = read("packages/actioneditor-core/src/text/caption-draw-builtins.ts");
	const preview = read(
		"packages/actioneditor-editor/editor/preview/canvas-renderers.ts",
	);
	for (const [name, src] of [
		["the export engine", engine],
		["the preview", preview],
	] as const) {
		assert.match(src, /layoutCaptionRow\(/, `${name} must lay rows out`);
		assert.match(src, /spaceWidth\(ctx\)/, `${name} must measure the gap once`);
		assert.doesNotMatch(
			src,
			/measureText\([^)]*\+ " "\)/,
			`${name} must not advance by a width that includes a trailing space`,
		);
	}
	assert.doesNotMatch(
		preview,
		/xOffset \+= wordWidth/,
		"the preview must not advance by the unpopped width",
	);
});

test("Chinese and Japanese caption words sit with no space between them", async () => {
	const { captionWordsSpaced, joinCaptionWords } = await import("../packages/actioneditor-core/src/text/caption-layout");
	assert.equal(joinCaptionWords(["大家好!", "今天", "我", "来"]), "大家好!今天我来");
	assert.equal(joinCaptionWords(["み", "な", "さん", "こんにちは。"]), "みなさんこんにちは。");
	assert.equal(joinCaptionWords(["Hola", "a", "todos,"]), "Hola a todos,");
	assert.equal(joinCaptionWords(["नमस्ते", "दोस्तों,"]), "नमस्ते दोस्तों,", "Hindi is written with spaces");
	assert.equal(captionWordsSpaced("动画", "OK"), false);
	// The karaoke row has no gap between Chinese words, and a space between Latin ones.
	const zh = layoutCaptionRow([40, 20, 20], 10, 1, ["今天", "我", "来"]);
	assert.deepEqual(zh.offsets, [0, 40, 60]);
	const en = layoutCaptionRow([40, 20, 20], 10, 1, ["today", "I", "will"]);
	assert.deepEqual(en.offsets, [0, 50, 80]);
});

test("captions an agent makes from audio, and transcript text, are joined the way their script is written", async () => {
	const { readFileSync } = await import("node:fs");
	// editor_captions_from_audio has its own cue builder (mcp-editor-ops): it
	// joined Chinese and Japanese words with spaces ("你好, 我是") until 2026-11-24.
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /text: joinCaptionWords\(chunk\.map\(\(w\) => w\.text\)\)/);
	assert.match(ops, /\/\[\.!\?。！？\]\$\/\.test\(wt\.text\)/, "a cue ends at a Chinese or Japanese full stop too");
	for (const file of [
		"packages/actioneditor-editor/editor/SyncedTranscriptPane.tsx",
		"packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx",
		"packages/actioneditor-editor/services/local-sources.ts",
		"packages/actioneditor-editor/editor/LocalTranscribeControl.tsx",
		"packages/actioneditor-editor/editor/PipelineSourcesTab.tsx",
		"packages/actioneditor-editor/services/mcp-relay-handlers.ts",
	]) {
		const src = readFileSync(file, "utf8");
		assert.doesNotMatch(src, /[wW]ords\.map\(\(w\) => w\.text\)\.join\(" "\)/, file);
		assert.match(src, /joinCaptionWords\(/, file);
	}
});
