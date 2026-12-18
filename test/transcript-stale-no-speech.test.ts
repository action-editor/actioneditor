/**
 * Transcripts saved before the no-speech guard ran on writes ("You", "You You"
 * over a music video) are read as missing, so they are transcribed again
 * instead of reused by source_transcribe, clip ideas and social copy.
 * QA 2026-11-09: campaign files Domino.mp4 (1030568c) and money.mp4 (a236dbad).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { effectiveTranscriptStatus } from "../lib/mcp/tools/transcripts";
import {
	transcriptTextIfReady,
	transcriptTextSoFar,
} from "../lib/pipeline/agent/existing-transcripts";
import {
	applyNoSpeechGuard,
	isStaleNoSpeechTranscript,
	reusableTranscriptJson,
} from "../lib/transcript/no-speech";

const w = (text: string, start: number, end: number) => ({ text, start, end });

/** The two stored rows the QA run reused (campaign_media, production). */
const DOMINO = {
	text: "You You",
	model: "Systran/faster-whisper-small.en",
	words: [w("You", 0, 11.02), w("You", 30, 39.8)],
	version: 1,
	language: "en",
	duration_sec: 39.8,
};
const MONEY = {
	text: "You",
	model: "onnx-community/whisper-small.en_timestamped",
	words: [w("You", 0, 20.58)],
	language: "en",
	duration_sec: 22.61625,
};

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("the QA rows are stale hallucinations", () => {
	assert.equal(isStaleNoSpeechTranscript(DOMINO), true);
	assert.equal(isStaleNoSpeechTranscript(MONEY), true);
	assert.equal(reusableTranscriptJson(MONEY), null);
});

test("other stored hallucinations from production are stale too", () => {
	const docs = [
		{ text: "you you you", words: [w("you", 0, 9), w("you", 10, 19), w("you", 20, 29)], duration_sec: null },
		{ text: "[BLANK_AUDIO]", words: [w("[BLANK", 0, 6.74)], duration_sec: null },
		{ text: "Thanks watching!", words: [w("Thanks", 0, 5), w("watching!", 5, 12)], duration_sec: 12.2 },
	];
	for (const doc of docs) assert.equal(isStaleNoSpeechTranscript(doc), true, doc.text);
});

test("real speech, short real phrases and flagged no-speech rows are not stale", () => {
	const speech = {
		text: "Welcome to Paris. Thank you so much.",
		words: "Welcome to Paris. Thank you so much.".split(" ").map((t, i) => w(t, i, i + 0.5)),
		duration_sec: 1160,
	};
	assert.equal(isStaleNoSpeechTranscript(speech), false);
	assert.equal(reusableTranscriptJson(speech), speech);
	// A real two-second "Thank you." clip stays.
	assert.equal(isStaleNoSpeechTranscript({ text: "Thank you.", words: [w("Thank", 0, 0.8), w("you.", 0.8, 1.6)], duration_sec: 2 }), false);
	// Saved after the guard: already the right answer, reused as no speech.
	const flagged = applyNoSpeechGuard(MONEY);
	assert.equal(flagged.noSpeech, true);
	assert.equal(isStaleNoSpeechTranscript(flagged), false);
	for (const empty of [null, undefined, "You", [], {}]) {
		assert.equal(isStaleNoSpeechTranscript(empty), false);
	}
	assert.equal(reusableTranscriptJson(null), null);
});

test("effectiveTranscriptStatus reports a stale done row as none", () => {
	assert.equal(effectiveTranscriptStatus({ transcript_status: "done", transcript_json: DOMINO }), "none");
	assert.equal(
		effectiveTranscriptStatus({
			transcript_status: "processing",
			transcript_json: MONEY,
			transcript_chunks_done: 1,
			transcript_chunks_total: 1,
		}),
		"none",
	);
	// A first chunk of a running file is left alone: the rest may be speech.
	assert.equal(
		effectiveTranscriptStatus({
			transcript_status: "processing",
			transcript_json: MONEY,
			transcript_chunks_done: 1,
			transcript_chunks_total: 4,
		}),
		"processing",
	);
	assert.equal(
		effectiveTranscriptStatus({ transcript_status: "done", transcript_json: applyNoSpeechGuard(MONEY) }),
		"done",
	);
	assert.equal(
		effectiveTranscriptStatus({
			transcript_status: "done",
			transcript_json: { text: "Hello there everyone and welcome", words: [w("Hello", 0, 1)], duration_sec: 30 },
		}),
		"done",
	);
});

test("the planner and filename reuse never pick up a stale row", () => {
	const row = { transcript_status: "done", transcript_json: DOMINO, transcript_text: "You You" };
	assert.equal(transcriptTextIfReady(row), null);
	assert.equal(transcriptTextSoFar(row), null);
	const real = { transcript_status: "done", transcript_json: { words: [w("Hello", 0, 1)] }, transcript_text: "Hello" };
	assert.equal(transcriptTextIfReady(real), "Hello");
});

test("every reuse site goes through the stale check", () => {
	const relay = src("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(
		relay,
		/isStaleNoSpeechTranscript\(found\.transcript_json\)[\s\S]{0,200}const words = entry\?\.transcript_json\?\.words;/,
	);
	const route = src("app/api/external-transcripts/route.ts");
	assert.match(route, /function reportedTranscript\(/);
	assert.match(route, /isStaleNoSpeechTranscript\(row\.transcript_json\) \? "none"/);
	assert.equal((route.match(/reportedTranscript\(row\)/g) ?? []).length, 1);
	assert.match(src("lib/clip/copy-context-db.ts"), /if \(isStaleNoSpeechTranscript\(json\)\) return \[\];/);
	assert.match(src("lib/mcp/tools/clips.ts"), /isStaleNoSpeechTranscript\(data\.transcript_json\)/);
});
