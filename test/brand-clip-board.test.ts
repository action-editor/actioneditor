import assert from "node:assert/strict";
import { test } from "node:test";
import {
	BRAND_BEATS,
	brandBodySeconds,
	brandCandidates,
	defaultBrandClipSpec,
	guardBrandPick,
	planBrandClip,
	statesFinancialClaim,
	wantsBrandCompoundClip,
} from "../lib/ai-director/brand-clip-board";
import type { BeatPick, CandidatesByBeat, EvidenceSource } from "../lib/ai-director/beat-board";
import { sourceSpansFromSlides } from "../lib/ai-director/beat-board";
import { withoutDraftMeta } from "../lib/ai-director/evidence";

/** Sentences spoken 0.35 s a word, one second apart, each ending in a full stop. */
function speech(sentences: string[], startAt = 0): EvidenceSource["words"] {
	const words: EvidenceSource["words"] = [];
	let t = startAt;
	for (const sentence of sentences) {
		const parts = sentence.split(" ");
		parts.forEach((text, i) => {
			words.push({ text: i === parts.length - 1 ? `${text}.` : text, start: t, end: t + 0.3 });
			t += 0.35;
		});
		t += 1;
	}
	return words;
}

const FILLER = [
	"the second thing we looked at was how the team plans each week of work together",
	"they write the plan down on monday and they check it again on friday afternoon",
	"most of the changes come from customers who call in with a new request",
	"the office keeps a board on the wall where every open job is listed",
	"nobody leaves until the board is updated and the next day is clear",
	"it sounds simple but it took them about a year to make it a habit",
];

function source(sentences: string[], name = "talk.mp4"): EvidenceSource {
	return {
		file: { fileId: "f1", provider: "supabase", name, url: "https://cdn.example/talk.mp4" },
		durationSec: 600,
		words: speech(sentences),
		textLines: [],
		visionHits: [],
		entities: [],
	};
}

const TALK = [
	"okay can everyone hear me alright",
	...FILLER,
	"why do most small teams never finish what they start",
	...FILLER,
	...FILLER,
	"that's why the plan on the wall matters more than the tool",
	"follow us for more on how small teams work",
];

const pickOf = (hook: number | null, body: number | null, payoff: number | null): BeatPick => ({
	picks: [
		{ beat: BRAND_BEATS.hook, candidate: hook },
		{ beat: BRAND_BEATS.body, candidate: body },
		{ beat: BRAND_BEATS.payoff, candidate: payoff },
	],
	hook: "Why teams never finish",
	caption: "",
});

test("the built-in spec: a hook under 5 s, a body, a payoff in the last 8 s", () => {
	const spec = defaultBrandClipSpec(45);
	assert.deepEqual(
		spec.beats.map((b) => [b.id, b.startSec, b.endSec]),
		[
			["hook", 0, 5],
			["body", 5, 37],
			["payoff", 37, null],
		],
	);
	assert.equal(spec.sources.policy, "any");
	assert.equal(brandBodySeconds(45), 32);
	// The length is held to 25-60 s.
	assert.equal(defaultBrandClipSpec(300).beats[1].endSec, 52);
	assert.equal(defaultBrandClipSpec(5).beats[1].endSec, 17);
	assert.equal(brandBodySeconds(null), 32);
});

test("the request: joined clips are asked for by shape, not by 'clip the best moments'", () => {
	assert.ok(wantsBrandCompoundClip("make a hook, body, payoff clip from this video"));
	assert.ok(wantsBrandCompoundClip("Make a hook-body-payoff short"));
	assert.ok(wantsBrandCompoundClip("one clip pulling moments from different parts of the video"));
	assert.ok(wantsBrandCompoundClip("make a compound clip, 40 seconds"));
	assert.ok(wantsBrandCompoundClip("a short from several parts of this webinar"));
	assert.ok(!wantsBrandCompoundClip("clip the best moments from this video"));
	assert.ok(!wantsBrandCompoundClip("add a lower third"));
});

