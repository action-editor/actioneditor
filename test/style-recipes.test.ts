import assert from "node:assert/strict";
import { test } from "node:test";
import { beatAlternates, BRAND_BEATS, brandBoard } from "../lib/ai-director/brand-clip-board";
import type { BeatCandidate, EvidenceSource } from "../lib/ai-director/beat-board";
import { withoutDraftMeta } from "../lib/ai-director/evidence";
import { type FootageSpan, footageIn, footageServes, footageSpansFromOverview, footageSupplyOf, stillFor } from "../lib/ai-director/footage-kinds";
import {
	brandPlanAsRecipe,
	describeRecipeLead,
	linkBetween,
	type SlotLink,
	guardRecipePick,
	heuristicRecipePick,
	parseRecipeDraftMeta,
	planRecipeVideo,
	recipeAsk,
	type RecipePick,
	recipeDraftMeta,
	recipeFromChoice,
	recipeStoryboard,
	recipeSupply,
	slotCandidates,
	swapRecipeSlot,
	swapRequestSlot,
	validateRecipePick,
	wantsRecipeVideo,
} from "../lib/ai-director/recipe-plan";
import {
	fillableRecipes,
	fitRecipe,
	HOOK_BODY_PAYOFF_ID,
	MAX_RECIPE_SLOTS,
	MIN_RECIPE_SLOTS,
	normalizeRecipe,
	type RecipeSupply,
	recipeById,
	recipeFromRequest,
	recipeMenu,
	savedRecipesFromSetting,
	type SlotFootage,
	STYLE_RECIPES,
	type StyleRecipe,
} from "../lib/ai-director/style-recipes";
import { joinedIdeaFromParts } from "../lib/clip/segment-detection-llm";
import { normalizePipelineAgent } from "../lib/pipeline/agent/settings";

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
	"they write the plan down on monday and they check the plan again on friday afternoon",
	"most of the changes to the plan come from customers who call in with a new request",
	"the office keeps a board on the wall where every open job in the plan is listed",
	"nobody leaves until the board is updated and the plan for the next day is clear",
	"it sounds simple but it took the team about a year to make the plan a habit",
];

const TALK = [
	"okay can everyone hear me alright",
	...FILLER,
	"why do most small teams never finish the plan they start",
	...FILLER,
	...FILLER,
	"that's why the plan on the wall matters more than the tool",
	"follow us for more on how small teams plan their work",
];

function source(provider = "HighLevel", more: Partial<EvidenceSource> = {}): EvidenceSource {
	return {
		file: { fileId: "f1", provider, name: "talk.mp4", url: "https://cdn.example/talk.mp4" },
		durationSec: 600,
		words: speech(TALK),
		textLines: [],
		visionHits: [],
		entities: [],
		...more,
	};
}

const supplyOf = (footage: SlotFootage[], generated = true): RecipeSupply => ({ footage: new Set(footage), generated });

test("every shipped style is well formed: unique id, 2 to 7 uniquely named slots, evidence only ever real footage", () => {
	const ids = new Set<string>();
	for (const r of STYLE_RECIPES) {
		assert.ok(!ids.has(r.id), `duplicate id ${r.id}`);
		ids.add(r.id);
		assert.ok(r.slots.length >= MIN_RECIPE_SLOTS && r.slots.length <= MAX_RECIPE_SLOTS, r.id);
		assert.equal(new Set(r.slots.map((s) => s.role)).size, r.slots.length, `${r.id} repeats a role`);
		assert.ok(r.slots.some((s) => !s.optional), `${r.id} has a required slot`);
		assert.equal(r.slots[0].follows, undefined, `${r.id}: the first slot follows nothing`);
		for (const s of r.slots) {
			assert.ok(s.fills.length > 0, `${r.id}/${s.role} has a fill`);
			if (s.evidence) assert.deepEqual(s.fills, ["clip"], `${r.id}/${s.role} is evidence`);
		}
		// A shipped recipe survives its own normaliser unchanged in shape.
		const again = normalizeRecipe({ ...r, invented: false });
		assert.deepEqual(again?.slots.map((s) => [s.role, s.fills, !!s.evidence]), r.slots.map((s) => [s.role, s.fills, !!s.evidence]), r.id);
	}
	assert.equal(recipeById(HOOK_BODY_PAYOFF_ID)?.slots.length, 3);
	assert.ok(STYLE_RECIPES.filter((r) => r.family === "sales").length >= 10);
	assert.ok(STYLE_RECIPES.filter((r) => r.family === "creator").length >= 10);
});

