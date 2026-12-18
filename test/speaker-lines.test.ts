/**
 * Transcript lines by speaker: each word takes the voice whose turn covers it,
 * a change of voice starts a line, and short interruptions stay in the line.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildVisionOverview } from "../lib/source/vision/details-shape";
import { headCrop, speakerLabel, speakerLines, voiceCount, voiceFaces, wordVoices } from "../lib/source/vision/speaker-lines";

let failures = 0;
function test(name: string, fn: () => void) {
	try {
		fn();
		console.log(`ok - ${name}`);
	} catch (err) {
		failures++;
		console.error(`not ok - ${name}`);
		console.error(err);
	}
}

/** One word a second from `from`, `n` of them. */
function words(from: number, n: number) {
	return Array.from({ length: n }, (_, i) => ({ text: `w${from + i}`, start: from + i, end: from + i + 0.8 }));
}

test("each word takes the voice whose turn covers most of it", () => {
	const turns = [
		{ voice: 0, start: 0, end: 3.5 },
		{ voice: 1, start: 3.5, end: 8 },
	];
	// w3 runs 3.0–3.8: 0.5 s in voice 0, 0.3 s in voice 1.
	assert.deepEqual(wordVoices(words(0, 6), turns), [0, 0, 0, 0, 1, 1]);
});

test("a word in a gap takes the nearest turn within a second, else nothing", () => {
	const turns = [{ voice: 1, start: 0, end: 1 }];
	const w = [
		{ start: 1.5, end: 1.7 },
		{ start: 5, end: 5.5 },
	];
	assert.deepEqual(wordVoices(w, turns), [1, null]);
});

test("the part's start moves turns onto the source clock", () => {
	const turns = [
		{ voice: 0, start: 0, end: 2 },
		{ voice: 1, start: 2, end: 4 },
	];
	const w = [
		{ start: 100.2, end: 100.6 },
		{ start: 102.5, end: 102.9 },
	];
	assert.deepEqual(wordVoices(w, turns, 100), [0, 1]);
	assert.deepEqual(wordVoices(w, turns, 0), [null, null]);
});

test("a change of voice starts a new line", () => {
	const turns = [
		{ voice: 0, start: 0, end: 4 },
		{ voice: 1, start: 4, end: 9 },
		{ voice: 0, start: 9, end: 12 },
	];
	assert.deepEqual(speakerLines(words(0, 12), turns), [
		{ voice: 0, from: 0, to: 3 },
		{ voice: 1, from: 4, to: 8 },
		{ voice: 0, from: 9, to: 11 },
	]);
});

test("a short interruption between two runs of one voice stays in that line", () => {
	const turns = [
		{ voice: 0, start: 0, end: 5 },
		{ voice: 1, start: 5, end: 5.9 },
		{ voice: 0, start: 5.9, end: 10 },
	];
	assert.deepEqual(speakerLines(words(0, 10), turns), [{ voice: 0, from: 0, to: 9 }]);
});

test("words before the first turn join the first speaker's line", () => {
	const turns = [
		{ voice: 1, start: 5, end: 8 },
		{ voice: 0, start: 8, end: 12 },
	];
	const lines = speakerLines(words(0, 12), turns);
	assert.equal(lines[0].voice, 1);
	assert.equal(lines[0].from, 0);
});

test("no turns: one unlabelled line; labels count from 1", () => {
	assert.deepEqual(speakerLines(words(0, 3), []), [{ voice: null, from: 0, to: 2 }]);
	assert.deepEqual(speakerLines([], [{ voice: 0, start: 0, end: 1 }]), []);
	assert.equal(speakerLabel(0), "Speaker 1");
	assert.equal(speakerLabel(null), "Speaker");
	assert.equal(voiceCount([{ voice: 0, start: 0, end: 1 }, { voice: 0, start: 2, end: 3 }]), 1);
});

test("the overview carries the file's turns as [voice, start, end]", () => {
	const overview = buildVisionOverview({
		faces: [],
		objects: [],
		text: [],
		moments: [],
		tags: [],
		turns: [{ voice: 1, start: 2.345, end: 6.789 }],
		status: { index: "done", moments: "done", segments: "done", speakers: "done" },
		durationSec: 10,
	});
	assert.deepEqual(overview.turns, [[1, 2.35, 6.79]]);
	const none = buildVisionOverview({
		faces: [],
		objects: [],
		text: [],
		moments: [],
		tags: [],
		status: { index: "done", moments: "done", segments: "done" },
		durationSec: 10,
	});
	assert.equal("turns" in none, false);
});

