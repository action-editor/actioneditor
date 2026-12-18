/**
 * Figures in titles checked against the clip (QA 2026-11-09): "40% Monthly
 * Returns" over a speaker who says forty percent a year, and "90M users" over
 * footage that says 75M ARR.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	checkTitleFigures,
	extractFigures,
	groundTitle,
	spokenNumbersToDigits,
	stripFigures,
} from "../lib/clip/title-figures";
import { groundBeatPick, type CandidatesByBeat } from "../lib/ai-director/beat-board";
import type { ClipSpec } from "../lib/clip/clip-spec";

const IGOR =
	"people ask about the forty percent. Now, to be clear, these are annual yields, forty percent a year, paid out monthly in stablecoins";

test("spoken numbers are read as digits", () => {
	assert.equal(spokenNumbersToDigits("we got forty percent a year"), "we got 40 percent a year");
	assert.equal(spokenNumbersToDigits("one point five million users"), "1500000 users");
	assert.equal(spokenNumbersToDigits("two hundred and fifty thousand dollars"), "250000 dollars");
	assert.equal(spokenNumbersToDigits("forty-two times"), "42 times");
});

test("figures carry their unit, scale and the nearest period", () => {
	const [f] = extractFigures("40% Monthly Returns");
	assert.equal(f.unit, "percent");
	assert.equal(f.value, 40);
	assert.equal(f.period, "month");
	assert.equal(extractFigures("90M users")[0].value, 90e6);
	assert.equal(extractFigures("$5K a week")[0].unit, "money");
	assert.equal(extractFigures("3x faster")[0].unit, "multiple");
	// "a year" is nearer the figure than "monthly".
	assert.equal(extractFigures("40 percent a year, paid out monthly")[0].period, "year");
});

test("the Igor title is misstated; the clip's own period passes", () => {
	const bad = checkTitleFigures("40% Monthly Returns? Here's The Proof", IGOR);
	assert.equal(bad.ok, false);
	assert.equal(bad.problems[0].kind, "misstated");
	assert.match(bad.problems[0].clipSays ?? "", /40 percent a year/);
	assert.equal(checkTitleFigures("40% A Year, Paid Monthly: The Proof", IGOR).ok, true);
	assert.equal(checkTitleFigures("40% Yields, Explained", IGOR).ok, true, "no period to disagree with");
});

test("a figure said and then corrected to another period is misstated (the real Igor clip)", () => {
	const clip =
		"so if you're potentially interested in earning 10%, 20%, even 40 % per month, I mean this is exactly what I'm going to show you in this training. You can see here, you know, these are the kinds of returns and those are annual percentage yields, those are returns per year on your money";
	const r = checkTitleFigures("40% Monthly Returns? Here's The Proof", clip);
	assert.equal(r.problems[0]?.kind, "misstated");
	assert.match(r.problems[0]?.clipSays ?? "", /annual percentage yields/);
	// Said once with no correction: the speaker's own words pass.
	assert.equal(checkTitleFigures("40% Monthly Returns", "we earned 40 % per month last year on this pool").ok, true);
});

test("a figure the clip never says is ungrounded", () => {
	const r = checkTitleFigures("90M Users and Counting", "we just crossed seventy five million in ARR this quarter");
	assert.deepEqual(r.problems, [{ figure: "90M", kind: "ungrounded" }]);
	assert.equal(checkTitleFigures("$75M ARR This Quarter", "we just crossed seventy five million in ARR this quarter").ok, true);
});

test("true figures pass however they are spoken", () => {
	assert.equal(checkTitleFigures("$5K In One Week", "I made five thousand dollars in one week").ok, true);
	assert.equal(checkTitleFigures("3x Faster Deploys", "it is three times faster").ok, true);
	assert.equal(checkTitleFigures("1.5M Downloads", "one point five million downloads").ok, true);
	assert.equal(checkTitleFigures("Almost 40% Off", "thirty nine percent off").ok, true, "within 5 %");
	assert.equal(checkTitleFigures("10,000 Users In A Month", "we hit 10,000 users").ok, true);
});

test("small counts and years are not checked", () => {
	assert.equal(checkTitleFigures("3 Ways To Pick A Pool", "here is how I pick").ok, true);
	assert.equal(checkTitleFigures("Top 5 Mistakes", "the mistakes I see").ok, true);
	assert.equal(checkTitleFigures("Crypto In 2025", "next year in crypto").ok, true);
	assert.equal(checkTitleFigures("No Numbers Here", "").ok, true);
});

test("stripFigures takes out the figure and its period", () => {
	assert.equal(stripFigures("40% Monthly Returns? Here's The Proof", [{ figure: "40%", kind: "misstated" }]), "Returns? Here's The Proof");
	assert.equal(stripFigures("Why 90M Users Switched", [{ figure: "90M", kind: "ungrounded" }]), "Why Users Switched");
});

test("groundTitle: no call when the title passes", async () => {
	let asked = 0;
	const r = await groundTitle("40% A Year: The Proof", IGOR, async () => {
		asked += 1;
		return "";
	});
	assert.equal(r.outcome, "ok");
	assert.equal(asked, 0);
});

test("groundTitle: a failing title is rewritten with what the clip says", async () => {
	const prompts: string[] = [];
	const r = await groundTitle("40% Monthly Returns? Here's The Proof", IGOR, async (p) => {
		prompts.push(p);
		return "\"40% A Year, Paid Monthly: The Proof\"";
	});
	assert.equal(r.outcome, "rewritten");
	assert.equal(r.title, "40% A Year, Paid Monthly: The Proof");
	assert.equal(prompts.length, 1);
	assert.match(prompts[0], /40 percent a year/);
});

test("groundTitle: two failed rewrites, then the figure comes out of the original", async () => {
	const prompts: string[] = [];
	const r = await groundTitle("40% Monthly Returns? Here's The Proof", IGOR, async (p) => {
		prompts.push(p);
		return "40% Monthly Gains";
	});
	assert.equal(prompts.length, 2);
	assert.match(prompts[1], /no numbers/);
	assert.equal(r.outcome, "stripped");
	assert.equal(r.title, "Returns? Here's The Proof");
});

test("groundTitle: a pause from the model reaches the caller", async () => {
	const pause = Object.assign(new Error("paused"), { name: "LlmPause" });
	await assert.rejects(
		groundTitle("40% Monthly Returns", IGOR, async () => {
			throw pause;
		}),
		/paused/,
	);
});

test("the Director's hook keeps only figures the picked moments say", () => {
	const spec = {
		beats: [{ id: "hook", label: "Hook", startSec: 0, endSec: 3 }],
		brandTerms: [],
		banned: { topics: [], phrases: [] },
		hookSubjects: [],
	} as unknown as ClipSpec;
	const candidates = {
		hook: [{ id: 1, source: 0, fromSec: 0, toSec: 5, why: "", excerpt: IGOR }],
	} as unknown as CandidatesByBeat;
	const picks = [{ beat: "hook", candidate: 1 }];
	const fixed = groundBeatPick({ picks, hook: "40% Monthly, Guaranteed Proof", caption: "40% a year, paid monthly." }, spec, candidates);
	assert.equal(fixed.hook, "Guaranteed Proof");
	assert.equal(fixed.caption, "40% a year, paid monthly.");
	const short = groundBeatPick({ picks, hook: "40% Monthly", caption: "" }, spec, candidates);
	assert.equal(short.hook, "people ask about the forty percent. Now,");
});

test("clip ideas and social titles run the check", () => {
	const detect = readFileSync(new URL("../lib/clip/segment-detection-llm.ts", import.meta.url), "utf8");
	assert.equal((detect.match(/await groundClipTitles\(/g) ?? []).length, 2, "both model-path exits");
	const social = readFileSync(new URL("../lib/social/meta-llm.ts", import.meta.url), "utf8");
	assert.match(social, /checkTitleFigures\(cleaned, figureGround\)/);
	const board = readFileSync(new URL("../lib/ai-director/brand-clip-board.ts", import.meta.url), "utf8");
	assert.match(board, /pick = groundBeatPick\(guarded\.pick, spec, candidates\)/);
});
