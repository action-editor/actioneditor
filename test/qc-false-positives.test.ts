/**
 * The three findings of the 2026-11-09 QA run on queue item 2e8e5af5
 * (pipeline da73a110), job cde90bb9 / 22bfec0e, both in the tab:
 *
 * a) "text cutoff / outside safe area" on stills with no text: the layout
 *    model's notes said "The speaker's hand is partially cut off" and "The
 *    speaker's face is partially cut off by the frame edge".
 * b) NudeNet listed the one (male) speaker as FACE_FEMALE eight to ten times
 *    per still. The nudity check is now a whole-frame classifier (Marqo
 *    NSFW) that reports no faces at all.
 * c) The 2.6 GB picture model looked re-downloaded: a cache hit reported
 *    "Downloading: 2650 / 2650 MB" while wllama read it back from OPFS.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mapNsfwScore } from "../lib/vision/nudenet-policy";
import { layoutIssues, layoutNeedsOcr, layoutText, parseLayout } from "../lib/render/qc";
import * as boxNudenet from "../workers/ai-image-video/src/nudenet.mjs";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

// ── a) text vs subject cropping ──────────────────────────────────────────

test("a cropped face or hand with no text named is a note, not a text issue", () => {
	// The QA answers verbatim, before the prompt asked for the words.
	for (const notes of ["The speaker's hand is partially cut off by the frame.", "The speaker's face is partially cut off by the frame edge."]) {
		const layout = parseLayout(JSON.stringify({ cutoff: true, onScreen: null, safeArea: false, unreadable: false, notes }));
		assert.equal(layoutText(layout), "", "the apostrophes in speaker's are not a quoted phrase");
		const found = layoutIssues(layout, 22.86, "");
		assert.deepEqual(found.issues, []);
		assert.ok(found.notes.some((n) => /subject cut by the frame edge/.test(n)), found.notes.join(" | "));
	}
	// The new answer shape: the model says there are no words and the face is cropped.
	const face = parseLayout('{"text":"","cutoff":false,"subjectCropped":true,"safeArea":true,"unreadable":false,"notes":"Face cut at the top."}');
	assert.deepEqual(layoutIssues(face, 0, "").issues, []);
	assert.deepEqual(layoutIssues(face, 0, "").notes, ["t=0.00: subject cut by the frame edge"]);
	for (const none of ["none", "N/A", "  ", "no text"]) {
		assert.equal(layoutText({ ...face, text: none, cutoff: true }), "", none);
	}
});

test("named text that is clipped is still a text cutoff, with the words in the issue", () => {
	const named = parseLayout('{"text":"Follow for more","cutoff":true,"subjectCropped":false,"safeArea":true,"unreadable":false,"notes":"CTA clipped"}');
	assert.deepEqual(layoutIssues(named, 45.67, "").issues, ['t=45.67: text cutoff ("Follow for more")']);
	// An older answer naming the words only in its notes.
	const older = parseLayout(`{"cutoff":true,"safeArea":true,"unreadable":false,"notes":"The text 'Follow for more' is clipped by the frame edge."}`);
	assert.equal(layoutText(older), "Follow for more");
	assert.deepEqual(layoutIssues(older, 13.02, "").issues, ['t=13.02: text cutoff ("Follow for more")']);
});

test("OCR decides a named cutoff or safe-area flag when it ran", () => {
	const layout = parseLayout('{"text":"SUMMIT","cutoff":true,"subjectCropped":false,"safeArea":false,"unreadable":false,"notes":"SUMMIT cut at the bottom"}');
	assert.equal(layoutNeedsOcr(layout), true);
	const frame = { width: 1080, height: 1920 };
	// A line touching the bottom edge, inside the bottom band: both stand.
	const atEdge = layoutIssues(layout, 6.54, "", { ...frame, lines: [{ x: 200, y: 1850, width: 600, height: 70, text: "SUMM" }] });
	assert.deepEqual(atEdge.issues, ['t=6.54: text cutoff ("SUMMIT")', 't=6.54: text outside 9:16 safe area ("SUMMIT")']);
	// The line sits mid-frame: neither flag is borne out, both become notes.
	const mid = layoutIssues(layout, 6.54, "", { ...frame, lines: [{ x: 200, y: 900, width: 600, height: 70, text: "SUMMIT" }] });
	assert.deepEqual(mid.issues, []);
	assert.equal(mid.notes.length, 2);
	// OCR read nothing at all: the model's words are not on the still.
	assert.deepEqual(layoutIssues(layout, 6.54, "", { ...frame, lines: [] }).issues, []);
	// Without OCR the named text is the evidence.
	assert.equal(layoutIssues(layout, 6.54, "", null).issues.length, 2);
	// No text named: nothing to check against OCR.
	assert.equal(layoutNeedsOcr(parseLayout('{"text":"","cutoff":true,"safeArea":false,"unreadable":false,"notes":"x"}')), false);
});

test("the tab and the box both check a text flag against PP-OCR and report notes apart from issues", () => {
	const tab = read("packages/actioneditor-editor/services/browser-qc.ts");
	assert.match(tab, /layoutNeedsOcr\(layout\)/);
	assert.match(tab, /layoutIssues\(layout, t, question, ocr\)/);
	assert.match(tab, /\.\.\.\(notes\.length \? \{ notes \} : \{\}\)/);
	const box = read("workers/ai-image-video/src/qc-job.mjs");
	assert.match(box, /layoutNeedsOcr\(layout\) && textOcrReady\(\)/);
	assert.match(box, /layoutIssues\(layout, t, question, ocr\)/);
	assert.match(box, /\.\.\.\(notes\.length \? \{ notes \} : \{\}\)/);
});

// ── b) one face, once, without a gender ──────────────────────────────────

test("the nudity verdict lists no faces and no gender: the classifier gives one frame score", async () => {
	// NudeNet (replaced by Marqo NSFW) listed one male speaker as FACE_FEMALE
	// eight to ten times. The classifier reports only the frame's NSFW score.
	const app = mapNsfwScore(0.12);
	const box = boxNudenet.mapNsfwScore(0.12);
	assert.deepEqual(box, app);
	assert.deepEqual(app.detections, [{ label: "NSFW", score: 0.12 }]);
	assert.equal(app.hasFace, false);
	assert.ok(!/FACE/.test(JSON.stringify(app)), "no face labels in the verdict");
	const fail = mapNsfwScore(0.93);
	assert.equal(fail.pass, false);
	assert.deepEqual(fail.issues, ["NSFW (0.93)"], "one issue per frame");
});

// ── c) a cached picture model is read, not downloaded ────────────────────

test("the wllama worker labels a cache hit and downloads a model once across realms", () => {
	const worker = read("public/wllama/llm-worker.js");
	assert.match(worker, /let cached = await isModelCached\(modelUrl, mmprojUrl\)/);
	assert.match(worker, /cached \? `Loading from this browser's cache: \$\{totalMb\} MB` : `Downloading: \$\{mb\} \/ \$\{totalMb\} MB`/);
	assert.match(worker, /await withModelLock\(modelUrl, async \(\) => \{/);
	assert.match(worker, /locks\.request\(`wllama-model:\$\{modelUrl\}`, fn\)/);
	assert.match(worker, /models\.some\(\(m\) => m\.url === modelUrl/);
});

test("the backend asks for persistent storage before the worker writes the weights", async () => {
	const src = read("lib/llm/backends/wllama-backend.ts");
	assert.match(src, /void requestPersistentStorage\(\);/);
	const { requestPersistentStorage } = await import("../lib/llm/backends/wllama-backend");
	// Node has no navigator.storage: false, never a throw.
	assert.equal(await requestPersistentStorage(), false);
});

test("the unit chain runs this file", () => {
	assert.match(read("package.json"), /tsx --test test\/qc-false-positives\.test\.ts/);
});