test("wiring: the overview reads every turn, the previewer passes them to the transcript pane", () => {
	const details = readFileSync("lib/source/vision/details.ts", "utf8");
	assert.match(details, /readSpeakerTurns\(supabase, ref, \{\}\),\n\t\]\);\n\treturn trimOverview\(buildVisionOverview\(\{ \.\.\.rows, turns,/);
	const dialog = readFileSync("packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx", "utf8");
	assert.match(dialog, /speakerTurns=\{visionActive \? speakerTurns : undefined\}/);
	const pane = readFileSync("packages/actioneditor-editor/editor/SyncedTranscriptPane.tsx", "utf8");
	assert.match(pane, /voiceCount\(speakerTurns\) >= 2 \? buildSpeakerLines\(words, speakerTurns, timeOffsetSec\)/);
	const poll = readFileSync("packages/actioneditor-editor/editor/use-vision-details.ts", "utf8");
	assert.match(poll, /overview\?\.status\.speakers === "running"/);
});

test("each voice's thumbnail face is a large one of its own, not the outsized stray", () => {
	const box = (w: number) => ({ x: 10, y: 20, width: w, height: w });
	const faces = [
		{ tSec: 1, box: box(50), speaker: 1 },
		{ tSec: 2, box: box(60), speaker: 1 },
		{ tSec: 3, box: box(70), speaker: 1 },
		{ tSec: 4, box: box(400), speaker: 1 },
		{ tSec: 5, box: box(90), speaker: 0 },
		{ tSec: 6, box: box(300), speaker: null },
		{ tSec: 7, box: null, speaker: 0 },
	];
	assert.deepEqual(voiceFaces(faces), [
		[0, 5, 10, 20, 90, 90],
		[1, 4, 10, 20, 400, 400],
	]);
	// With more faces the stray falls out of the 75th percentile.
	const many = [...faces, ...[71, 72, 73, 74].map((w, i) => ({ tSec: 10 + i, box: box(w), speaker: 1 }))];
	assert.equal(voiceFaces(many)[1][4], 74);
	assert.deepEqual(voiceFaces([{ tSec: 1, box: box(5) }]), []);
});

test("the head crop is a square around the face, inside the frame", () => {
	const frame = { width: 1920, height: 1080 };
	const mid = headCrop({ x: 900, y: 400, width: 100, height: 120 }, frame);
	assert.equal(mid.size, 168);
	assert.equal(mid.x, 950 - 84);
	assert.equal(mid.y, 460 - 84);
	const corner = headCrop({ x: 1880, y: 1050, width: 40, height: 30 }, frame);
	assert.equal(corner.x + corner.size, 1920);
	assert.equal(corner.y + corner.size, 1080);
	const huge = headCrop({ x: 0, y: 0, width: 1900, height: 1000 }, frame);
	assert.equal(huge.size, 1080);
	assert.ok(huge.x >= 0 && huge.y === 0);
});

test("the overview picks voice faces only when the file has turns", () => {
	const base = {
		faces: [{ tSec: 3, box: { x: 1, y: 2, width: 30, height: 40 }, speaker: 0 }],
		objects: [],
		text: [],
		moments: [],
		tags: [],
		status: { index: "done", moments: "done", segments: "done", speakers: "done" },
		durationSec: 10,
	};
	assert.deepEqual(buildVisionOverview({ ...base, turns: [{ voice: 0, start: 0, end: 5 }] }).voiceFaces, [[0, 3, 1, 2, 30, 40]]);
	assert.equal("voiceFaces" in buildVisionOverview(base), false);
});

test("wiring: the previewer cuts thumbnails from its video and the pane draws them by the label", () => {
	const dialog = readFileSync("packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx", "utf8");
	assert.match(dialog, /useVoiceThumbs\(\n\t\turl,\n\t\tvisionDetails\.overview\?\.voiceFaces,/);
	assert.match(dialog, /speakerThumbs=\{visionActive \? voiceThumbs : undefined\}/);
	const pane = readFileSync("packages/actioneditor-editor/editor/SyncedTranscriptPane.tsx", "utf8");
	assert.match(pane, /speakerThumbs\?\.get\(line\.voice\) \? \(\n\t+<VoiceThumb/);
});

if (failures) {
	console.error(`${failures} failed`);
	process.exit(1);
}
