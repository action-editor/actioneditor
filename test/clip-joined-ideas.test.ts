import assert from "node:assert/strict";
import { test } from "node:test";
import {
	BRAND_BEATS,
	brandBoard,
	brandClipTopic,
	guardBrandPick,
	questionAnswerLines,
} from "../lib/ai-director/brand-clip-board";
import type { EvidenceSource } from "../lib/ai-director/beat-board";
import { clipLinesFromWords } from "../lib/ai-director/clip-board";
import { collectLikedClips } from "../lib/bulk-generate/liked-clips";
import {
	centralitySignal,
	type PrescorePick,
	prescoreFromSignals,
	rankCentrality,
	speakerSignal,
	visionSignal,
} from "../lib/clip/prescore";
import {
	hookStartIsClean,
	type QualityMetrics,
	qualityScoreAdjustment,
	validateStandalone,
} from "../lib/clip/quality-pipeline";
import {
	joinedIdeaFromParts,
	type LLMDetectedSegment,
	planJoinedIdea,
	qualityPoolSize,
} from "../lib/clip/segment-detection-llm";
import { type LlmCompleteOpts, runWithLlmComplete } from "../lib/llm/complete-slot";
import { normalizePipelineAgent } from "../lib/pipeline/agent/settings";

// ─── The pre-score's extra signals ──────────────────────────────────────────

const pick = (start_sec: number, end_sec: number, text = "a clip"): PrescorePick => ({ start_sec, end_sec, text });

test("speaker: a clip that opens where a voice starts beats one that opens mid-turn; crosstalk loses", () => {
	const turns = [
		{ voice: 0, start: 0, end: 20 },
		{ voice: 1, start: 20, end: 60 },
	];
	assert.equal(speakerSignal(pick(20.4, 50), turns), 1);
	assert.equal(speakerSignal(pick(30, 50), turns), 0.5);
	const crosstalk = Array.from({ length: 12 }, (_, i) => ({ voice: i % 2, start: 100 + i * 3, end: 103 + i * 3 }));
	const crossed = speakerSignal(pick(104.5, 124), crosstalk);
	assert.ok(crossed !== undefined && crossed < 0.5, `${crossed}`);
	assert.equal(speakerSignal(pick(500, 520), turns), undefined, "no turns near the clip: no signal");
});

test("vision: a person on screen beats words alone, and a holding screen is lowest", () => {
	const at = (t: number, description: string) => ({ t, description });
	assert.equal(visionSignal(pick(0, 10), [at(2, "a woman talks to the camera"), at(8, "the host laughs")]), 1);
	assert.equal(visionSignal(pick(0, 10), [at(2, "a slide with a chart"), at(8, "a title card")]), 0.5);
	assert.equal(visionSignal(pick(0, 10), [at(2, "a black screen"), at(8, "starting soon countdown")]), 0.15);
	assert.equal(visionSignal(pick(100, 110), [at(2, "a man")]), undefined);
});

test("centrality: likenesses spread by rank inside the file, averaged by the time a clip shares", () => {
	const ranked = rankCentrality([
		{ t0: 0, t1: 10, likeness: 0.91 },
		{ t0: 10, t1: 20, likeness: 0.95 },
		{ t0: 20, t1: 30, likeness: 0.93 },
	]);
	assert.deepEqual(ranked.map((r) => r.centrality), [0, 1, 0.5]);
	assert.equal(centralitySignal(pick(10, 20), ranked), 1);
	assert.equal(centralitySignal(pick(5, 15), ranked), 0.5);
	assert.equal(centralitySignal(pick(40, 50), ranked), undefined);
});

test("the pre-score is over the signals present: a missing one neither helps nor hurts", () => {
	const base = { opening: 0.6, edges: 0.6, agreement: 0.6, length: 0.6, pace: 0.6 };
	assert.ok(Math.abs(prescoreFromSignals(base) - 0.6) < 1e-9);
	assert.ok(prescoreFromSignals({ ...base, speaker: 1 }) > 0.6);
	assert.ok(prescoreFromSignals({ ...base, vision: 0.15 }) < 0.6);
});

// ─── Quality passes as fields ───────────────────────────────────────────────

const metrics = (over: Partial<QualityMetrics>): QualityMetrics => ({
	standaloneScore: 8,
	standaloneNote: "",
	hookScore: 7,
	hookSuggestion: null,
	hookAlternativeStartIdx: null,
	hasContextDependency: false,
	contextDependencies: [],
	fillerTrimmed: false,
	fillerNote: "",
	wasSplit: false,
	standaloneIssue: "none",
	hookMoved: false,
	...over,
});

