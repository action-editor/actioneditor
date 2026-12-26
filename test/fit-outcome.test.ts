import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fitOutcome } from "../lib/pipeline/fit-outcome";

const at = "2026-12-28T15:00:00.000Z";

test("a refused post is not counted as placed, and its reason is kept", () => {
	const refused = { id: "a", scheduledFor: at, ghlSynced: false, error: "Token expired" };
	assert.deepEqual(fitOutcome({ ok: false, results: [refused] }), { placed: 0, total: 1, reason: "Token expired" });
	assert.deepEqual(fitOutcome({ ok: false, results: [{ id: "b", scheduledFor: at }, refused] }), {
		placed: 1,
		total: 2,
		reason: "Token expired",
	});
});

test("a post left without a time is not placed either, though it carries no error", () => {
	assert.deepEqual(fitOutcome({ ok: true, results: [{ id: "a", scheduledFor: null }] }), { placed: 0, total: 1, reason: null });
});

test("an answer without results places nothing", () => {
	for (const body of [null, {}, { results: "no" }]) assert.deepEqual(fitOutcome(body), { placed: 0, total: 0, reason: null });
});

test("a clip picked under To review replaces the open one: the review is keyed by clip in both layouts", () => {
	const editor = readFileSync(new URL("../packages/actioneditor-editor/editor/EditorInterface.tsx", import.meta.url), "utf8");
	assert.equal(editor.match(/<GeneratedVideoReview\s+key=\{reviewItem\.id\}/g)?.length, 2);
	assert.equal(editor.match(/<GeneratedVideoReview\s/g)?.length, 2);
});
