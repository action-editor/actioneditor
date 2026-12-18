/**
 * Karaoke captions for a TTS voiceover are timed by running Whisper over the
 * audio we just synthesized. That is a good clock and an unreliable dictionary:
 * a narration saying "Kokoro Adam" was captioned "Cocurro Adam" — in the
 * preview, and in the exported MP4. We wrote the script, so the transcript's job
 * is timing only.
 *
 * These tests pin that: the text on screen is always the script's, the timings
 * are always the transcript's, and the cases where the two sequences don't line
 * up one-to-one (a name heard as two words, a word not heard at all) resolve to
 * windows that are in order and don't overlap — karaoke highlights whichever
 * word contains the playhead, so an overlap is a visible flicker.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	alignScriptToTranscript,
	alignTokens,
	wordSimilarity,
} from "../lib/caption/script-align";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const texts = (words: { text: string }[]) => words.map((w) => w.text);

test("a misheard word keeps the script's spelling and the transcript's timing", () => {
	const out = alignScriptToTranscript("Kokoro Adam is speaking", [
		{ text: "Cocurro", start: 0, end: 0.6 },
		{ text: "Adam", start: 0.6, end: 1 },
		{ text: "is", start: 1, end: 1.1 },
		{ text: "speaking", start: 1.1, end: 1.9 },
	]);
	assert.deepEqual(texts(out), ["Kokoro", "Adam", "is", "speaking"]);
	assert.deepEqual(
		out.map((w) => [w.start, w.end]),
		[
			[0, 0.6],
			[0.6, 1],
			[1, 1.1],
			[1.1, 1.9],
		],
	);
});

test("a name heard as two words is one word again, spanning both", () => {
	const out = alignScriptToTranscript("Kokoro rocks", [
		{ text: "Coco", start: 0, end: 0.3 },
		{ text: "Rowe", start: 0.3, end: 0.62 },
		{ text: "rocks", start: 0.62, end: 1.1 },
	]);
	assert.deepEqual(texts(out), ["Kokoro", "rocks"]);
	assert.equal(out[0].start, 0);
	assert.equal(
		out[0].end,
		0.62,
		"the second half of the name is still the name",
	);
	assert.equal(out[1].start, 0.62);
});

test("a word the transcript missed is interpolated, longer words getting more", () => {
	const out = alignScriptToTranscript("hello absolutely no world", [
		{ text: "hello", start: 0, end: 0.5 },
		{ text: "world", start: 2.5, end: 3 },
	]);
	assert.deepEqual(texts(out), ["hello", "absolutely", "no", "world"]);
	const [, absolutely, no] = out;
	assert.equal(
		absolutely.start,
		0.5,
		"the gap starts where the last known word ended",
	);
	assert.equal(no.end, 2.5, "and ends where the next one begins");
	assert.ok(
		absolutely.end - absolutely.start > no.end - no.start,
		"ten characters should not get the same slice as two",
	);
});

test("punctuation and capitals survive, because the script is what is read", () => {
	const out = alignScriptToTranscript('Wait — "Kokoro"? Yes!', [
		{ text: "wait", start: 0, end: 0.4 },
		{ text: "cocoro", start: 0.4, end: 0.9 },
		{ text: "yes", start: 0.9, end: 1.2 },
	]);
	assert.deepEqual(texts(out), ["Wait", "—", '"Kokoro"?', "Yes!"]);
});

test("windows come out in order and never overlap", () => {
	// Whisper does emit overlapping windows, and an interpolated run can spill
	// past the word after it.
	const out = alignScriptToTranscript("one two three", [
		{ text: "one", start: 0, end: 0.9 },
		{ text: "two", start: 0.5, end: 1.4 },
		{ text: "three", start: 1.2, end: 1.3 },
	]);
	for (let i = 0; i < out.length; i++) {
		assert.ok(out[i].end > out[i].start, `word ${i} needs a nonzero window`);
		if (i > 0)
			assert.ok(
				out[i].start >= out[i - 1].end,
				`word ${i} starts after ${i - 1}`,
			);
	}
});

test("nothing to time against yields nothing, so the caller can estimate", () => {
	assert.deepEqual(alignScriptToTranscript("hello world", []), []);
	assert.deepEqual(
		alignScriptToTranscript("   ", [{ text: "hello", start: 0, end: 1 }]),
		[],
	);
});

test("the pairing is by sound-alike, not by equality", () => {
	assert.ok(
		wordSimilarity("Kokoro", "Cocurro") > 0.4,
		"a misheard name has to be recognisable as the same slot",
	);
	assert.equal(
		wordSimilarity("Adam,", "adam"),
		1,
		"punctuation is not a difference",
	);
	assert.ok(wordSimilarity("hello", "xqzpv") < 0.3);

	// Word order carries the alignment when every word is misheard.
	assert.deepEqual(
		alignTokens(["alpha", "bravo", "charlie"], ["alfa", "brabo", "charly"]),
		[0, 1, 2],
	);
	// An interjection nobody wrote down is skipped rather than shifting the rest.
	assert.deepEqual(
		alignTokens(["alpha", "bravo"], ["alpha", "um", "bravo"]),
		[0, 2],
	);
});

test("the voiceover captions go through it", () => {
	const ops = read("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(
		ops,
		/alignScriptToTranscript\(script, stt\.words \?\? \[\]\)/,
		"editor_add_voiceover must caption the script, not the transcription of it",
	);
});

test("a Chinese script is timed character by character, and a Hindi one word by word", () => {
	const zh = alignScriptToTranscript("大家好，今天我来教大家。", [
		{ text: "大家好,", start: 0.88, end: 1.12 },
		{ text: "今天", start: 1.3, end: 1.54 },
		{ text: "我", start: 1.54, end: 1.64 },
		{ text: "来", start: 1.64, end: 1.8 },
		{ text: "教", start: 1.8, end: 2.06 },
		{ text: "大家。", start: 2.06, end: 2.38 },
	]);
	assert.deepEqual(zh.map((w) => w.text), ["大", "家", "好，", "今", "天", "我", "来", "教", "大", "家。"]);
	assert.equal(zh[3].start, 1.3, "今 starts where 今天 does");
	assert.equal(zh[4].end, 1.54, "天 ends where 今天 does");
	assert.ok(Math.abs(zh[8].start - 2.06) < 1e-9);

	// Before, every Devanagari word normalised to nothing and paired with anything.
	const hi = alignScriptToTranscript("नमस्ते दोस्तों, आज मैं", [
		{ text: "नमस्ती", start: 0.62, end: 1.2 },
		{ text: "डोस्तो,", start: 1.2, end: 1.9 },
		{ text: "उह", start: 1.9, end: 1.98 },
		{ text: "आज", start: 2.0, end: 2.22 },
		{ text: "में", start: 2.22, end: 2.52 },
	]);
	assert.deepEqual(hi.map((w) => [w.text, w.start]), [["नमस्ते", 0.62], ["दोस्तों,", 1.2], ["आज", 2.0], ["मैं", 2.22]]);
});