test("what the quality passes found moves the score, down to a floor", () => {
	assert.equal(qualityScoreAdjustment(metrics({})), 0);
	assert.equal(qualityScoreAdjustment(metrics({ standaloneScore: 5 })), -0.1);
	assert.equal(qualityScoreAdjustment(metrics({ standaloneScore: 3 })), -0.2);
	assert.equal(qualityScoreAdjustment(metrics({ standaloneIssue: "figure_needs_context" })), -0.08);
	assert.equal(
		qualityScoreAdjustment(metrics({ standaloneScore: 2, standaloneIssue: "cut_off", hasContextDependency: true })),
		-0.3,
	);
	// A check that did not run (score 0) takes nothing off.
	assert.equal(qualityScoreAdjustment(metrics({ standaloneScore: 0 })), 0);
});

test("the standalone reply: a known issue is kept, an unknown one reads as none, no number is refused", () => {
	assert.deepEqual(validateStandalone({ standalone: 4.4, issue: "Cut_Off", note: " ends  mid thought " }), {
		score: 4,
		issue: "cut_off",
		note: "ends mid thought",
	});
	assert.equal(validateStandalone({ standalone: "9", issue: "boring" }).issue, "none");
	assert.throws(() => validateStandalone({ issue: "none" }));
});

test("a stronger opening is taken only after a sentence end or a pause, and never under the minimum length", () => {
	const words = [
		{ text: "so", start: 0, end: 0.2 },
		{ text: "anyway.", start: 0.25, end: 0.6 },
		{ text: "nobody", start: 0.7, end: 1 },
		{ text: "tells", start: 1.05, end: 1.3 },
		{ text: "you", start: 1.35, end: 1.5 },
		{ text: "this", start: 2.2, end: 2.5 },
	];
	const segment = { startWordIdx: 0, endWordIdx: 6, end_sec: 30 };
	assert.equal(hookStartIsClean(words, segment, 2), true, "after a full stop");
	assert.equal(hookStartIsClean(words, segment, 5), true, "after a pause");
	assert.equal(hookStartIsClean(words, segment, 3), false, "mid-sentence");
	assert.equal(hookStartIsClean(words, segment, 2, 40), false, "would leave the clip too short");
	assert.equal(hookStartIsClean(words, segment, null), false);
});

test("the quality passes see a few clips beyond the cap, so one they mark down can be replaced", () => {
	assert.equal(qualityPoolSize(4, 8, true), 5);
	assert.equal(qualityPoolSize(8, 20, true), 10);
	assert.equal(qualityPoolSize(4, 8, false), 4);
	assert.equal(qualityPoolSize(4, 4, true), 4);
});

// ─── Question and answer ────────────────────────────────────────────────────

/** Sentences 0.35 s a word, a second apart, each ending in its own mark. */
function speech(sentences: string[]): EvidenceSource["words"] {
	const words: EvidenceSource["words"] = [];
	let t = 0;
	for (const sentence of sentences) {
		const parts = sentence.split(" ");
		parts.forEach((text, i) => {
			const last = i === parts.length - 1;
			words.push({ text: last && !/[.?!]$/.test(text) ? `${text}.` : text, start: t, end: t + 0.3 });
			t += 0.35;
		});
		t += 1;
	}
	return words;
}

const ANSWER = [
	"we stopped planning by the quarter and started planning by the week",
	"every monday the whole team writes down three things and nothing more",
	"on friday we look at the list and say out loud what did not happen",
	"it felt slow at first but after two months nothing was left half done",
	"the list on the wall is the only tool we kept from the old way",
];
const SMALL_TALK = [
	"thanks for coming in today it is good to have you here",
	"we have been trying to set this up for a long time now",
	"the weather was terrible on the way over but we made it",
];
const INTERVIEW = [
	...SMALL_TALK,
	"so how did your team finally start finishing things?",
	...ANSWER,
	"that's why the list on the wall matters more than the software",
	"follow the show for more conversations like this one",
];

