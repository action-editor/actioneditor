import assert from "node:assert/strict";

/**
 * Regression tests for caption text-edit → word-timing reconciliation:
 *   packages/actioneditor-editor/editor/caption-retime.ts
 *
 * Word-timed (karaoke) captions render + export from `words`, not `text`, so a
 * text edit must rebuild `words` or it never shows up in preview or the render.
 */

import { retimeCaptionWords, splitCaptionText } from "@/packages/actioneditor-editor/editor/caption-retime";

const words = (pairs: Array<[string, number, number]>) =>
	pairs.map(([text, startTime, endTime]) => ({ text, startTime, endTime }));

// ── 1. Same word count → keep timings, swap text ─────────────────────────────
{
	const old = words([
		["Hello", 0, 0.5],
		["world", 0.5, 1],
	]);
	const next = retimeCaptionWords(old, "Howdy planet", 0, 1);
	assert.equal(next.length, 2);
	assert.deepEqual(next.map((w) => w.text), ["Howdy", "planet"]);
	assert.equal(next[0].startTime, 0);
	assert.equal(next[1].endTime, 1, "timings preserved on equal-length edit");
}

// ── 2. Middle rewrite → prefix/suffix timings preserved, middle re-timed ──────
{
	const old = words([
		["the", 0, 1],
		["quick", 1, 2],
		["fox", 2, 3],
	]);
	const next = retimeCaptionWords(old, "the very fast brown fox", 0, 3);
	assert.deepEqual(next.map((w) => w.text), ["the", "very", "fast", "brown", "fox"]);
	assert.equal(next[0].startTime, 0, "prefix kept");
	assert.equal(next[next.length - 1].endTime, 3, "suffix kept");
	// Middle spans the window between prefix end (1) and suffix start (2).
	assert.equal(next[1].startTime, 1);
	assert.ok(next[3].endTime <= 2 + 1e-9, "middle stays within its window");
	// Monotonic, non-overlapping.
	for (let i = 1; i < next.length; i++) {
		assert.ok(next[i].startTime >= next[i - 1].startTime - 1e-9, "monotonic starts");
	}
}

// ── 3. Full rewrite (no common words) → evenly spread across the clip ─────────
{
	const old = words([
		["Content", 3, 3.5],
		["Rewards", 3.5, 4],
		["AI", 4, 4.5],
	]);
	const next = retimeCaptionWords(old, "costs and going it alone", 3, 4.5);
	assert.deepEqual(next.map((w) => w.text), ["costs", "and", "going", "it", "alone"]);
	assert.equal(next[0].startTime, 3, "spans from old first-word start");
	assert.ok(Math.abs(next[next.length - 1].endTime - 4.5) < 1e-9, "spans to old last-word end");
}

// ── 4. Adding a trailing word keeps the leading run ──────────────────────────
{
	const old = words([
		["Join", 0, 0.4],
		["the", 0.4, 0.8],
		["beta", 0.8, 1.2],
	]);
	const next = retimeCaptionWords(old, "Join the beta today", 0, 1.2);
	assert.deepEqual(next.map((w) => w.text), ["Join", "the", "beta", "today"]);
	assert.equal(next[0].startTime, 0);
	assert.equal(next[1].startTime, 0.4, "unchanged leading words keep timing");
	assert.equal(next[2].startTime, 0.8);
	assert.ok(next[3].startTime >= 1.2 - 1e-9, "new trailing word placed after last old word");
}

// ── 5. Empty text → no words ─────────────────────────────────────────────────
{
	assert.deepEqual(retimeCaptionWords(words([["x", 0, 1]]), "   ", 0, 1), []);
	assert.deepEqual(splitCaptionText("  a  b   c "), ["a", "b", "c"]);
}

console.log("caption-retime.test.ts: all assertions passed");
