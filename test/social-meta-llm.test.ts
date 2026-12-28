import assert from "node:assert/strict";
import test from "node:test";
import { runWithLlmComplete } from "../lib/llm/complete-slot";
import {
	cleanFieldOutput,
	generatePlatformFields,
	generateSocialMeta,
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

test("the model is told a video's title, and never the row it was made from", async () => {
	const asked = async (clipTitle: string) => {
		const prompts: string[] = [];
		const meta = await runWithLlmComplete(
			async (prompt) => {
				prompts.push(prompt);
				return "Strangers settle the coffee argument";
			},
			8192,
			() => generateSocialMeta({ transcript: "So where do you get your coffee? The corner place, always the corner place.", durationSec: 12, clipTitle, targetPlatforms: ["tiktok", "youtube"] }),
		);
		assert.equal(meta.platforms[0].title, "Strangers settle the coffee argument");
		assert.ok(prompts.length > 4, "every field is asked for");
		return prompts.join("\n");
	};
	assert.doesNotMatch(await asked("row 1 · 9:16"), /row 1|Clip title/i);
	assert.match(await asked("Downtown street conversation · 9:16"), /Clip title: "Downtown street conversation"\. /);
});

test("a length range no attempt reaches still leaves the closest text, and never empties the title", async () => {
	const write = async (aiSettings: Record<string, number>, answers: string[]) => {
		const asked = { title: 0, description: 0 };
		const meta = await runWithLlmComplete(
			async (prompt) => {
				if (/video title/.test(prompt)) {
					asked.title++;
					return "Why bitter coffee was ground too early";
				}
				if (!/video description/.test(prompt)) return "coffee";
				return answers[Math.min(asked.description++, answers.length - 1)];
			},
			8192,
			() => generatePlatformFields({ transcript: "Your coffee tastes bitter because it is ground too early.", durationSec: 12, aiSettings }, "facebook"),
		);
		return { ...meta, asked };
	};
	// A short video cannot fill 400 characters without making things up.
	const short = await write({ minChars: 400 }, ["Ground too early.", "Bitter coffee is coffee that was ground too early.", "Bitter? Ground too early."]);
	assert.equal(short.description, "Bitter coffee is coffee that was ground too early.");
	assert.equal(short.asked.description, 5);
	assert.equal(short.title, "Why bitter coffee was ground too early");
	assert.equal(short.asked.title, 1);
	// One that lands in the range is taken at once.
	const fits = await write({ minChars: 20 }, ["Too short.", "Bitter coffee is coffee that was ground too early."]);
	assert.equal(fits.description, "Bitter coffee is coffee that was ground too early.");
	assert.equal(fits.asked.description, 2);
	// Too long every time: the nearest one, up to its last whole sentence or line.
	const long = await write({ maxChars: 60 }, ["Your coffee is bitter. It was ground far too early in the day, hours before the cup was even on the table.", "Your coffee is bitter!\nGround too early ☕\nGrind it right before you brew it, and weigh it."]);
	assert.equal(long.description, "Your coffee is bitter!\nGround too early ☕");
});

test("text that could not be written is left empty, not made of the required text alone", async () => {
	const rule = { id: "r1", scopeMode: "platform" as const, platform: "facebook", position: "append" as const };
	const write = (description: string, mode?: "replace") =>
		runWithLlmComplete(
			async (prompt) => (/video description/.test(prompt) ? description : "Coffee"),
			8192,
			() =>
				generatePlatformFields(
					{
						transcript: "Your coffee tastes bitter because it is ground too early.",
						durationSec: 12,
						requiredTextRules: [{ ...rule, field: "description", text: "Paid partnership.", ...(mode ? { mode } : {}) }],
					},
					"facebook",
				),
		);
	assert.equal((await write("")).description, "");
	assert.match((await write("Grind it later.")).description, /^Grind it later\.\s+Paid partnership\.$/);
	assert.equal((await write("", "replace")).description, "Paid partnership.", "a rule that is the whole text still is");
});