test("a written style is held to the shape: evidence stays real footage whatever was asked", () => {
	const made = normalizeRecipe({
		name: "Customer then pitch",
		slots: [
			{ role: "Customer", brief: "A customer speaks.", fills: ["video", "clip"], evidence: true },
			{ role: "pitch", brief: "The pitch.", fills: ["slide", "nonsense"] },
			{ role: "pitch", brief: "Again." },
			"junk",
		],
	});
	assert.ok(made);
	assert.equal(made.id, "customer-then-pitch");
	assert.equal(made.invented, true);
	assert.deepEqual(made.slots.map((s) => s.role), ["customer", "pitch", "pitch 3"]);
	assert.deepEqual(made.slots[0].fills, ["clip"]);
	assert.deepEqual(made.slots[1].fills, ["slide"]);
	assert.equal(normalizeRecipe({ name: "One slot", slots: [{ role: "only" }] }), null);
	assert.equal(normalizeRecipe({ slots: [{ role: "a" }, { role: "b" }] }), null, "a style needs a name");
	const many = normalizeRecipe({ name: "Long", slots: Array.from({ length: 12 }, (_, i) => ({ role: `part ${i}` })) });
	assert.equal(many?.slots.length, MAX_RECIPE_SLOTS);
});

test("saved styles: JSON strings or objects, ids kept clear of the shipped ones, read off the pipeline's agent settings", () => {
	const custom = { name: "Three reasons", slots: [{ role: "a", brief: "A." }, { role: "b", brief: "B." }] };
	const saved = savedRecipesFromSetting([JSON.stringify(custom), custom, "not json", 4]);
	assert.deepEqual(saved.map((r) => r.id), ["three-reasons-2", "three-reasons-3"]);
	const agent = normalizePipelineAgent({ style: " Testimonial-Stack ", savedStyles: [JSON.stringify(custom)] });
	assert.equal(agent.style, "testimonial-stack");
	assert.equal(agent.savedStyles?.length, 1);
	assert.equal(normalizePipelineAgent({}).style, "");
	assert.deepEqual(normalizePipelineAgent({}).savedStyles, []);
});

