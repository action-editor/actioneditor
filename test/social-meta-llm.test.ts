import assert from "node:assert/strict";
import test from "node:test";
import {
	cleanFieldOutput,
	isLlmPreamble,
	stripLlmPreamble,
} from "../lib/social/meta-llm";

const USER_PREAMBLE =
	"Okay, I'm ready to create a social media copy for a YouTube video. I will only use the requested content and no extra text. I will prioritize SEO and provide a professional tone.";

test("strips the in-browser readiness preamble the user saw on regen", () => {
	assert.equal(stripLlmPreamble(USER_PREAMBLE), "");
	assert.equal(cleanFieldOutput(USER_PREAMBLE, "youtube_title"), "");
	assert.equal(cleanFieldOutput(USER_PREAMBLE, "title"), "");
	assert.equal(cleanFieldOutput(USER_PREAMBLE, "description"), "");
});

test("keeps a real title after a preamble line", () => {
	const raw = `${USER_PREAMBLE}\nHow to Meal Prep in 20 Minutes`;
	assert.equal(cleanFieldOutput(raw, "youtube_title"), "How to Meal Prep in 20 Minutes");
});

test("keeps a real title that happens to start with Surefire", () => {
	assert.equal(cleanFieldOutput("Surefire Ways to Save on Groceries", "title"), "Surefire Ways to Save on Groceries");
	assert.equal(isLlmPreamble("Surefire Ways to Save on Groceries"), false);
});

test("drops Here is / Title: prefixes", () => {
	assert.equal(cleanFieldOutput('Here is the title: "Protein Tips for Beginners"', "youtube_title"), "Protein Tips for Beginners");
	assert.equal(cleanFieldOutput("Title: Protein Tips for Beginners", "title"), "Protein Tips for Beginners");
});

test("does not accept a 100-char slice of preamble as a title", () => {
	assert.equal(cleanFieldOutput(USER_PREAMBLE.slice(0, 100), "youtube_title"), "");
});
