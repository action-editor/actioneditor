/**
 * An account playlist's per-kind behaviour is a table (ACCOUNT_ITEM_KINDS in
 * lib/livestream/playlists.ts): what the functions answer is what the
 * per-kind branches answered. The expected answers were printed by the code
 * before the change (test/livestream-account-kinds.scenario.ts says how).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PLAYLIST_ITEM_KIND_IDS } from "../lib/livestream/item-kinds";
import { assertLoopValid, defaultSettings } from "../lib/livestream/settings";
import { answers } from "./livestream-account-kinds.scenario";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const EXPECTED = JSON.parse(read("test/livestream-account-kinds.expected.json")) as Record<string, unknown>;

test("every answer for an account playlist is what it was before the table", async () => {
	const now = await answers();
	assert.deepEqual(Object.keys(now).sort(), Object.keys(EXPECTED).sort());
	for (const key of Object.keys(EXPECTED)) assert.deepEqual(now[key], EXPECTED[key], key);
	assert.equal(now.storedUnchanged, true);
});

test("the scenario covers both kinds in each answer", () => {
	const kindsIn = (rows: unknown) => [...new Set((rows as Array<{ kind: string }>).map((r) => r.kind))].sort();
	for (const key of ["incoming", "list", "slots"]) assert.deepEqual(kindsIn(EXPECTED[key]), [...PLAYLIST_ITEM_KIND_IDS].sort(), key);
});

test("playlists.ts looks a kind up and does not branch on an item's kind outside the table", () => {
	const src = read("lib/livestream/playlists.ts");
	const start = src.indexOf("const ACCOUNT_ITEM_KINDS");
	const end = src.indexOf("function accountKindOf");
	assert.ok(start > 0 && end > start);
	const outside = src.slice(0, start) + src.slice(end);
	assert.doesNotMatch(outside, /\b(item|i|o|endItem)\??\.kind\s*[!=]==\s*"/);
	assert.doesNotMatch(outside, /"template_group"/);
	// Each kind has an entry, in the table's own words.
	const table = src.slice(start, end);
	for (const id of PLAYLIST_ITEM_KIND_IDS) assert.match(table, new RegExp(`\\n\\t${id}: \\{`));
});

test("the end-item message lists the kinds there are", () => {
	assert.throws(
		() => assertLoopValid({ ...defaultSettings(), loop: false, endItem: null }),
		{ message: "loop:false requires endItem (source or template_group bumper)" },
	);
});
