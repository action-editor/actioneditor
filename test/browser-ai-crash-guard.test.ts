/**
 * Crash detection (lib/browser-ai/crash-guard.ts): a reload with live load
 * breadcrumbs and no pagehide marker is a renderer crash; everything else is
 * the user. Plus the cooldown list.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	type LoadCrumb,
	assessCrash,
	pruneBlocked,
} from "../lib/browser-ai/crash-guard";
import { GB } from "../lib/browser-ai/types";

const llm: LoadCrumb = {
	family: "llm",
	variant: "qwen3.5-4b",
	bytes: 3 * GB,
	startedAt: 1000,
	phase: "loading",
};
const kokoro: LoadCrumb = {
	family: "kokoro",
	variant: null,
	bytes: 350e6,
	startedAt: 500,
	phase: "ready",
};

test("reload with a live breadcrumb and no pagehide is a crash; the loading family is the suspect", () => {
	const a = assessCrash({
		crumbs: [kokoro, llm],
		pagehideAt: null,
		navigationType: "reload",
	});
	assert.equal(a.crashed, true);
	assert.equal(a.suspect?.family, "llm");
	assert.equal(a.residentBytes, 3 * GB + 350e6);
});

test("with nothing loading, the largest resident family is the suspect", () => {
	const a = assessCrash({
		crumbs: [kokoro, { ...llm, phase: "ready" }],
		pagehideAt: null,
		navigationType: "reload",
	});
	assert.equal(a.suspect?.family, "llm");
});

test("a user reload (pagehide fired after every load started) is not a crash", () => {
	const a = assessCrash({
		crumbs: [kokoro, llm],
		pagehideAt: 2000,
		navigationType: "reload",
	});
	assert.equal(a.crashed, false);
	assert.equal(a.suspect, null);
});

test("a fresh navigation or an empty breadcrumb list is never a crash", () => {
	assert.equal(
		assessCrash({ crumbs: [llm], pagehideAt: null, navigationType: "navigate" })
			.crashed,
		false,
	);
	assert.equal(
		assessCrash({ crumbs: [], pagehideAt: null, navigationType: "reload" })
			.crashed,
		false,
	);
	assert.equal(
		assessCrash({ crumbs: [llm], pagehideAt: null, navigationType: null })
			.crashed,
		false,
	);
});

test("a load that started after the pagehide marker still counts (stale marker from an earlier leave)", () => {
	const a = assessCrash({
		crumbs: [{ ...llm, startedAt: 5000 }],
		pagehideAt: 2000,
		navigationType: "reload",
	});
	assert.equal(a.crashed, true);
});

test("blocked list prunes expired entries", () => {
	const map = { "llm:qwen3.5-4b": 2000, "whisper:": 500, "chatterbox:": 1000 };
	assert.deepEqual(pruneBlocked(map, 1000), { "llm:qwen3.5-4b": 2000 });
});
