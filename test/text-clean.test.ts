import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanLlmText, splitIntoChunks } from "../lib/video-template/text-clean";

/**
 * cleanLlmText drops what a model adds around the copy it was asked for (an
 * opener, Markdown), and must leave the copy itself alone.
 */

test("an opener that runs up to a colon is removed whole", () => {
	assert.equal(cleanLlmText("Sure, here is your caption: Three ways to save time"), "Three ways to save time");
	assert.equal(cleanLlmText("Certainly! Here are the points: Save time"), "Save time");
	assert.equal(cleanLlmText("Here is the summary you asked for: Save time"), "Save time");
	assert.equal(cleanLlmText("Below is the outline:\nSave time"), "Save time");
});

test("the same words with no colon are copy, and stay", () => {
	assert.equal(cleanLlmText("The following week we shipped it."), "The following week we shipped it.");
	assert.equal(cleanLlmText("This slide deck took a week."), "This slide deck took a week.");
	assert.equal(cleanLlmText("Below is where the river starts."), "Below is where the river starts.");
	// A colon inside a time does not end an opener.
	assert.equal(cleanLlmText("Here is the plan for 10:30 tomorrow"), "Here is the plan for 10:30 tomorrow");
});

test("an AI disclaimer is still removed", () => {
	assert.equal(cleanLlmText("Save time. As an AI language model I cannot say more."), "Save time.");
});

test("_, # and > inside ordinary text stay", () => {
	assert.equal(
		cleanLlmText("Use snake_case names and the #1 tip: a > b"),
		"Use snake_case names and the #1 tip: a > b",
	);
	assert.equal(cleanLlmText("5 * 3 is 15"), "5 * 3 is 15");
});

test("Markdown is removed where it is Markdown", () => {
	assert.equal(cleanLlmText("**bold** and _italic_"), "bold and italic");
	assert.equal(cleanLlmText("__bold__ and *italic*"), "bold and italic");
	assert.equal(cleanLlmText("# Heading"), "Heading");
	assert.equal(cleanLlmText("Intro\n## Second heading\n> a quoted line"), "Intro\nSecond heading\na quoted line");
	assert.equal(cleanLlmText("Run `pnpm dev` first"), "Run pnpm dev first");
	assert.equal(cleanLlmText("* one\n- two\n1. three"), "one\ntwo\nthree");
	assert.equal(cleanLlmText("**Unfinished bold"), "Unfinished bold");
	assert.equal(cleanLlmText("***Both***, **over\na line** and これは**重要**です"), "Both, over\na line and これは重要です");
	// A mark inside a word, a handle, a tag or an address is part of it.
	for (const kept of ["f**k", "@_ana_ and @__bo__", "#_x_", "https://a.com/_b_/", "2 * 3 * 4"]) assert.equal(cleanLlmText(kept), kept);
});

test("splitIntoChunks does not cut a number at its decimal point", () => {
	const chunks = splitIntoChunks(
		"Word Word Word Word Word Word Word Word Word Word Word Word costs 3.14 dollars and more more more more more more",
		70,
	);
	assert.ok(chunks.length > 1);
	for (const chunk of chunks) {
		assert.ok(chunk.length <= 70, chunk);
		assert.ok(!chunk.endsWith("3."), chunk);
		assert.ok(!chunk.startsWith("14"), chunk);
	}
	assert.ok(chunks.join(" ").includes("3.14"));
});

test("splitIntoChunks still breaks at the end of a sentence", () => {
	assert.deepEqual(splitIntoChunks("One short sentence here. Then a second sentence follows it.", 40), [
		"One short sentence here.",
		"Then a second sentence follows it.",
	]);
});