test("candidates are whole lines: the question leads the hooks, bodies fit the target, payoffs conclude or ask", () => {
	const src = source(TALK);
	const candidates = brandCandidates([src], { targetSeconds: 45 });
	const hooks = candidates[BRAND_BEATS.hook];
	const bodies = candidates[BRAND_BEATS.body];
	const payoffs = candidates[BRAND_BEATS.payoff];
	assert.ok(hooks.length > 0 && bodies.length > 0 && payoffs.length > 0);
	assert.match(hooks[0].excerpt, /^why do most small teams/);
	assert.ok(!hooks.slice(0, 3).some((h) => /can everyone hear me/.test(h.excerpt)), "the sound check is not a top hook");
	for (const h of hooks) assert.ok(h.toSec - h.fromSec <= 6);
	for (const b of bodies) {
		const run = b.toSec - b.fromSec;
		assert.ok(run >= 12 && run <= 40, `body runs ${run}`);
	}
	assert.ok(payoffs.slice(0, 2).some((p) => /that's why the plan/.test(p.excerpt)));
	assert.ok(payoffs.slice(0, 2).some((p) => /follow us/.test(p.excerpt)));
	// Every span starts and ends on a sentence: no sentence is split.
	const starts = new Set<number>();
	const ends = new Set<number>();
	src.words.forEach((w, i) => {
		if (i === 0 || /\.$/.test(src.words[i - 1].text)) starts.add(Math.round(w.start * 10) / 10);
		if (/\.$/.test(w.text)) ends.add(Math.round(w.end * 10) / 10);
	});
	for (const c of [...hooks, ...bodies, ...payoffs]) {
		assert.ok(starts.has(c.fromSec), `${c.fromSec} starts a sentence`);
		assert.ok(ends.has(c.toSec), `${c.toSec} ends a sentence`);
	}
	// Numbered from 1, none overlapping another of its beat.
	for (const list of [hooks, bodies, payoffs]) {
		assert.deepEqual(list.map((c) => c.id), list.map((_, i) => i + 1));
		for (const a of list) for (const b of list) if (a !== b) assert.ok(a.toSec <= b.fromSec || b.toSec <= a.fromSec);
	}
	assert.deepEqual(brandCandidates([{ ...src, words: [] }])[BRAND_BEATS.body], []);
});

const cand = (id: number, fromSec: number, toSec: number, excerpt = "words"): CandidatesByBeat[string][number] => ({
	id,
	source: 0,
	fromSec,
	toSec,
	why: "",
	score: 0.5,
	excerpt,
});

test("the rules: a hook inside the body is not played twice, and the payoff follows the body", () => {
	const candidates: CandidatesByBeat = {
		hook: [cand(1, 105, 109), cand(2, 300, 304)],
		body: [cand(1, 100, 130)],
		payoff: [cand(1, 40, 46), cand(2, 131, 137), cand(3, 500, 506)],
	};
	const inside = guardBrandPick(pickOf(1, 1, 2), candidates);
	assert.deepEqual(inside.pick.picks.map((p) => p.candidate), [null, 1, 2]);
	assert.equal(inside.notes.length, 1);

	const early = guardBrandPick(pickOf(2, 1, 1), candidates);
	assert.deepEqual(early.pick.picks.map((p) => p.candidate), [2, 1, 2]);
	assert.match(early.notes[0], /after the body/);

	const none = guardBrandPick(pickOf(2, 1, 1), { ...candidates, payoff: [cand(1, 40, 46)] });
	assert.deepEqual(none.pick.picks.map((p) => p.candidate), [2, 1, null]);
	assert.match(none.notes[0], /ends on the body/);

	// A hook from later in the video is fine; nothing changes.
	const fine = guardBrandPick(pickOf(2, 1, 2), candidates);
	assert.deepEqual(fine.pick.picks.map((p) => p.candidate), [2, 1, 2]);
	assert.deepEqual(fine.notes, []);

	// A closing line six minutes after the body closes some other point: the one right after it is used.
	const far = guardBrandPick(pickOf(2, 1, 3), candidates);
	assert.deepEqual(far.pick.picks.map((p) => p.candidate), [2, 1, 2]);
	assert.match(far.notes[0], /soon after/);
});

test("joined moments are about the same subject: an unrelated hook or payoff is swapped or left out", () => {
	const body = cand(1, 100, 140, "we plan the whole week on monday and check the board on friday");
	const candidates: CandidatesByBeat = {
		hook: [cand(1, 20, 24, "i always use this metaphor for a car"), cand(2, 60, 64, "why does nobody plan their week")],
		body: [body],
		payoff: [cand(1, 150, 154, "and that's the price on my website"), cand(2, 160, 165, "that's why the board matters")],
	};
	const swapped = guardBrandPick(pickOf(1, 1, 1), candidates);
	assert.deepEqual(swapped.pick.picks.map((p) => p.candidate), [2, 1, 2]);
	assert.equal(swapped.notes.length, 2);
	const alone = guardBrandPick(pickOf(1, 1, 1), { hook: [candidates.hook[0]], body: [body], payoff: [candidates.payoff[0]] });
	assert.deepEqual(alone.pick.picks.map((p) => p.candidate), [null, 1, null]);
	// A question paired with this body is on its subject whatever words it uses.
	const paired = guardBrandPick(pickOf(1, 1, 2), candidates, { pairs: [{ hook: 1, body: 1 }] });
	assert.deepEqual(paired.pick.picks.map((p) => p.candidate), [1, 1, 2]);
});

test("careful pipelines never join footage that states financial figures", () => {
	assert.ok(statesFinancialClaim("we paid forty percent a month last year"));
	assert.ok(statesFinancialClaim("it is guaranteed"));
	assert.ok(statesFinancialClaim("you put in $500"));
	assert.ok(!statesFinancialClaim("there are three ways to plan a week"));
	const candidates: CandidatesByBeat = {
		hook: [cand(1, 300, 304, "the fund is guaranteed")],
		body: [cand(1, 100, 130, "the fund paid forty percent a year")],
		payoff: [cand(1, 131, 137, "that is what the fund paid")],
	};
	const careful = guardBrandPick(pickOf(1, 1, 1), candidates, { claimStrength: 2 });
	assert.deepEqual(careful.pick.picks.map((p) => p.candidate), [null, 1, null]);
	assert.match(careful.notes[0], /one uncut stretch/);
	// At the standard strength the join stands.
	const standard = guardBrandPick(pickOf(1, 1, 1), candidates, { claimStrength: 3 });
	assert.deepEqual(standard.pick.picks.map((p) => p.candidate), [1, 1, 1]);
	// Careful, but nothing financial: joined as usual.
	const plain = guardBrandPick(pickOf(1, 1, 1), { hook: [cand(1, 300, 304)], body: [cand(1, 100, 130)], payoff: [cand(1, 131, 137)] }, { claimStrength: 1 });
	assert.deepEqual(plain.pick.picks.map((p) => p.candidate), [1, 1, 1]);
});

test("planBrandClip: one pick call, then a storyboard of source spans in play order", async () => {
	const src = source(TALK);
	const candidates = brandCandidates([src], { targetSeconds: 45 });
	const hook = candidates.hook[0];
	const closing = candidates.payoff.find((p) => /that's why the plan/.test(p.excerpt));
	assert.ok(closing, "the conclusion is a payoff candidate");
	const body = candidates.body.find((b) => b.fromSec >= hook.toSec && b.toSec <= closing.fromSec);
	assert.ok(body, "a body between the hook and the conclusion exists");
	const payoff = closing;
	let calls = 0;
	const plan = await planBrandClip({
		sources: [src],
		targetSeconds: 45,
		complete: async (step) => {
			calls++;
			assert.match(step.prompt, /BEAT hook/);
			assert.match(step.prompt, /The payoff comes from after the body/);
			return JSON.stringify({
				picks: [
					{ beat: "hook", candidate: hook.id },
					{ beat: "body", candidate: body.id },
					{ beat: "payoff", candidate: payoff.id },
				],
				hook: "Why teams never finish",
				caption: "A plan on the wall.",
			});
		},
	});
	assert.equal(calls, 1);
	assert.equal(plan.review, "model");
	assert.equal(plan.spans, 3);
	assert.deepEqual(plan.missing, []);
	assert.equal(plan.slides[0].format, "lower_third");
	assert.equal(plan.slides[0].title, "Why teams never finish");
	assert.ok(plan.slides.every((s) => s.videoFrom === "source" && s.videoUrl === "https://cdn.example/talk.mp4"));
	assert.deepEqual(
		sourceSpansFromSlides(plan.slides).map((s) => [s.providerFileId, s.fromSec, s.toSec]),
		[
			["f1", hook.fromSec, hook.toSec],
			["f1", body.fromSec, body.toSec],
			["f1", payoff.fromSec, payoff.toSec],
		],
	);
});

test("planBrandClip: an unreadable reply falls back to the top-ranked moments, and the rules still apply", async () => {
	const src = source(TALK);
	const plan = await planBrandClip({ sources: [src], complete: async () => "not json" });
	assert.equal(plan.review, "heuristic");
	assert.ok(plan.slides.length >= 1);
	const spans = sourceSpansFromSlides(plan.slides);
	for (let i = 0; i < spans.length; i++) {
		for (let j = i + 1; j < spans.length; j++) {
			assert.ok(spans[i].toSec <= spans[j].fromSec || spans[j].toSec <= spans[i].fromSec, "no moment plays twice");
		}
	}
	// A hook line over a long opening body shows for its first seconds only.
	const first = plan.slides[0];
	if (first.format === "lower_third" && (first.toSec ?? 0) - (first.fromSec ?? 0) > 6) {
		assert.deepEqual(first.overlayAt, { startSec: 0, endSec: 4 });
	}
	await assert.rejects(
		planBrandClip({ sources: [{ ...src, words: src.words.slice(0, 12) }], complete: async () => "{}" }),
		/long enough for the body/,
	);
});

test("the brandClip mark stays on the draft and off the slide_plan call", () => {
	assert.deepEqual(withoutDraftMeta({ name: "x", brandClip: true, campaign: {}, slides: [] }), { name: "x", slides: [] });
});