function interview(): { source: EvidenceSource; turns: Array<{ voice: number; start: number; end: number }> } {
	const words = speech(INTERVIEW);
	const lines = clipLinesFromWords(words.map((w) => ({ text: w.text, start: w.start, end: w.end })));
	const question = lines.findIndex((l) => /how did your team/.test(l.text));
	assert.ok(question >= 0, "the question is a line of its own");
	const answerStart = lines[question + 1].start;
	const answerEnd = lines.find((l) => /that's why/.test(l.text))?.start ?? 0;
	return {
		source: {
			file: { fileId: "f1", provider: "supabase", name: "interview.mp4", url: "https://cdn.example/i.mp4" },
			durationSec: 600,
			words,
			textLines: [],
			visionHits: [],
			entities: [],
		},
		// The host talks up to the end of the question, the guest answers, the host closes.
		turns: [
			{ voice: 0, start: 0, end: answerStart - 0.5 },
			{ voice: 1, start: answerStart - 0.2, end: answerEnd - 0.5 },
			{ voice: 0, start: answerEnd - 0.2, end: 600 },
		],
	};
}

test("a host's question is paired with the guest's answer that follows it", () => {
	const { source, turns } = interview();
	const lines = clipLinesFromWords(source.words.map((w) => ({ text: w.text, start: w.start, end: w.end })));
	const pairs = questionAnswerLines(lines, turns, 30);
	assert.equal(pairs.length, 1);
	assert.match(lines[pairs[0].question].text, /how did your team/);
	assert.match(lines[pairs[0].answerFrom].text, /we stopped planning/);
	assert.ok(pairs[0].answerTo > pairs[0].answerFrom, "the answer runs over several lines");
	// One voice alone is a monologue: its rhetorical questions pair with nothing.
	assert.deepEqual(questionAnswerLines(lines, [{ voice: 0, start: 0, end: 600 }], 30), []);
});

test("the board leads with the question and its answer, and choosing the question fixes the body to the answer", () => {
	const { source, turns } = interview();
	const board = brandBoard([source], { targetSeconds: 45, speakerTurns: [turns] });
	assert.equal(board.pairs.length, 1);
	const hook = board.candidates[BRAND_BEATS.hook].find((c) => c.id === board.pairs[0].hook);
	const body = board.candidates[BRAND_BEATS.body].find((c) => c.id === board.pairs[0].body);
	assert.ok(hook && body);
	assert.equal(hook.id, 1, "the paired question is the top hook");
	assert.match(hook.why, /^question, answered at/);
	assert.match(body.why, /^the answer to/);
	const other = board.candidates[BRAND_BEATS.body].find((c) => c.id !== body.id);
	if (other) {
		const guarded = guardBrandPick(
			{ picks: [{ beat: BRAND_BEATS.hook, candidate: hook.id }, { beat: BRAND_BEATS.body, candidate: other.id }], hook: "", caption: "" },
			board.candidates,
			{ pairs: board.pairs },
		);
		assert.equal(guarded.pick.picks.find((p) => p.beat === BRAND_BEATS.body)?.candidate, body.id);
		assert.match(guarded.notes.join(" "), /question/);
	}
});

test("a saved clip idea is a body candidate ahead of the transcript's own, and a topic lifts the lines on it", () => {
	const { source } = interview();
	const plain = brandBoard([source], { targetSeconds: 45 });
	const lines = clipLinesFromWords(source.words.map((w) => ({ text: w.text, start: w.start, end: w.end })));
	const from = lines.find((l) => /every monday/.test(l.text));
	const to = lines.find((l) => /the list on the wall is the only tool/.test(l.text));
	assert.ok(from && to);
	const withIdea = brandBoard([source], {
		targetSeconds: 45,
		ideas: [{ startSec: from.start, endSec: to.end, score: 0.82, title: "Three things on Monday" }],
	});
	const top = withIdea.candidates[BRAND_BEATS.body][0];
	assert.match(top.why, /^clip idea "Three things on Monday" \(82%\)/);
	assert.equal(top.fromSec, Math.round(from.start * 10) / 10);
	assert.ok(!plain.candidates[BRAND_BEATS.body].some((c) => /^clip idea/.test(c.why)));

	const closing = lines.find((l) => /follow the show/.test(l.text));
	assert.ok(closing);
	const onTopic = brandBoard([source], { targetSeconds: 45, topicHits: [{ t0: closing.start, t1: closing.end, score: 1 }] });
	const payoffs = onTopic.candidates[BRAND_BEATS.payoff];
	assert.match(payoffs[0].why, /^on topic/);
	assert.ok(payoffs.slice(1).every((p) => !/^on topic/.test(p.why)));
});

test("the topic a request names", () => {
	assert.equal(brandClipTopic("make a hook-body-payoff clip about weekly planning from this video"), "weekly planning");
	assert.equal(brandClipTopic("a compound clip about pricing"), "pricing");
	assert.equal(brandClipTopic("make a hook-body-payoff clip from this video"), "");
	assert.equal(brandClipTopic("a highlight clip about this video"), "");
});

// ─── The joined idea ────────────────────────────────────────────────────────

const idea = (start_sec: number, end_sec: number, score: number, title: string): LLMDetectedSegment => ({
	start_sec,
	end_sec,
	text: title,
	score,
	word_count: 40,
	title,
	reason: "",
	hook_quality: score,
	completeness: score,
	engagement: score,
	suggested_platform: "reels",
	detection_method: "llm",
});

test("a joined idea is the body's range with every stretch in play order, scored as the idea its body came from", () => {
	const parts = [
		{ beat: "hook" as const, source: 0, fromSec: 12, toSec: 16, text: "why do teams never finish" },
		{ beat: "body" as const, source: 0, fromSec: 80, toSec: 112, text: "we plan by the week" },
		{ beat: "payoff" as const, source: 0, fromSec: 300, toSec: 306, text: "that's why the wall matters" },
	];
	const joined = joinedIdeaFromParts(parts, [idea(20, 50, 0.4, "Other"), idea(79, 113, 0.9, "Weekly planning")]);
	assert.ok(joined);
	assert.deepEqual([joined.start_sec, joined.end_sec], [80, 112]);
	assert.deepEqual(joined.spans, [
		{ startSec: 12, endSec: 16 },
		{ startSec: 80, endSec: 112 },
		{ startSec: 300, endSec: 306 },
	]);
	assert.equal(joined.score, 0.9);
	assert.equal(joined.suggested_platform, "reels");
	assert.equal(joined.title, "why do teams never finish");
	assert.equal(joined.reason, "Joined from 3 moments: hook at 0:12, body at 1:20, payoff at 5:00.");
	// One stretch is the idea the detector already has.
	assert.equal(joinedIdeaFromParts([parts[1]], []), null);
});

test("planJoinedIdea: one pick call over the file's lines and ideas; an unreadable pick adds nothing", async () => {
	const { source, turns } = interview();
	const words = source.words.map((w) => ({ text: w.text, start: w.start, end: w.end }));
	const board = brandBoard([source], { targetSeconds: 45, speakerTurns: [turns] });
	const pair = board.pairs[0];
	const body = board.candidates[BRAND_BEATS.body].find((c) => c.id === pair.body);
	const payoff = board.candidates[BRAND_BEATS.payoff].find((c) => body && c.fromSec >= body.toSec);
	assert.ok(body && payoff, "a payoff follows the answer");
	let calls = 0;
	const reply = (text: string) => async (_prompt: string, _opts?: LlmCompleteOpts) => {
		calls++;
		return text;
	};
	const good = JSON.stringify({
		picks: [
			{ beat: "hook", candidate: pair.hook },
			{ beat: "body", candidate: pair.body },
			{ beat: "payoff", candidate: payoff.id },
		],
		hook: "How they finish",
		caption: "",
	});
	const joined = await runWithLlmComplete(reply(good), 8192, () =>
		planJoinedIdea(words, [], { targetSeconds: 45, speakerTurns: turns, fileName: "interview.mp4" }),
	);
	assert.equal(calls, 1);
	assert.ok(joined);
	assert.equal(joined.spans.length, 3);
	assert.deepEqual([joined.start_sec, joined.end_sec], [body.fromSec, body.toSec]);
	assert.match(joined.title, /how did your team/);
	assert.ok(joined.spans[0].endSec <= joined.spans[1].startSec && joined.spans[1].endSec <= joined.spans[2].startSec);

	const none = await runWithLlmComplete(reply("not json"), 8192, () => planJoinedIdea(words, [], { targetSeconds: 45 }));
	assert.equal(none, null);
});

test("a liked joined idea keeps its stretches and an id apart from the plain idea on the same body", () => {
	const file = { fileId: "f1", provider: "HighLevel", name: "talk.mp4", url: "https://cdn.example/t.mp4" };
	const spans = [
		{ startSec: 12, endSec: 16 },
		{ startSec: 80, endSec: 112 },
	];
	const liked = collectLikedClips([file], {
		f1: [
			{ start_sec: 80, end_sec: 112, title: "Plain", liked: true },
			{ start_sec: 80, end_sec: 112, title: "Joined", liked: true, spans },
		],
	});
	assert.equal(liked.length, 2);
	assert.equal(liked[0].spans, undefined);
	assert.deepEqual(liked[1].spans, spans);
	assert.notEqual(liked[0].id, liked[1].id);
});

test("joined clip ideas are off unless the pipeline turns them on", () => {
	assert.equal(normalizePipelineAgent({}).joinedClipIdeas, false);
	assert.equal(normalizePipelineAgent({ joinedClipIdeas: true }).joinedClipIdeas, true);
});
