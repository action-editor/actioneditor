import assert from "node:assert/strict";
import { test } from "node:test";
import { validateClipScore } from "../lib/ai-director/clip-board";
import {
	capIdeas,
	dedupeOverlappingIdeas,
	distinctIdeaReasons,
	finalizeIdeaSet,
	reasonsNearlyIdentical,
} from "../lib/clip/idea-finalize";
import type { SttWord } from "../lib/clip/segment-detection";
import { detectSegmentsLLM } from "../lib/clip/segment-detection-llm";
import { runQualityPipeline } from "../lib/clip/quality-pipeline";
import { runWithLlmComplete, type LlmCompleteOpts } from "../lib/llm/complete-slot";

type Idea = { start_sec: number; end_sec: number; score: number; reason?: string; text?: string; title?: string };

const idea = (start_sec: number, end_sec: number, score: number, reason = ""): Idea => ({
	start_sec,
	end_sec,
	score,
	reason,
	text: `words ${start_sec} to ${end_sec} about this part`,
});

/** A transcript of `seconds` one-second words, each ending a sentence every 6 words. */
function transcript(seconds: number): SttWord[] {
	const words: SttWord[] = [];
	for (let i = 0; i < seconds; i++) {
		words.push({ text: (i + 1) % 6 === 0 ? `word${i}.` : `word${i}`, start: i, end: i + 0.9 });
	}
	return words;
}

test("a clip inside a longer one is the same moment: only the better stays", () => {
	const kept = dedupeOverlappingIdeas([idea(0, 90, 0.6), idea(10, 40, 0.8)]);
	assert.deepEqual(
		kept.map((k) => [k.start_sec, k.end_sec]),
		[[10, 40]],
	);
});

test("an idea reaching into two kept ideas is dropped, even when each share is small", () => {
	const kept = dedupeOverlappingIdeas([idea(0, 30, 0.9), idea(40, 70, 0.8), idea(20, 50, 0.5)]);
	assert.deepEqual(
		kept.map((k) => [k.start_sec, k.end_sec]),
		[
			[0, 30],
			[40, 70],
		],
	);
	// No kept idea overlaps two others.
	for (const a of kept) {
		const touching = kept.filter((b) => b !== a && Math.min(a.end_sec, b.end_sec) > Math.max(a.start_sec, b.start_sec));
		assert.ok(touching.length <= 1);
	}
});

test("a lower idea that would make a kept one overlap two others is dropped", () => {
	// The middle idea is best; each side touches it, but only one side may.
	const kept = dedupeOverlappingIdeas([idea(0, 30, 0.7), idea(20, 60, 0.9), idea(50, 80, 0.6)]);
	assert.deepEqual(
		kept.map((k) => [k.start_sec, k.end_sec]),
		[
			[0, 30],
			[20, 60],
		],
	);
});

test("the higher score wins whichever comes first, and the order is kept", () => {
	const kept = dedupeOverlappingIdeas([idea(0, 30, 0.4), idea(50, 80, 0.7), idea(5, 32, 0.9)]);
	assert.deepEqual(
		kept.map((k) => k.score),
		[0.7, 0.9],
	);
});

test("edge padding between neighbours is not an overlap", () => {
	const kept = dedupeOverlappingIdeas([idea(0, 30.05, 0.5), idea(29.95, 60, 0.6), idea(59.9, 90, 0.7)]);
	assert.equal(kept.length, 3);
});

test("identical and near-identical reasons: the lower-scored idea gets its own", () => {
	const ideas = [
		idea(0, 30, 0.6, "Strong hook that grabs attention immediately."),
		idea(40, 70, 0.9, "strong hook that grabs attention immediately"),
		idea(80, 110, 0.7, "A personal story with a clear payoff at the end."),
		idea(120, 150, 0.5, "A personal story with a clear payoff at the end!"),
		idea(160, 190, 0.5, ""),
		idea(200, 230, 0.4, ""),
	];
	const out = distinctIdeaReasons(ideas);
	assert.equal(out[1].reason, "strong hook that grabs attention immediately");
	assert.equal(out[2].reason, "A personal story with a clear payoff at the end.");
	assert.notEqual(out[0].reason, out[1].reason);
	assert.ok(!reasonsNearlyIdentical(out[0].reason, out[1].reason));
	assert.ok(!reasonsNearlyIdentical(out[3].reason, out[2].reason));
	assert.match(String(out[0].reason), /words 0 to 30/);
	// Empty reasons stay empty.
	assert.equal(out[4].reason, "");
	assert.equal(out[5].reason, "");
	const nonEmpty = out.map((o) => o.reason).filter(Boolean);
	assert.equal(new Set(nonEmpty).size, nonEmpty.length);
});

test("different reasons are left alone", () => {
	assert.ok(!reasonsNearlyIdentical("The founder explains the pricing mistake.", "The founder explains the hiring mistake that cost a year."));
	const ideas = [idea(0, 30, 0.5, "First reason here."), idea(40, 70, 0.5, "Second, unrelated reason.")];
	assert.deepEqual(distinctIdeaReasons(ideas), ideas);
});

