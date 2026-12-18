/**
 * Claim strength (QA 2026-11-09): a pipeline setting, 1 to 5, for how strongly
 * clip titles, hooks and social copy put things. 3 adds nothing to a prompt.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	CLAIM_STRENGTH_DEFAULT,
	claimStrengthDirective,
	claimStrengthDirectiveFromAgent,
	normalizeClaimStrength,
} from "../lib/pipeline/agent/claim-strength";
import { normalizePipelineAgent } from "../lib/pipeline/agent/settings";
import { buildClipPickPrompt, buildClipScorePrompt } from "../lib/ai-director/clip-board";
import { buildBeatPickPrompt } from "../lib/ai-director/beat-board";
import { PIPELINE_SETTING_ALLOWLIST } from "../lib/ai-director/pipeline-settings-schema";

test("claim strength normalizes to 1–5 with 3 as the default", () => {
	assert.equal(CLAIM_STRENGTH_DEFAULT, 3);
	assert.equal(normalizeClaimStrength(undefined), 3);
	assert.equal(normalizeClaimStrength("junk"), 3);
	assert.equal(normalizeClaimStrength("1"), 1);
	assert.equal(normalizeClaimStrength(0), 1);
	assert.equal(normalizeClaimStrength(9), 5);
	assert.equal(normalizeClaimStrength(4.4), 4);
});

test("3 adds nothing; every other level has its own line", () => {
	assert.equal(claimStrengthDirective(3), "");
	assert.equal(claimStrengthDirectiveFromAgent({}), "");
	assert.equal(claimStrengthDirectiveFromAgent(null), "");
	const lines = [1, 2, 4, 5].map((n) => claimStrengthDirective(n));
	assert.equal(new Set(lines).size, 4);
	assert.match(lines[0], /promised result/);
	assert.match(lines[0], /no emoji/);
	assert.match(lines[3], /boldest/);
	for (const line of lines) assert.match(line, /true|says|speaker/);
	assert.equal(claimStrengthDirectiveFromAgent({ claimStrength: 1 }), lines[0]);
});

test("the pipeline agent keeps claimStrength and defaults it to 3", () => {
	assert.equal(normalizePipelineAgent({}).claimStrength, 3);
	assert.equal(normalizePipelineAgent({ claimStrength: 5 }).claimStrength, 5);
	assert.equal(normalizePipelineAgent({ claimStrength: "2" }).claimStrength, 2);
	assert.ok(PIPELINE_SETTING_ALLOWLIST["agent.claimStrength"]);
});

test("clip pick and score prompts carry the line, and are unchanged at 3", () => {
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

test("social copy puts the line on titles and descriptions, not tags", () => {
	const src = readFileSync(new URL("../lib/social/meta-llm.ts", import.meta.url), "utf8");
	const tagsLine = src.split("\n").find((l) => l.trim().startsWith("tags: `List"));
	assert.ok(tagsLine && !tagsLine.includes("claimLine"));
	for (const field of ["title:", "description:", "youtube_title:", "youtube_description:", "pinterest_title:"]) {
		const line = src.split("\n").find((l) => l.trim().startsWith(`${field} \``));
		assert.ok(line?.includes("${claimLine}"), field);
	}
});
