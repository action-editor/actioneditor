/**
 * Pipeline uniqueness policy against an avatar-global post ledger.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateAvatarUniqueness } from "../lib/avatar/uniqueness";

const CLIP_A = "https://cdn.example/out-a.mp4";
const CLIP_B = "https://cdn.example/out-b.mp4";
const ACCT_1 = "acct-1";
const ACCT_2 = "acct-2";

const ledger = [
	{ clipUrl: CLIP_A, socialConnectionId: ACCT_1, usedClipIds: ["src-1"] },
];

test("Off never blocks", () => {
	assert.deepEqual(
		evaluateAvatarUniqueness({
			uniqueness: "off",
			outputUrl: CLIP_A,
			destinationConnectionId: ACCT_1,
			ledger,
		}),
		{ ok: true },
	);
});

test("Strictest blocks the same URL on any account", () => {
	assert.equal(
		evaluateAvatarUniqueness({
			uniqueness: "strictest",
			outputUrl: CLIP_A,
			destinationConnectionId: ACCT_2,
			ledger,
		}).ok,
		false,
	);
	assert.equal(
		evaluateAvatarUniqueness({
			uniqueness: "strictest",
			outputUrl: CLIP_B,
			destinationConnectionId: ACCT_1,
			ledger,
		}).ok,
		true,
	);
});

test("Strict blocks only the same account", () => {
	assert.equal(
		evaluateAvatarUniqueness({
			uniqueness: "strict",
			outputUrl: CLIP_A,
			destinationConnectionId: ACCT_1,
			ledger,
		}).ok,
		false,
	);
	assert.equal(
		evaluateAvatarUniqueness({
			uniqueness: "strict",
			outputUrl: CLIP_A,
			destinationConnectionId: ACCT_2,
			ledger,
		}).ok,
		true,
	);
});

test("Generative allows a new final even if source clips were posted", () => {
	assert.equal(
		evaluateAvatarUniqueness({
			uniqueness: "generative",
			outputUrl: CLIP_B,
			destinationConnectionId: ACCT_1,
			ledger,
		}).ok,
		true,
	);
	assert.equal(
		evaluateAvatarUniqueness({
			uniqueness: "generative",
			outputUrl: CLIP_A,
			destinationConnectionId: ACCT_2,
			ledger,
		}).ok,
		false,
	);
});
