/**
 * A transcription that runs in a page (a person's tab, their Space's Chrome)
 * saves its words after every chunk. A retry has to read them back: the
 * first retry on a CPU Space heard all 13 chunks of a file again after 11
 * were saved, and its first chunk overwrote them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mergeTranscriptParts } from "../lib/transcript/browser";
import { PARTS_RESUME_MARK, pageTranscribeResume, resumeStartChunk } from "../lib/transcript/page-resume";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const words = [
	{ text: "Hello", start: 0.2, end: 0.6 },
	{ text: "there", start: 0.7, end: 1.1 },
];

test("a row that stopped part-way resumes after its saved chunks", () => {
	const resume = pageTranscribeResume({
		transcript_status: "processing",
		transcript_json: { words },
		transcript_chunks_done: 11,
		transcript_chunks_total: 13,
	});
	assert.deepEqual(resume, { startChunk: 11, chunksTotal: 13, words, unit: "chunks", language: null });
});

test("a failed row keeps its saved chunks", () => {
	const resume = pageTranscribeResume({
		transcript_status: "failed",
		transcript_json: { words },
		transcript_chunks_done: 4,
		transcript_chunks_total: 13,
	});
	assert.equal(resume?.startChunk, 4);
});

test("nothing to resume from: finished, no count, every chunk done, or no words", () => {
	const base = { transcript_json: { words }, transcript_chunks_done: 4, transcript_chunks_total: 13 };
	assert.equal(pageTranscribeResume(null), null);
	assert.equal(pageTranscribeResume({ ...base, transcript_status: "done" }), null);
	assert.equal(pageTranscribeResume({ ...base, transcript_status: "processing", transcript_chunks_done: 0 }), null);
	assert.equal(pageTranscribeResume({ ...base, transcript_status: "processing", transcript_chunks_total: 0 }), null);
	assert.equal(pageTranscribeResume({ ...base, transcript_status: "processing", transcript_chunks_done: 13 }), null);
	assert.equal(pageTranscribeResume({ ...base, transcript_status: "processing", transcript_json: null }), null);
	assert.equal(pageTranscribeResume({ ...base, transcript_status: "processing", transcript_json: { words: [] } }), null);
});

test("words with no text or no time are left out, and a row of only those does not resume", () => {
	const mixed = [...words, { text: " ", start: 2, end: 3 }, { text: "x", start: "2", end: 3 }, null];
	const row = { transcript_status: "processing", transcript_chunks_done: 2, transcript_chunks_total: 5 };
	assert.deepEqual(pageTranscribeResume({ ...row, transcript_json: { words: mixed } })?.words, words);
	assert.equal(pageTranscribeResume({ ...row, transcript_json: { words: [{ text: "", start: 0, end: 1 }] } }), null);
});

test("a run keeps saved words only when it can place them", () => {
	const ok = { startChunk: 11, savedWords: 900, savedTotal: 13, totalChunks: 13 };
	assert.equal(resumeStartChunk(ok), 11);
	// The Transcribe button passes no total: the count is taken as this run's.
	assert.equal(resumeStartChunk({ ...ok, savedTotal: undefined }), 11);
	// Saved against another count (a split source's parts, another chunking).
	assert.equal(resumeStartChunk({ ...ok, savedTotal: 3 }), 0);
	// No words to put in front, or a start past the end of the file.
	assert.equal(resumeStartChunk({ ...ok, savedWords: 0 }), 0);
	assert.equal(resumeStartChunk({ ...ok, startChunk: 14 }), 0);
	assert.equal(resumeStartChunk({ ...ok, startChunk: 0 }), 0);
	assert.equal(resumeStartChunk({ ...ok, startChunk: 1.5 }), 0);
});

test("the page's transcribe job reads the saved chunks and hands them to the transcriber", () => {
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /resume = pageTranscribeResume\(found\)/);
	assert.match(handlers, /opts\.resume\?\.unit === "chunks"/);
	assert.match(handlers, /startChunk: opts\.resume\.startChunk/);
	assert.match(handlers, /partialWords: opts\.resume\.words/);
	assert.match(handlers, /partialChunksTotal: opts\.resume\.chunksTotal/);
	// source_transcribe's single-file run passes what it read.
	assert.match(handlers, /signal,\n\t\tresume,\n\t\}\);/);
});

test("the transcript read says how far a part-done row got", () => {
	const route = read("app/api/external-transcripts/route.ts");
	assert.match(route, /transcript_chunks_done: \(row\.transcript_chunks_done as number\) \?\? 0/);
	assert.match(route, /transcript_chunks_total: \(row\.transcript_chunks_total as number\) \?\? 0/);
});

test("the transcriber starts where resumeStartChunk says", () => {
	const browser = read("lib/transcript/browser.ts");
	assert.match(browser, /const firstChunk = resumeStartChunk\(/);
	assert.match(browser, /for \(let i = firstChunk; i < totalChunks; i\+\+\)/);
});

test("a split source's save says its counts are parts, and only a split run resumes from it", () => {
	const row = {
		transcript_status: "processing",
		transcript_json: { words, ...PARTS_RESUME_MARK },
		transcript_chunks_done: 2,
		transcript_chunks_total: 4,
	};
	assert.equal(pageTranscribeResume(row)?.unit, "parts");
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /transcript: \{ \.\.\.mergedSoFar, \.\.\.PARTS_RESUME_MARK, languageHeard: mergedSoFar\.language \}/);
	assert.match(handlers, /resume\?\.unit === "parts"\s*\? \{ partsDone: resume\.startChunk, partsTotal: resume\.chunksTotal, words: resume\.words, language: resume\.language \}/);
	const browser = read("lib/transcript/browser.ts");
	assert.match(browser, /for \(let i = firstPart; i < parts\.length; i\+\+\)/);
});

test("parts merged onto saved words give the transcript all the parts give together", () => {
	const part = (texts: string[], gap = 1) => ({
		model: "m",
		language: "en",
		text: texts.join(" "),
		words: texts.map((text, i) => ({ text, start: i * gap + 0.1, end: i * gap + 0.6 })),
		duration_sec: texts.length * gap,
	});
	// Three 6 s parts, each starting 4 s after the last (2 s shared).
	const parts = [
		{ startSec: 0, overlapSec: 0, result: part(["a", "b", "c", "d", "e", "f"]) },
		{ startSec: 4, overlapSec: 2, result: part(["e", "f", "g", "h", "i", "j"]) },
		{ startSec: 8, overlapSec: 2, result: part(["i", "j", "k", "l", "m", "n"]) },
	];
	const whole = mergeTranscriptParts(parts, 14);
	const saved = mergeTranscriptParts(parts.slice(0, 2), 14);
	const resumed = mergeTranscriptParts(parts.slice(2), 14, saved.words);
	assert.deepEqual(resumed.words.map((w) => w.text), whole.words.map((w) => w.text));
	assert.equal(resumed.text, "a b c d e f g h i j k l m n");
	assert.equal(resumed.duration_sec, 14);
});

test("a retry hears the rest of the file in the language the saved part was heard in", () => {
	// A split source's third part, left to name its own language on a retry,
	// came back as Welsh on a person's Space (an English speech).
	const row = {
		transcript_status: "processing",
		transcript_json: { words, languageHeard: "en" },
		transcript_chunks_done: 2,
		transcript_chunks_total: 5,
	};
	assert.equal(pageTranscribeResume(row)?.language, "en");
	// A save from before the language was kept says nothing: Whisper names it.
	assert.equal(pageTranscribeResume({ ...row, transcript_json: { words, language: "en" } })?.language, null);
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /language: opts\.resume\.language,/);
	assert.match(handlers, /\.\.\.\(cp\.language \? \{ languageHeard: cp\.language \} : \{\}\)/);
	const browser = read("lib/transcript/browser.ts");
	assert.match(browser, /language: opts\.language \?\? heard \?\? done\[0\]\?\.result\.language \?\? null/);
});
