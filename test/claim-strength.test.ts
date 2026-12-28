/**
 * Claim strength (QA 2026-11-09): a pipeline setting, 1 to 5, for how strongly
 * clip titles, hooks and social copy put things. 3 has no tone line. Every level
 * carries the rule against added claims (2026-12-27).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	CLAIM_STRENGTH_DEFAULT,
	claimStrengthDirective,
	claimStrengthDirectiveFromAgent,
	FACTS_GIVEN,
	normalizeClaimStrength,
	toneOnly,
	withFactsGiven,
} from "../lib/pipeline/agent/claim-strength";
import { normalizePipelineAgent } from "../lib/pipeline/agent/settings";
import { buildClipPickPrompt, buildClipScorePrompt } from "../lib/ai-director/clip-board";
import { buildBeatPickPrompt } from "../lib/ai-director/beat-board";
import { PIPELINE_SETTING_ALLOWLIST } from "../lib/ai-director/pipeline-settings-schema";
import {
	buildClipDesignPrompt,
	buildQuotePrompt,
	detectSegmentsLLM,
	planVisionClipsLLM,
} from "../lib/clip/segment-detection-llm";
import type { SttWord } from "../lib/clip/segment-detection";
import { type LlmCompleteOpts, runWithLlmComplete } from "../lib/llm/complete-slot";
import { generatePlatformFields } from "../lib/social/meta-llm";

test("claim strength normalizes to 1–5 with 3 as the default", () => {
	assert.equal(CLAIM_STRENGTH_DEFAULT, 3);
	assert.equal(normalizeClaimStrength(undefined), 3);
	assert.equal(normalizeClaimStrength("junk"), 3);
	assert.equal(normalizeClaimStrength("1"), 1);
	assert.equal(normalizeClaimStrength(0), 1);
	assert.equal(normalizeClaimStrength(9), 5);
	assert.equal(normalizeClaimStrength(4.4), 4);
});

test("3 has no tone line; every other level has its own", () => {
	assert.equal(claimStrengthDirective(3), FACTS_GIVEN);
	assert.equal(claimStrengthDirectiveFromAgent({}), FACTS_GIVEN);
	assert.equal(claimStrengthDirectiveFromAgent(null), FACTS_GIVEN);
	const lines = [1, 2, 4, 5].map((n) => claimStrengthDirective(n));
	assert.equal(new Set(lines).size, 4);
	assert.match(lines[0], /promised result/);
	assert.match(lines[0], /no emoji/);
	assert.match(lines[3], /boldest/);
	for (const line of lines) assert.match(line, /true|says|speaker/);
	assert.equal(claimStrengthDirectiveFromAgent({ claimStrength: 1 }), lines[0]);
});

test("every level says once that the copy adds no claims of its own", () => {
	for (const n of [1, 2, 3, 4, 5]) {
		const line = claimStrengthDirective(n);
		assert.equal(line.split(FACTS_GIVEN).length, 2, `level ${n}`);
		assert.equal(withFactsGiven(line), line);
		assert.ok(!toneOnly(line).includes(FACTS_GIVEN));
	}
	assert.equal(withFactsGiven(undefined), FACTS_GIVEN);
	assert.equal(toneOnly(claimStrengthDirective(3)), "");
	assert.match(toneOnly(claimStrengthDirective(1)), /^TONE .*no emoji\.$/);
	// A list of what to leave out made a 4B model write those very things.
	assert.doesNotMatch(FACTS_GIVEN, /price|number|figure|free|promise|guarantee|benefit|"/i);
	assert.ok(FACTS_GIVEN.length < 90);
});

test("the pipeline agent keeps claimStrength and defaults it to 3", () => {
	assert.equal(normalizePipelineAgent({}).claimStrength, 3);
	assert.equal(normalizePipelineAgent({ claimStrength: 5 }).claimStrength, 5);
	assert.equal(normalizePipelineAgent({ claimStrength: "2" }).claimStrength, 2);
	assert.ok(PIPELINE_SETTING_ALLOWLIST["agent.claimStrength"]);
});

test("clip pick and score prompts carry the line", () => {
	const window: Parameters<typeof buildClipPickPrompt>[0]["window"] = {
		lines: [{ index: 1, start: 0, end: 4, text: "We made forty percent a month.", startWordIdx: 0, endWordIdx: 6 }],
		first: 0,
		last: 0,
	};
	const base = { window, minSec: 15, maxSec: 60, maxClips: 3 };
	const careful = claimStrengthDirective(1);
	assert.equal(buildClipPickPrompt({ ...base, claimTone: "" }), buildClipPickPrompt(base));
	assert.ok(buildClipPickPrompt({ ...base, claimTone: careful }).includes(careful));
	const score = { text: "We made forty percent a month.", durationSec: 30 };
	assert.equal(buildClipScorePrompt({ ...score, claimTone: "" }), buildClipScorePrompt(score));
	assert.ok(buildClipScorePrompt({ ...score, claimTone: careful }).includes(careful));
});

test("a clip search asks for titles without added claims, with or without a pipeline", async () => {
	const words: SttWord[] = Array.from({ length: 60 }, (_, i) => ({ text: i % 10 === 9 ? `word${i}.` : `word${i}`, start: i, end: i + 0.9 }));
	const prompts: string[] = [];
	const complete = async (prompt: string, opts?: LlmCompleteOpts): Promise<string> => {
		prompts.push(prompt);
		const schema = opts?.schema as { properties?: Record<string, unknown> } | undefined;
		if (schema?.properties?.clips) return JSON.stringify({ clips: [{ fromLine: 1, toLine: 3, hook: "h", title: "Words in a row" }] });
		return JSON.stringify({ title: "Words in a row", reason: "", hook_quality: 7, completeness: 7, engagement: 7, suggested_platform: "all" });
	};
	await runWithLlmComplete(complete, 8192, () => detectSegmentsLLM(words, { minDurationSec: 8, maxDurationSec: 90, maxSegments: 1, runQualityPipeline: false }));
	assert.ok(prompts.length >= 2);
	for (const prompt of prompts) assert.equal(prompt.split(FACTS_GIVEN).length, 2, prompt.slice(0, 60));

	// A video without speech: its titles come from what is on screen.
	prompts.length = 0;
	const frames = [{ t: 0, description: "a kettle" }, { t: 12, description: "a cup of coffee" }];
	await runWithLlmComplete(complete, 8192, () => planVisionClipsLLM(frames, { maxSegments: 1 }));
	assert.ok(prompts.some((prompt) => prompt.includes("TITLE:") && prompt.includes(FACTS_GIVEN)));

	// Choosing moments writes nothing: at 3 those prompts stay as they were.
	const moments = (tone?: string) => [
		buildClipDesignPrompt(words, 8, 90, 3, undefined, undefined, undefined, undefined, tone),
		buildQuotePrompt(words, 8, 90, 3, undefined, undefined, undefined, undefined, undefined, tone),
	];
	assert.deepEqual(moments(claimStrengthDirective(3)), moments());
	const bold = claimStrengthDirective(5);
	for (const prompt of [...moments(), ...moments(bold)]) assert.ok(!prompt.includes(FACTS_GIVEN));
	for (const prompt of moments(bold)) assert.ok(prompt.includes(toneOnly(bold)));
});

test("the Director's beat pick prompt carries the line", () => {
	const spec = {
		beats: [{ id: "hook", label: "Hook", startSec: 0, endSec: 3 }],
		brandTerms: [],
		banned: { topics: [], phrases: [] },
		hookSubjects: [],
	} as unknown as Parameters<typeof buildBeatPickPrompt>[0];
	const bold = claimStrengthDirective(5);
	assert.ok(!buildBeatPickPrompt(spec, {}, []).includes("TONE"));
	assert.ok(buildBeatPickPrompt(spec, {}, [], bold).includes(bold));
});

test("every post text is told to add no claims, whoever asks for it", async () => {
	const asked = async (claimTone?: string) => {
		const prompts: Record<string, string> = {};
		await runWithLlmComplete(
			async (prompt) => {
				const field = /List \d+ hashtags/.test(prompt) ? "tags" : /call-to-action/.test(prompt) ? "cta" : /category ID/.test(prompt) ? "category" : /YouTube video title/.test(prompt) ? "youtube_title" : /YouTube video description/.test(prompt) ? "youtube_description" : /Pinterest pin title/.test(prompt) ? "pinterest_title" : / title\. /.test(prompt) ? "title" : "description";
				prompts[field] = prompt;
				return field === "category" ? "27" : "We grind the beans right before we brew";
			},
			8192,
			async () => {
				for (const platform of ["youtube", "pinterest"])
					await generatePlatformFields({ transcript: "We grind the beans right before we brew.", claimTone } as Parameters<typeof generatePlatformFields>[0], platform);
			},
		);
		return prompts;
	};
	// The review card and the export window pass no line of their own.
	const plain = await asked();
	for (const field of ["title", "description", "youtube_title", "youtube_description", "pinterest_title", "cta"])
		assert.equal(plain[field].split(FACTS_GIVEN).length, 2, field);
	for (const field of ["tags", "category"]) assert.ok(!plain[field].includes(FACTS_GIVEN), field);
	// A tone is for titles and descriptions; the call to action gets only the rule.
	const careful = claimStrengthDirective(1);
	const toned = await asked(careful);
	for (const field of ["title", "description", "youtube_title", "youtube_description", "pinterest_title"]) assert.ok(toned[field].includes(careful), field);
	for (const field of ["tags", "category", "cta"]) assert.ok(!toned[field].includes("TONE"), field);
	assert.equal(toned.cta, plain.cta);
	// Copy from an older page can still arrive with a tone and no rule.
	const older = await asked(toneOnly(careful));
	assert.deepEqual(older, toned);
});