test("capIdeas keeps the best in their original order; finalizeIdeaSet applies it after dedupe", () => {
	const ideas = [idea(0, 20, 0.3), idea(30, 50, 0.9), idea(60, 80, 0.5), idea(90, 110, 0.7)];
	assert.deepEqual(
		capIdeas(ideas, 2).map((i) => i.start_sec),
		[30, 90],
	);
	assert.deepEqual(
		finalizeIdeaSet([...ideas, idea(31, 49, 0.95)], { maxIdeas: 2 }).map((i) => i.start_sec),
		[90, 31],
	);
});

test("a score reply that copies the example's placeholder reason has no reason", () => {
	const score = validateClipScore({
		title: "A title",
		reason: "one sentence on why this moment works",
		hook_quality: 7,
		completeness: 8,
		engagement: 6,
		suggested_platform: "all",
	});
	assert.equal(score.reason, "");
	const real = validateClipScore({ title: "A title", reason: "It lands the punchline in ten seconds.", hook_quality: 7, completeness: 8, engagement: 6, suggested_platform: "all" });
	assert.equal(real.reason, "It lands the punchline in ten seconds.");
});

test("a long clip's split sub-clips do not inherit the parent's reason", async () => {
	const words = transcript(120);
	const parent = {
		start_sec: 0,
		end_sec: 89.9,
		text: words.slice(0, 90).map((w) => w.text).join(" "),
		score: 0.8,
		word_count: 90,
		startWordIdx: 0,
		endWordIdx: 90,
		title: "Parent",
		reason: "The parent clip's one reason.",
	};
	const run = (answer: string) =>
		runWithLlmComplete(
			async () => answer,
			8192,
			() =>
				runQualityPipeline(words, [parent], {
					skipPasses: ["boundaries", "filler", "coherence", "hook", "references"],
				}),
		);

	const withReasons = await run(
		"START:0 END:45 TITLE:The first half REASON:It sets up the problem in plain words.\nSTART:45 END:90 TITLE:The second half REASON:It pays off with the fix.",
	);
	assert.equal(withReasons.length, 2);
	const reasons = withReasons.map((s) => (s as unknown as { reason: string }).reason);
	assert.deepEqual(reasons, ["It sets up the problem in plain words.", "It pays off with the fix."]);
	assert.deepEqual(
		withReasons.map((s) => s.title),
		["The first half", "The second half"],
	);

	// No REASON in the reply: each sub-clip's reason comes from its own words.
	const without = await run("START:0 END:45 TITLE:The first half\nSTART:45 END:90 TITLE:The second half");
	const own = without.map((s) => (s as unknown as { reason: string }).reason);
	assert.equal(own.length, 2);
	assert.notEqual(own[0], own[1]);
	assert.ok(own.every((r) => r && r !== parent.reason));
});

test("detectSegmentsLLM on the language box: overlapping picks and one shared reason come back apart", async () => {
	const words = transcript(400);
	const complete = async (_prompt: string, opts?: LlmCompleteOpts): Promise<string> => {
		const schema = opts?.schema as { properties?: Record<string, unknown> } | undefined;
		if (schema?.properties?.clips) {
			// Three apart clips (lines run 6 s), then one reaching into two of them
			// and one holding the first.
			const first = (
				schema.properties.clips as { items: { properties: { fromLine: { minimum: number } } } }
			).items.properties.fromLine.minimum;
			const pick = (from: number, to: number, title: string) => ({
				fromLine: first + from,
				toLine: first + to,
				hook: "opening words",
				title,
			});
			return JSON.stringify({
				clips: [pick(0, 4, "A"), pick(10, 14, "B"), pick(20, 24, "C"), pick(3, 11, "Across A and B"), pick(0, 12, "Holds A")],
			});
		}
		// Every score reply gives the same reason.
		return JSON.stringify({
			title: "Same title",
			reason: "This moment explains the idea clearly and keeps viewers watching.",
			hook_quality: 7,
			completeness: 7,
			engagement: 7,
			suggested_platform: "all",
		});
	};
	const ideas = await runWithLlmComplete(complete, 8192, () =>
		detectSegmentsLLM(words, { minDurationSec: 8, maxDurationSec: 90, maxSegments: 6, runQualityPipeline: false }),
	);
	assert.deepEqual(
		ideas.map((i) => i.title),
		["Same title", "Same title", "Same title"],
	);
	assert.deepEqual(
		ideas.map((i) => Math.round(i.start_sec)),
		// "Across A and B" (18-72 s) and "Holds A" (0-78 s) are one moment picked
		// twice, so the pre-score ranks it first (clip-prescore.ts, agreement):
		// "Across" stays, A only shares its edge, and B would be a second clip
		// reaching into it.
		[0, 18, 120],
	);
	for (let i = 0; i < ideas.length; i++) {
		for (let j = i + 1; j < ideas.length; j++) {
			const a = ideas[i];
			const b = ideas[j];
			const shared = Math.max(0, Math.min(a.end_sec, b.end_sec) - Math.max(a.start_sec, b.start_sec));
			const shorter = Math.min(a.end_sec - a.start_sec, b.end_sec - b.start_sec);
			assert.ok(shared / shorter <= 0.5, `ideas ${i} and ${j} overlap ${shared.toFixed(1)} s`);
			assert.ok(!reasonsNearlyIdentical(a.reason, b.reason), `ideas ${i} and ${j} share a reason`);
		}
	}
});