test("what the sources can fill: talking footage fills the talking styles; evidence is never generated", () => {
	const talking = supplyOf(["talking"]);
	const ids = fillableRecipes(talking).map((f) => f.recipe.id);
	for (const id of [HOOK_BODY_PAYOFF_ID, "question-answer", "testimonial-stack", "three-reasons", "objection-crusher"]) {
		assert.ok(ids.includes(id), `${id} is fillable from talking footage`);
	}
	// A demo needs the product on screen, and it is evidence.
	const demo = fitRecipe(recipeById("thirty-second-demo") as StyleRecipe, talking);
	assert.equal(demo.fillable, false);
	assert.deepEqual(demo.open, ["doing it"]);
	// With no generating allowed, a style of shots and no footage for them is not offered.
	const noShots = fitRecipe(recipeById("day-in-my-life") as StyleRecipe, supplyOf([], false));
	assert.equal(noShots.fillable, false);
	// The same style is fillable when shots may be generated, and says how many.
	const made = fitRecipe(recipeById("day-in-my-life") as StyleRecipe, supplyOf([], true));
	assert.equal(made.fillable, true);
	assert.equal(made.generated, 4, "the optional evening counts too: it is the most that could be generated");
	assert.match(recipeMenu([made]), /day-in-my-life: .*\[morning > midday > afternoon > evening\?\] \(4 generated\)/);
	// The least generating first.
	const order = fillableRecipes(talking).map((f) => f.generated);
	assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test("supply is read from the evidence", () => {
	const s = recipeSupply([source("HighLevel", { entities: [{ kind: "person", label: "Dana", tSec: 3 }, { kind: "product", label: "Acme", tSec: 9 }] })], true);
	assert.deepEqual([...s.footage].sort(), ["face", "person", "product", "talking"]);
});

test("a request names a style, asks for one to be chosen, or is neither", () => {
	assert.equal(recipeFromRequest("make a testimonial stack from these")?.id, "testimonial-stack");
	assert.equal(recipeFromRequest("do a problem agitate solve video")?.id, "problem-agitate-solve");
	assert.equal(recipeFromRequest("clip the best moments"), null);
	assert.equal(wantsRecipeVideo("make a testimonial stack from these videos"), true);
	assert.equal(wantsRecipeVideo("pick a style and make a video"), true);
	assert.equal(wantsRecipeVideo("invent a format for this launch"), true);
	assert.equal(wantsRecipeVideo("make a sales video for the offer"), true);
	assert.equal(wantsRecipeVideo("clip the best moments"), false);
	assert.equal(wantsRecipeVideo("what is a testimonial stack"), false);
	assert.equal(wantsRecipeVideo("make a hook, body, payoff clip"), true, "the joined clip is a style like the others");
	const saved = savedRecipesFromSetting([{ name: "Monday update", slots: [{ role: "a" }, { role: "b" }] }]);
	assert.equal(wantsRecipeVideo("make a monday update video", saved), true);
});

const QA = recipeById("question-answer") as StyleRecipe;
const OBJECTION = recipeById("objection-crusher") as StyleRecipe;

test("slot candidates are whole moments whose length suits the slot, numbered from 1", () => {
	const src = source();
	const lists = slotCandidates(QA, [src], { targetSeconds: 45 });
	assert.equal(lists.length, 2);
	assert.ok(lists[0].length > 0 && lists[1].length > 0);
	assert.deepEqual(lists[0].map((c) => c.id), lists[0].map((_, i) => i + 1));
	for (const c of lists[0]) assert.ok(c.toSec - c.fromSec <= 14, "a question slot takes short lines");
	for (const c of lists[1]) assert.ok(c.toSec - c.fromSec >= 5, "an answer slot takes a stretch");
});

const cand = (id: number, fromSec: number, toSec: number, excerpt: string): BeatCandidate => ({ id, source: 0, fromSec, toSec, why: "line", score: 1 - id / 10, excerpt });

test("the rules: evidence is real or empty, no moment plays twice, a following slot keeps to the subject", () => {
	const candidates = [
		[cand(1, 0, 4, "is the plan too expensive for a small team")],
		[cand(1, 2, 20, "the plan pays for itself in a month"), cand(2, 30, 50, "the plan costs less than one missed job"), cand(3, 60, 80, "we went fishing on saturday")],
		[cand(1, 30, 45, "the plan saved our team two jobs last month"), cand(2, 90, 100, "our team kept the plan for a year")],
	];
	const pick: RecipePick = {
		slots: [
			{ fill: "clip", candidate: 1, text: "Too expensive?", prompt: "" },
			{ fill: "clip", candidate: 1, text: "", prompt: "" },
			{ fill: "video", candidate: null, text: "A happy customer", prompt: "a customer smiling at the camera" },
		],
		caption: "c",
	};
	const guarded = guardRecipePick(OBJECTION, pick, candidates, supplyOf(["talking"]));
	// The answer picked overlaps the objection, so the next one on the subject plays.
	assert.equal(guarded.pick.slots[1].candidate, 2);
	// The proof was asked for as a generated customer: it plays real footage instead, clear of the answer.
	assert.equal(guarded.pick.slots[2].fill, "clip");
	assert.equal(guarded.pick.slots[2].candidate, 2);
	assert.ok(guarded.notes.some((n) => /evidence/.test(n)));
	assert.deepEqual(guarded.open, []);

	// With no real proof at all the slot is left out, and since it is optional nothing is open.
	const none = guardRecipePick(OBJECTION, pick, [candidates[0], candidates[1], []], supplyOf(["talking"]));
	assert.equal(none.pick.slots[2].fill, null);
	assert.deepEqual(none.open, []);

	// An answer off the subject is not played after the objection.
	const off = guardRecipePick(OBJECTION, { ...pick, slots: [pick.slots[0], { fill: "clip", candidate: 3, text: "", prompt: "" }, { fill: null, candidate: null, text: "", prompt: "" }] }, candidates, supplyOf(["talking"]));
	assert.equal(off.pick.slots[1].candidate, 2);
});

test("the rules: generated shots are refused where they are not allowed, and a slide needs words", () => {
	const reasons = recipeById("three-reasons") as StyleRecipe;
	const candidates = [[cand(1, 0, 8, "the plan keeps the team on one page")], [], [], []];
	const pick: RecipePick = {
		slots: [
			{ fill: "video", candidate: null, text: "", prompt: "a team at a whiteboard" },
			{ fill: "slide", candidate: null, text: "Reason two: fewer missed jobs", prompt: "" },
			{ fill: "slide", candidate: null, text: "", prompt: "" },
			{ fill: null, candidate: null, text: "", prompt: "" },
		],
		caption: "",
	};
	const guarded = guardRecipePick(reasons, pick, candidates, supplyOf(["talking"], false));
	assert.equal(guarded.pick.slots[0].fill, "clip", "the generated shot becomes the real moment");
	assert.equal(guarded.pick.slots[1].fill, "slide");
	assert.equal(guarded.pick.slots[2].fill, null);
	assert.deepEqual(guarded.open, ["reason 3"]);
	assert.ok(guarded.notes.some((n) => /not allowed/.test(n)));
	// Allowed, the same pick keeps its shot and counts it.
	const allowed = guardRecipePick(reasons, pick, candidates, supplyOf(["talking"], true));
	assert.equal(allowed.pick.slots[0].fill, "video");
	const board = recipeStoryboard(reasons, allowed.pick, candidates, [source()]);
	assert.equal(board.generated, 1);
	assert.deepEqual(board.slides.map((s) => s.format), ["ai_video", "title"]);
	assert.equal(board.slides[0].videoFrom, "ai");
});

test("a reply is checked against the slots and their candidates", () => {
	const lists = [[cand(1, 0, 4, "q")], [cand(1, 10, 30, "a")]];
	assert.throws(() => validateRecipePick({ slots: [{ slot: 1, fill: "clip", candidate: 4 }], caption: "" }, QA, lists), /candidates 1–1/);
	assert.throws(() => validateRecipePick({ slots: [{ slot: 5, fill: "slide" }], caption: "" }, QA, lists), /not one of 1–2/);
	const ok = validateRecipePick({ slots: [{ slot: 2, fill: "clip", candidate: 1 }, { slot: 1, fill: "slide", text: "  How   long?  " }], caption: "c" }, QA, lists);
	assert.deepEqual(ok.slots.map((s) => [s.fill, s.candidate, s.text]), [["slide", null, "How long?"], ["clip", 1, ""]]);
	assert.deepEqual(heuristicRecipePick(QA, lists).slots.map((s) => s.candidate), [1, 1]);
});

test("a chosen style must be on the list; a written one must be fillable from what is on hand", () => {
	const supply = supplyOf(["talking"], false);
	const fits = fillableRecipes(supply);
	assert.equal(recipeFromChoice({ recipe: "three-reasons" }, fits, supply).id, "three-reasons");
	assert.throws(() => recipeFromChoice({ recipe: "thirty-second-demo" }, fits, supply), /not on the list/);
	const made = recipeFromChoice({ recipe: "new", invented: { name: "Claim then number", slots: [{ role: "claim", brief: "x", fills: ["clip", "slide"] }, { role: "number", brief: "y", fills: ["clip"], evidence: true }] } }, fits, supply);
	assert.equal(made.invented, true);
	assert.throws(() => recipeFromChoice({ recipe: "new", invented: { name: "Shots", slots: [{ role: "a", brief: "x", fills: ["video"] }, { role: "b", brief: "y", fills: ["image"] }] } }, fits, supply), /nothing here can fill/);
	assert.throws(() => recipeFromChoice({ recipe: "new", invented: { name: "x", slots: [] } }, fits, supply), /2 to 7 slots/);
});

test("planRecipeVideo: a named style takes one call; clip slots keep alternates and the draft can swap them", async () => {
	const src = source();
	const prompts: string[] = [];
	const plan = await planRecipeVideo({
		sources: [src],
		request: "make a question, then answer video",
		targetSeconds: 45,
		complete: async (step) => {
			prompts.push(step.prompt);
			return JSON.stringify({ slots: [{ slot: 1, fill: "clip", candidate: 1, text: "Why teams stall" }, { slot: 2, fill: "clip", candidate: 1 }], caption: "A caption." });
		},
	});
	assert.equal(prompts.length, 1, "the style was named, so only the fill is asked");
	assert.match(prompts[0], /FORMAT: Question, then answer/);
	assert.match(prompts[0], /SLOT 2 "answer"/);
	assert.equal(plan.recipe.id, "question-answer");
	assert.equal(plan.review, "model");
	assert.equal(plan.slides.length, 2);
	assert.equal(plan.slides[0].format, "lower_third");
	assert.equal(plan.slides[0].title, "Why teams stall");
	assert.equal(plan.slides[1].format, "clip");
	assert.equal(plan.slides[1].sourceRef?.fileId, "f1");
	assert.ok((plan.slides[1].fromSec ?? 0) >= (plan.slides[0].toSec ?? 0) || (plan.slides[1].toSec ?? 0) <= (plan.slides[0].fromSec ?? 0), "the two moments do not overlap");
	assert.equal(plan.generated, 0);
	assert.match(describeRecipeLead(plan), /"Question, then answer": 2 moments of footage/);

	const meta = recipeDraftMeta(plan, [src]);
	assert.deepEqual(withoutDraftMeta({ name: "x", slides: [], recipe: meta }), { name: "x", slides: [] });
	assert.equal(parseRecipeDraftMeta(meta)?.id, "question-answer");
	const at = swapRequestSlot("swap the answer for another one", meta);
	assert.equal(at, 1);
	assert.equal(swapRequestSlot("make it shorter", meta), -1);
	if (meta.slots[1].alternates.length > 0) {
		const before = plan.slides[1].fromSec;
		const swapped = swapRecipeSlot(plan.slides, meta, at);
		assert.ok(swapped);
		assert.notEqual(swapped.slides[1].fromSec, before);
		assert.equal(swapped.meta.slots[1].alternates.length, meta.slots[1].alternates.length, "the replaced moment joins the alternates");
		assert.equal(swapped.meta.slots[1].alternates.at(-1)?.fromSec, before);
	}
});

test("planRecipeVideo: with no style named the model chooses, and may write one; unreadable replies fall back", async () => {
	const src = source();
	let calls = 0;
	const plan = await planRecipeVideo({
		sources: [src],
		request: "invent a format for this talk",
		complete: async (step) => {
			calls++;
			if (calls === 1) {
				assert.match(step.prompt, /FORMATS/);
				return JSON.stringify({ recipe: "new", invented: { name: "Claim and close", summary: "A claim, then the close.", slots: [{ role: "claim", brief: "The claim.", fills: ["clip", "slide"] }, { role: "close", brief: "The close.", fills: ["slide", "clip"] }] } });
			}
			assert.match(step.prompt, /FORMAT: Claim and close/);
			return JSON.stringify({ slots: [{ slot: 1, fill: "clip", candidate: 1 }, { slot: 2, fill: "slide", text: "Put the plan on the wall" }], caption: "" });
		},
	});
	assert.equal(calls, 2);
	assert.equal(plan.recipe.invented, true);
	assert.deepEqual(plan.slides.map((s) => s.format), ["clip", "title"]);
	assert.equal(recipeDraftMeta(plan, [src]).invented?.name, "Claim and close");
	assert.match(describeRecipeLead(plan), /a format I wrote for this, "Claim and close".*save this style/);

	const fallback = await planRecipeVideo({ sources: [src], request: "pick a style", complete: async () => "not json" });
	assert.equal(fallback.review, "heuristic");
	assert.ok(fallback.slides.length >= 2);
	assert.ok(fallback.notes.some((n) => /couldn't settle on a format/.test(n)));
});

test("planRecipeVideo: the pipeline's style is used, and one the footage cannot fill is replaced with a note", async () => {
	const src = source();
	const used = await planRecipeVideo({
		sources: [src],
		request: "make a video from this",
		recipeId: "three-reasons",
		complete: async () => JSON.stringify({ slots: [1, 2, 3].map((slot) => ({ slot, fill: "slide", text: `Reason ${slot}` })), caption: "" }),
	});
	assert.equal(used.recipe.id, "three-reasons");
	assert.equal(used.slides.length, 3);

	let calls = 0;
	const replaced = await planRecipeVideo({
		sources: [src],
		request: "make a video from this",
		recipeId: "thirty-second-demo",
		generated: false,
		complete: async () => {
			calls++;
			return calls === 1 ? JSON.stringify({ recipe: HOOK_BODY_PAYOFF_ID }) : "not json";
		},
	});
	assert.equal(replaced.recipe.id, HOOK_BODY_PAYOFF_ID);
	assert.ok(replaced.notes.some((n) => /"Thirty-second demo" needs footage/.test(n)));
});

test("a joined idea's beats keep alternates on the same subject, and the idea carries them as slots", () => {
	const src = source();
	const { candidates } = brandBoard([src], { targetSeconds: 45 });
	const hook = candidates[BRAND_BEATS.hook][0];
	const payoff = candidates[BRAND_BEATS.payoff].find((p) => /that's why the plan/.test(p.excerpt));
	assert.ok(payoff);
	const body = candidates[BRAND_BEATS.body].find((b) => b.fromSec >= hook.toSec && b.toSec <= payoff.fromSec);
	assert.ok(body);
	const chosenBy = { hook, body, payoff };
	const hooks = beatAlternates("hook", chosenBy, candidates);
	assert.ok(hooks.length > 0, "another hook on the subject exists");
	for (const h of hooks) {
		assert.ok(h.toSec <= body.fromSec || h.fromSec >= body.toSec, "an alternate hook is clear of the body");
		assert.ok(h.toSec <= payoff.fromSec || h.fromSec >= payoff.toSec, "and of the payoff");
	}
	for (const p of beatAlternates("payoff", chosenBy, candidates)) assert.ok(p.fromSec >= body.toSec, "an alternate payoff still follows the body");
	assert.deepEqual(beatAlternates("hook", { hook }, candidates), [], "no body, no alternates");

	const idea = joinedIdeaFromParts(
		[
			{ beat: "hook", source: 0, fromSec: hook.fromSec, toSec: hook.toSec, text: hook.excerpt, alternates: hooks },
			{ beat: "body", source: 0, fromSec: body.fromSec, toSec: body.toSec, text: body.excerpt },
			{ beat: "payoff", source: 0, fromSec: payoff.fromSec, toSec: payoff.toSec, text: payoff.excerpt },
		],
		[],
	);
	assert.ok(idea?.slots);
	assert.deepEqual(idea.slots.map((s) => s.role), ["hook", "body", "payoff"]);
	assert.equal(idea.slots[0].options.length, 1 + hooks.length);
	assert.deepEqual(idea.slots.map((s) => s.options[s.chosen].startSec), idea.spans.map((s) => s.startSec));
});

test("how a request asks for a style; with no footage, a style is text slides and generated shots", async () => {
	assert.equal(recipeAsk("make a three reasons video"), "named");
	assert.equal(recipeAsk("pick a style for this"), "choose");
	assert.equal(recipeAsk("make a sales video for the offer"), "sales");
	assert.equal(recipeAsk("create a slideshow in 16:9 format"), null, "a shape is not a style");
	assert.equal(recipeAsk("use this format: mp4"), null);

	const plan = await planRecipeVideo({
		sources: [],
		request: "make a three reasons video about planning",
		complete: async (step) => {
			assert.match(step.prompt, /no footage; every slot is a text slide or a generated shot/);
			return JSON.stringify({
				slots: [
					{ slot: 1, fill: "slide", text: "One page for the team" },
					{ slot: 2, fill: "image", text: "Fewer missed jobs", prompt: "a wall board with jobs ticked off" },
					{ slot: 3, fill: "video", text: "", prompt: "a team leaving the office on time" },
				],
				caption: "",
			});
		},
	});
	assert.deepEqual(plan.slides.map((s) => s.format), ["title", "full_image", "ai_video"]);
	assert.equal(plan.generated, 2);
	// A style built on evidence cannot be made from nothing: another format is chosen, with a note.
	let calls = 0;
	const stack = await planRecipeVideo({
		sources: [],
		request: "make a testimonial stack",
		complete: async () => {
			calls++;
			if (calls === 1) return JSON.stringify({ recipe: "three-reasons" });
			return JSON.stringify({ slots: [1, 2, 3].map((slot) => ({ slot, fill: "slide", text: `Reason ${slot}` })), caption: "" });
		},
	});
	assert.equal(stack.recipe.id, "three-reasons");
	assert.ok(stack.notes.some((n) => /"Testimonial stack" needs footage/.test(n)));
	// With no footage and no readable reply there is nothing to show, and it says so.
	await assert.rejects(planRecipeVideo({ sources: [], request: "pick a style", complete: async () => "not json" }), /couldn't fill/);
});

// ─── Links, bullet slides, motion graphics, footage kinds, one planner ───────

const KEY_POINTS = recipeById("key-points") as StyleRecipe;

test("a saved link decides what follows: the linked answer plays after its question though they share no words", () => {
	const candidates = [
		[cand(1, 0, 4, "is the plan too expensive for a small team")],
		[cand(1, 30, 50, "the plan costs less than one missed job"), cand(2, 60, 80, "we measured it across forty crews last spring")],
		[],
	];
	const links: SlotLink[] = [
		{ a: { source: 0, fromSec: 0, toSec: 4 }, b: { source: 0, fromSec: 60, toSec: 80 }, kind: "question_answer", strength: 0.9 },
	];
	assert.equal(linkBetween(links, candidates[0][0], candidates[1][1])?.kind, "question_answer");
	assert.equal(linkBetween(links, candidates[1][1], candidates[0][0]), null, "a typed link has a direction");
	const pick: RecipePick = {
		slots: [
			{ fill: "clip", candidate: 1, text: "", prompt: "" },
			{ fill: "clip", candidate: 2, text: "", prompt: "" },
			{ fill: null, candidate: null, text: "", prompt: "" },
		],
		caption: "",
	};
	// Without the link the off-subject answer is replaced; with it, it stays.
	assert.equal(guardRecipePick(OBJECTION, pick, candidates, supplyOf(["talking"])).pick.slots[1].candidate, 1);
	assert.equal(guardRecipePick(OBJECTION, pick, candidates, supplyOf(["talking"]), { links }).pick.slots[1].candidate, 2);
});

test("slot candidates: both ends of a saved link are on the board, and the linked one ranks first after its lead", () => {
	const src = source();
	const plain = slotCandidates(QA, [src]);
	const question = plain[0][0];
	const far = plain[1][plain[1].length - 1];
	assert.ok(question && far && plain[1].length >= 2, "the fixture gives the answer slot a choice");
	const links: SlotLink[] = [
		{
			a: { source: 0, fromSec: question.fromSec, toSec: question.toSec },
			b: { source: 0, fromSec: far.fromSec, toSec: far.toSec },
			kind: "question_answer",
			strength: 1,
		},
	];
	const linked = slotCandidates(QA, [src], { links });
	assert.equal(linked[1][0].fromSec, far.fromSec, "the linked answer leads the list");
	assert.match(linked[1][0].why, /answers/);
});

test("a text slide: bullet points, and a moment, a still of it, or a generated picture beside the words", () => {
	const candidates = [[cand(1, 0, 5, "three things changed our pricing")], [cand(1, 20, 34, "we put the price at the top")], [], []];
	const lines = ["Price at the top", "One plan, not four", "A yearly option"];
	const base = { fill: "slide" as const, text: "What changed", prompt: "", lines };
	const reply = (beside: string | null, candidate: number | null) => ({
		slots: [
			{ slot: 1, fill: "clip", candidate: 1 },
			{ slot: 2, fill: "slide", text: "What changed", lines: [...lines, "", "five", "six"], beside, candidate },
			{ slot: 3, fill: null },
			{ slot: 4, fill: null },
		],
		caption: "c",
	});
	const parsed = validateRecipePick(reply("frame", 1), KEY_POINTS, candidates);
	assert.deepEqual(parsed.slots[1].lines?.length, 4, "at most four points are kept");
	assert.equal(parsed.slots[1].beside, "frame");
	assert.equal(validateRecipePick(reply("clip", 9), KEY_POINTS, candidates).slots[1].beside, undefined, "beside a moment that is not there is words alone");

	const src = source();
	const board = (slot: RecipePick["slots"][number], stills?: Array<[number, string]>) => {
		const pick: RecipePick = {
			slots: [{ fill: "clip", candidate: 1, text: "", prompt: "" }, slot, { fill: null, candidate: null, text: "", prompt: "" }, { fill: null, candidate: null, text: "", prompt: "" }],
			caption: "",
		};
		const guarded = guardRecipePick(KEY_POINTS, pick, candidates, supplyOf(["talking"], true));
		return recipeStoryboard(KEY_POINTS, guarded.pick, candidates, [src], { stills: [stills] });
	};
	const bullets = board({ ...base, candidate: null }).slides[1];
	assert.equal(bullets.format, "bullets");
	assert.deepEqual(bullets.lines, lines);

	const frame = board({ ...base, candidate: 1, beside: "frame" }, [[10, "https://x/still-10.jpg"], [26, "https://x/still-26.jpg"]]).slides[1];
	assert.equal(frame.format, "text_and_image");
	assert.equal(frame.imageFrom, "source");
	assert.equal(frame.mediaUrl, "https://x/still-26.jpg", "the still nearest the middle of the moment");

	const noStill = board({ ...base, candidate: 1, beside: "frame" }).slides[1];
	assert.equal(noStill.format, "text_and_video", "with no stored still the moment plays beside the words");
	assert.equal(noStill.fromSec, 20);

	const picture = board({ ...base, candidate: null, beside: "image", prompt: "a price tag on a shop counter" });
	assert.equal(picture.slides[1].format, "text_and_image");
	assert.equal(picture.slides[1].imageFrom, "ai");
	assert.equal(picture.generated, 1);

	// Where generated pictures are not allowed the slide keeps its words.
	const pick: RecipePick = {
		slots: [{ fill: "clip", candidate: 1, text: "", prompt: "" }, { ...base, candidate: null, beside: "image" }, { fill: null, candidate: null, text: "", prompt: "" }, { fill: null, candidate: null, text: "", prompt: "" }],
		caption: "",
	};
	const refused = guardRecipePick(KEY_POINTS, pick, candidates, supplyOf(["talking"], false));
	assert.equal(refused.pick.slots[1].beside, null);
	assert.ok(refused.notes.some((n) => /not allowed/.test(n)));
});

test("an animation slot is a motion graphic: lines build up, a figure counts up, other words pop their key word", () => {
	const recipe = normalizeRecipe({ name: "Numbers", slots: [{ role: "a", fills: ["animation"] }, { role: "b", fills: ["animation"] }, { role: "c", fills: ["animation"] }] }) as StyleRecipe;
	const pick: RecipePick = {
		slots: [
			{ fill: "animation", candidate: null, text: "How it works", prompt: "", lines: ["Upload", "Pick moments", "Publish"] },
			{ fill: "animation", candidate: null, text: "42% more replies", prompt: "" },
			{ fill: "animation", candidate: null, text: "Stop guessing your pricing", prompt: "" },
		],
		caption: "",
	};
	const guarded = guardRecipePick(recipe, pick, [[], [], []], supplyOf([], true));
	const { slides, generated } = recipeStoryboard(recipe, guarded.pick, [[], [], []], []);
	assert.equal(slides[0].graphics?.[0].kind, "step_list");
	assert.deepEqual(slides[0].graphics?.[0].values?.ITEMS, ["Upload", "Pick moments", "Publish"]);
	assert.equal(slides[1].graphics?.[0].kind, "number_counter");
	assert.equal(slides[1].graphics?.[0].values?.STAT, "42%");
	assert.equal(slides[2].graphics?.[0].kind, "keyword_pop");
	assert.equal(slides[2].graphics?.[0].values?.TEXT, "guessing");
	assert.equal(generated, 0, "an animation needs no generated media");
});

test("footage kinds come from the vision index: faces, who is talking, screens, products, b-roll", () => {
	const overview = {
		stepSec: 2,
		stills: [[0, 1, 0], [2, 1, 0], [4, 0, 2], [6, 0, 0], [8, 0, 1], [10, 0, 0]] as Array<[number, number, number]>,
		captions: [
			{ t: 4, end: 6, caption: "A screen recording of a pricing dashboard" },
			{ t: 6, end: 8, caption: "A street at dusk", setting: "city street" },
			{ t: 10, end: 12, caption: "Hills in the morning", setting: "countryside" },
		],
		labels: [{ kind: "product" as const, label: "Acme phone", count: 1, times: [8.5] }],
		text: [{ text: "Pricing", count: 1, spans: [[4, 6]] as Array<[number, number]>, score: 0.9 }],
		turns: [[0, 0, 3.5]] as Array<[number, number, number]>,
	};
	const spans: FootageSpan[] = footageSpansFromOverview(overview);
	assert.deepEqual(footageIn(spans, 0, 4), ["talking", "face", "person"]);
	assert.deepEqual(footageIn(spans, 4, 6), ["screen"]);
	assert.deepEqual(footageIn(spans, 6, 8), ["broll"]);
	assert.ok(footageIn(spans, 8, 10).includes("product"));
	assert.deepEqual(new Set(footageSupplyOf(spans)), new Set(["talking", "face", "person", "broll"]), "two seconds of a kind is not enough to count on");
	assert.equal(footageServes(["talking"], "person"), true);
	assert.equal(footageServes(["broll"], "screen"), false);
	assert.deepEqual(footageSpansFromOverview({ stills: [], captions: [], labels: [], text: [] }), [], "no index, nothing known");
	assert.equal(stillFor([[1, "a"], [9, "b"]], 20, 30), null);

	// The supply reads the index for a file that has one, and the rough guess for one that has not.
	const src = source("HighLevel", { entities: [{ kind: "person", label: "Ada", tSec: 1 }] });
	assert.equal(recipeSupply([src], true).footage.has("face"), true);
	assert.equal(recipeSupply([src], true, [[{ t0: 0, t1: 30, kinds: ["broll"] }]]).footage.has("face"), false);
	assert.equal(recipeSupply([src], true, [[{ t0: 0, t1: 30, kinds: ["broll"] }]]).footage.has("broll"), true);

	// A slot that wants a screen ranks the moment that shows one first.
	const screenFirst = normalizeRecipe({ name: "Show it", slots: [{ role: "screen", footage: "screen", fills: ["clip"], seconds: [2, 30] }, { role: "talk", fills: ["clip"] }] }) as StyleRecipe;
	const plain = slotCandidates(screenFirst, [source()]);
	const last = plain[0][plain[0].length - 1];
	const shown: FootageSpan[] = [{ t0: last.fromSec, t1: last.toSec, kinds: ["screen"] }];
	assert.equal(footageIn(shown, plain[0][0].fromSec, plain[0][0].toSec).includes("screen"), false, "the strongest line is not on a screen");
	const ranked = slotCandidates(screenFirst, [source()], { footage: [shown] });
	assert.equal(footageIn(shown, ranked[0][0].fromSec, ranked[0][0].toSec).includes("screen"), true);
});

test("one planner: hook, body, payoff goes through the style planner and keeps its swaps", async () => {
	const src = source();
	const plan = await planRecipeVideo({
		sources: [src],
		request: "make a hook, body, payoff clip",
		recipeId: HOOK_BODY_PAYOFF_ID,
		complete: async () => "not json",
	});
	assert.equal(plan.recipe.id, HOOK_BODY_PAYOFF_ID);
	assert.equal(plan.review, "heuristic");
	assert.ok(plan.slots.some((s) => s.role === "body" && s.fill === "clip"));
	assert.equal(plan.slots.length, plan.slides.length);
	const meta = recipeDraftMeta(plan, [src]);
	assert.equal(parseRecipeDraftMeta(meta)?.id, HOOK_BODY_PAYOFF_ID);

	const shaped = brandPlanAsRecipe(recipeById(HOOK_BODY_PAYOFF_ID) as StyleRecipe, {
		slides: [
			{ format: "lower_third", title: "Hook", lines: [], fromSec: 50, toSec: 54 },
			{ format: "clip", title: "", lines: [], fromSec: 10, toSec: 40 },
		],
		missing: [],
		caption: "c",
		notes: ["n"],
		review: "model",
		spans: 2,
		parts: [
			{ beat: "hook", source: 0, fromSec: 50, toSec: 54, text: "h", alternates: [{ fromSec: 70, toSec: 74, text: "other", why: "line" }] },
			{ beat: "body", source: 0, fromSec: 10, toSec: 40, text: "b" },
		],
	});
	assert.deepEqual(shaped.slots.map((s) => [s.role, s.slide, s.alternates.length]), [["hook", 0, 1], ["body", 1, 0]]);
	assert.deepEqual(shaped.open, [], "the payoff is optional");
});
