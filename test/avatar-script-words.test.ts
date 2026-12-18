/**
 * ~2.5 words/sec: Wan 12 words / 5s.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	assertScriptWordCap,
	countScriptWords,
	maxScriptWords,
	SCRIPT_WORDS_PER_SEC,
	splitScriptForScenes,
	WAN_MOTION_SEC,
	WORDS_PER_SCENE,
} from "../lib/avatar/script-words";

test("word caps are floor(sec * 2.5)", () => {
	assert.equal(SCRIPT_WORDS_PER_SEC, 2.5);
	assert.equal(WAN_MOTION_SEC, 5);
	assert.equal(maxScriptWords(WAN_MOTION_SEC), 12);
	assert.equal(WORDS_PER_SCENE, 12);
});

test("splitScriptForScenes cuts at 12 words and prefers a sentence end", () => {
	assert.deepEqual(splitScriptForScenes(""), []);
	assert.deepEqual(splitScriptForScenes("one two"), ["one two"]);
	const thirteen =
		"one two three four five six seven eight nine ten eleven twelve thirteen";
	assert.deepEqual(splitScriptForScenes(thirteen), [
		"one two three four five six seven eight nine ten eleven twelve",
		"thirteen",
	]);
	assert.deepEqual(
		splitScriptForScenes(
			"Hello there friend. How are you doing today my pal extra words now",
		),
		["Hello there friend.", "How are you doing today my pal extra words now"],
	);
});

test("countScriptWords splits on whitespace", () => {
	assert.equal(countScriptWords("one two three"), 3);
	assert.equal(countScriptWords("  padded   words  "), 2);
	assert.equal(countScriptWords(""), 0);
	assert.equal(countScriptWords(null), 0);
});

test("assertScriptWordCap rejects over the cap", () => {
	const wan12 = "one two three four five six seven eight nine ten eleven twelve";
	assert.equal(countScriptWords(wan12), 12);
	assert.doesNotThrow(() => assertScriptWordCap(wan12, WAN_MOTION_SEC));
	assert.throws(
		() => assertScriptWordCap(`${wan12} thirteen`, WAN_MOTION_SEC),
		/13 words; max is 12/,
	);
});
