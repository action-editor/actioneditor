import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyPatch,
	INTENT_SCHEMA,
	OUTLINE_SCHEMA,
	PATCH_SCHEMA,
	reviewSchema,
	SHOT_SCHEMA,
	validateIntent,
	validateOutline,
	validatePatch,
	validateReview,
	validateShot,
} from "../lib/ai-director/storyboard-schema";
import { structuredRetryHint } from "../lib/ai-director/structured";
import {
	FORMAT_LABEL,
	formatOf,
	MAX_SLIDES,
	parseSlidePlan,
	SLIDE_FORMATS,
	slidePlanScenes,
	type SlidePlanItem,
} from "../lib/template/components/slide-plan";
import { getKind } from "../lib/template/components/catalog";
import { slidePlanTransition } from "../lib/template/components/slide-plan";
import { shotRatio } from "../lib/ai-director/storyboard-media";

test("every slide format maps to a real component kind with its slots filled", () => {
	const url = "https://cdn.example/talk.mp4";
	const plan = parseSlidePlan([
		{ format: "title", title: "The launch", lines: ["What changed and why"] },
		{ format: "section", title: "Part one" },
		{ format: "bullets", title: "Three things", lines: ["A", "B", "C"] },
		{ format: "title_body", title: "The idea", lines: ["First sentence.", "Second sentence."] },
		{ format: "two_column", title: "Before and after", lines: ["Slow", "Manual", "Fast", "Automatic"] },
		{ format: "quote", title: "A customer", lines: ["It just works."] },
		{ format: "stat", title: "faster renders", stat: "3x", lines: ["Measured over a month"] },
		{ format: "three_up", title: "The plan", lines: ["Plan", "Build", "Post"] },
		{ format: "text_and_image", title: "Picture", lines: ["Left copy"], imageFrom: "source", mediaUrl: "https://cdn.example/a.png", mediaSide: "start" },
		{ format: "clip", title: "Fitted", videoUrl: url, fromSec: 2, toSec: 7, fit: "contain" },
		{ format: "lower_third", title: "Jane Doe", lines: ["Founder"], videoUrl: url, fromSec: 10, toSec: 14 },
		{ format: "cta", title: "Try it", lines: ["Free to start"], cta: "Follow for more" },
	]);
	assert.equal(plan.errors.length, 0);
	assert.equal(plan.slides.length, 12);
	const built = slidePlanScenes(plan.slides);
	assert.equal(built.pending.length, 0);
	assert.deepEqual(
		built.scenes.map((scene) => scene.kind),
		[
			"title",
			"section",
			"title_bullets",
			"title_body",
			"two_column",
			"quote",
			"stat",
			"three_up",
			"split_media_start",
			"fitted_media_title",
			"footage_lower_third",
			"cta",
		],
	);
	for (const scene of built.scenes) {
		const kind = getKind(scene.kind);
		assert.ok(kind, `${scene.kind} is a catalog kind`);
		for (const slot of kind.slots.filter((s) => s.required)) {
			assert.ok(String(scene.values[slot.key] ?? "").length > 0, `${scene.kind}.${slot.key} is filled`);
		}
	}
	assert.equal(built.scenes[0]?.values.SUBTITLE, "What changed and why");
	assert.equal(built.scenes[0]?.duration, 3);
	assert.equal(built.scenes[4]?.values.BODY_LEFT, "Slow\nManual");
	assert.equal(built.scenes[4]?.values.BODY_RIGHT, "Fast\nAutomatic");
	assert.equal(built.scenes[5]?.values.QUOTE, "It just works.");
	assert.equal(built.scenes[5]?.values.ATTRIBUTION, "A customer");
	assert.equal(built.scenes[6]?.values.STAT, "3x");
	assert.equal(built.scenes[6]?.values.LABEL, "faster renders");
	assert.equal(built.scenes[7]?.values.ITEM_3, "Post");
	assert.equal(built.scenes[9]?.sourceIn, 2);
	assert.equal(built.scenes[9]?.duration, 5);
	assert.equal(built.scenes[10]?.values.BODY, "Founder");
	assert.equal(built.scenes[11]?.values.CTA, "Follow for more");
	assert.equal(built.scenes[11]?.values.BODY, "Free to start");
	for (const format of SLIDE_FORMATS) assert.ok(FORMAT_LABEL[format]);
});

test("thin formats fall back to bullets and a stat without a number is an error", () => {
	const plan = parseSlidePlan([
		{ format: "three_up", title: "Only two", lines: ["A", "B"] },
		{ format: "two_column", title: "One line", lines: ["Alone"] },
		{ format: "stat", title: "no number" },
	]);
	assert.equal(plan.slides.length, 2);
	assert.match(plan.errors[0] ?? "", /without the number/);
	const built = slidePlanScenes(plan.slides);
	assert.deepEqual(built.scenes.map((s) => s.kind), ["title_bullets", "title_bullets"]);
	assert.equal(formatOf("Call to Action"), "cta");
	assert.equal(formatOf("big number"), "stat");
	assert.equal(formatOf("name card"), "lower_third");
	assert.equal(formatOf("nonsense"), null);
});

test("a slide with nothing but a title shows it alone, and not a second time as its own bullet", () => {
	const plan = parseSlidePlan([
		{ format: "bullets", title: "Where to park" },
		{ format: "two_column", title: "Two ways in" },
		{ format: "bullets", title: "Where to park", lines: ["Behind the house"] },
	]);
	const shown = (narration?: Parameters<typeof slidePlanScenes>[1]) => slidePlanScenes(plan.slides, narration).scenes;
	assert.deepEqual(shown().map(({ kind, values }) => [kind, values]), [
		["section", { TITLE: "Where to park" }],
		["section", { TITLE: "Two ways in" }],
		["title_bullets", { TITLE: "Where to park", BODY: "Behind the house" }],
	]);
	// Read aloud, the lines come with the words; a title alone has none that could.
	assert.deepEqual(shown({ mode: "read", karaoke: false }).map(({ motion }) => motion), [undefined, undefined, { BODY: { recipe: "with_speech" } }]);
});

test("explain narration does not wait on a script for title and section cards", () => {
	const plan = parseSlidePlan([
		{ format: "title", title: "Opener" },
		{ format: "bullets", title: "Needs words", lines: ["A"] },
	]);
	const built = slidePlanScenes(plan.slides, { mode: "explain", karaoke: true });
	assert.equal(built.pending.length, 1);
	assert.match(built.pending[0]?.reason ?? "", /Slide 2/);
});

test("the schemas are plain JSON Schema the grammar engines take", () => {
	for (const schema of [INTENT_SCHEMA, OUTLINE_SCHEMA, SHOT_SCHEMA, PATCH_SCHEMA, reviewSchema()]) {
		assert.equal(schema.type, "object");
		assert.equal(schema.additionalProperties, false);
		assert.ok(Array.isArray(schema.required));
		// No string-length keywords: lengths are clamped by the validators.
		assert.doesNotMatch(JSON.stringify(schema), /"(maxLength|minLength|pattern)":/);
	}
	const review = reviewSchema(["bullets", "clip"]) as { properties: { slides: { items: { properties: { format: { enum: string[] } } } } } };
	assert.deepEqual(review.properties.slides.items.properties.format.enum, ["bullets", "clip"]);
	assert.match(structuredRetryHint("slides is empty"), /not usable: slides is empty/);
});

test("validators turn model JSON into typed rows and say what is wrong", () => {
	assert.deepEqual(validateIntent({ intent: "slideshow", lengthSeconds: 45, wantsVoice: true, sourceHint: null }), {
		intent: "slideshow",
		lengthSeconds: 45,
		wantsVoice: true,
	});
	assert.throws(() => validateIntent({ intent: "dance" }), /intent must be one of/);
	const outline = validateOutline({ title: "Deck", slides: [{ id: 1, point: "Hook" }, { id: 2, point: "Why" }, { point: "" }] });
	assert.equal(outline.points.length, 2);
	assert.throws(() => validateOutline({ title: "x", slides: [{ id: 1, point: "only" }] }), /at least 2/);
	const shot = validateShot({ title: "T", lines: "one\ntwo", spoken: "Said.", visual: "A desk", stat: "42%" });
	assert.deepEqual(shot.lines, ["one", "two"]);
	assert.equal(shot.stat, "42%");
	assert.throws(() => validateShot({ spoken: "x" }), /needs a title/);
	const review = validateReview({ slides: [{ id: 2, format: "clip", video: "A", fromSec: 1.23, toSec: 9 }, { id: 1, format: "big number" }] });
	assert.equal(review.slides[0]?.fromSec, 1.2);
	assert.equal(review.slides[1]?.format, "stat");
	assert.throws(() => validateReview({ slides: [{ id: 1, format: "hologram" }] }), /unknown format/);
	assert.throws(() => validatePatch({ ops: [{ op: "reorder", index: 2 }] }), /needs to/);
	assert.throws(() => validatePatch({ ops: [{ op: "set_format", index: 1 }] }), /needs a format/);
	assert.throws(() => validatePatch({ ops: [{ op: "rewrite" }] }), /needs the slide's index/);
});

test("a patch reorders, rewrites, re-formats, adds, removes, and resizes a storyboard", () => {
	const slides: SlidePlanItem[] = [
		{ format: "bullets", title: "One", lines: ["a"] },
		{ format: "text_and_image", title: "Two", lines: ["b"], imageFrom: "ai", imagePrompt: "p" },
		{ format: "clip", title: "Three", lines: [], videoFrom: "source", videoUrl: "u", fromSec: 1, toSec: 5 },
	];
	const patch = validatePatch({
		ops: [
			{ op: "reorder", index: 3, to: 1 },
			{ op: "rewrite", index: 1, title: "One!", spoken: "Longer words." },
			{ op: "set_format", index: 2, format: "quote" },
			{ op: "add", title: "Next step", cta: "Join free", format: "cta" },
			{ op: "set_media", index: 3, videoFrom: "ai", videoPrompt: "a drone shot" },
			{ op: "remove", index: 9 },
			{ op: "set_length", seconds: 45 },
		],
	});
	const out = applyPatch(slides, patch);
	assert.equal(out.targetSeconds, 45);
	assert.deepEqual(out.skipped, ["remove: there is no slide 9"]);
	assert.deepEqual(
		out.slides.map((s) => s.title),
		["Three", "One!", "Two", "Next step"],
	);
	assert.equal(out.slides[0]?.videoFrom, "ai");
	assert.equal(out.slides[0]?.videoUrl, undefined);
	assert.equal(out.slides[0]?.videoPrompt, "a drone shot");
	assert.equal(out.slides[1]?.spoken, "Longer words.");
	assert.equal(out.slides[2]?.format, "quote");
	assert.equal(out.slides[2]?.imageFrom, "ai");
	assert.equal(out.slides[3]?.format, "cta");
	assert.equal(out.slides[3]?.cta, "Join free");
	assert.deepEqual(out.slides[3]?.lines, ["Next step"]);
	// The input is untouched.
	assert.equal(slides[0]?.title, "One");
	const built = slidePlanScenes(out.slides);
	assert.equal(built.scenes.at(-1)?.kind, "cta");
});

test("a slide's number stays the one it was shown with through a whole patch", () => {
	const slides: SlidePlanItem[] = ["Hook", "Quote", "Stat", "List", "Ask"].map((title) => ({ format: "bullets", title, lines: [title] }));
	const after = (...ops: Array<Record<string, unknown>>) => {
		const out = applyPatch(slides, validatePatch({ ops }));
		return { order: out.slides.map((s) => s.title).join(" "), skipped: out.skipped };
	};
	const remove = (index: number) => ({ op: "remove", index });
	const move = (index: number, to: number) => ({ op: "reorder", index, to });

	// Drop the quote and move the stat slide to the front. This moved the list.
	assert.equal(after(remove(2), move(3, 1)).order, "Stat Hook List Ask");
	assert.equal(after(move(3, 1), remove(2)).order, "Stat Hook List Ask", "in either order");
	assert.equal(after(remove(1), remove(2)).order, "Stat List Ask");
	assert.equal(after(remove(2), { op: "rewrite", index: 4, title: "What you get" }).order, "Hook Stat What you get Ask");
	// Moves: a swap, two places at once, and the end.
	assert.equal(after(move(2, 4), move(4, 2)).order, "Hook List Stat Quote Ask");
	assert.equal(after(move(4, 2), move(1, 3)).order, "Quote List Hook Stat Ask");
	assert.equal(after(remove(2), move(1, 5)).order, "Stat List Ask Hook");
	assert.equal(after(remove(2), move(5, 4)).order, "Hook Stat Ask List");
	// New slides stand before the slide named, in the order they were asked for, and at the end without one.
	assert.equal(after({ op: "add", index: 3, title: "A" }, { op: "add", index: 3, title: "B" }, remove(3)).order, "Hook Quote A B List Ask");
	assert.equal(after(move(5, 1), { op: "add", index: 3, title: "A" }).order, "Ask Hook Quote A Stat List");
	// A slide added at the end takes the next number, so a later step can name it.
	assert.equal(after({ op: "add", title: "A" }, { op: "rewrite", index: 6, title: "B" }).order, "Hook Quote Stat List Ask B");
	assert.deepEqual(after(remove(2), remove(2)), { order: "Hook Stat List Ask", skipped: ["remove: slide 2 was removed"] });
});

test("a slide for which a plan has no room is not added, and none of the others goes for it", () => {
	const slides: SlidePlanItem[] = Array.from({ length: MAX_SLIDES }, (_, i) => ({ format: "bullets", title: `${i + 1}`, lines: [] }));
	const after = (...ops: Array<Record<string, unknown>>) => {
		const { slides: now, done, skipped } = applyPatch(slides, validatePatch({ ops }));
		return { count: now.length, last: now.at(-1)?.title, done: done.map((step) => step.op), skipped };
	};
	const add = (title: string, index?: number) => ({ op: "add", title, index });
	const noRoom = "add: a plan has at most 12 slides";
	assert.deepEqual(after(add("Parking", 3), { op: "rewrite", index: 1, title: "Hook" }), { count: 12, last: "12", done: ["rewrite"], skipped: [noRoom] });
	// One that goes makes room for one, whichever is named first.
	assert.deepEqual(after(add("Parking"), add("Prices"), { op: "remove", index: 2 }), { count: 12, last: "Parking", done: ["add", "remove"], skipped: [noRoom] });
});

// ─── Clip board ──────────────────────────────────────────────────────────────

import {
	buildClipPickPrompt,
	buildClipScorePrompt,
	CLIP_SCORE_SCHEMA,
	clipBoardWindows,
	clipLinesFromWords,
	clipPickSchema,
	compositeClipScore,
	renderClipBoard,
	spanFromPick,
	validateClipPicks,
	validateClipScore,
} from "../lib/ai-director/clip-board";
import { completeStructuredWith, parseLooseJson, StructuredOutputError } from "../lib/ai-director/structured";
import {
	deckBudget,
	deckReviewFormats,
	heuristicReview,
	loadDeckSources,
	mergeDeckReview,
	snapClip,
	wantsSlideDeck,
	writeSlideDeck,
	type DeckSource,
	type WrittenSlide,
} from "../lib/ai-director/slide-deck";
import { structuredOutputModelOk } from "../lib/llm/backends/model-catalog";

/** Spoken words with no punctuation: a 0.5 s pause after every sixth word, a long one after the twelfth. */
function talk(count: number) {
	const words = [];
	let t = 0;
	for (let i = 0; i < count; i++) {
		words.push({ text: `w${i + 1}`, start: t, end: t + 0.4 });
		t += 0.5;
		if ((i + 1) % 12 === 0) t += 1.5;
		else if ((i + 1) % 6 === 0) t += 0.6;
	}
	return words;
}

test("clip lines break on pauses and sentence ends, never mid-run forever", () => {
	const lines = clipLinesFromWords(talk(36));
	assert.equal(lines.length, 6);
	assert.equal(lines[0].index, 1);
	assert.equal(lines[0].startWordIdx, 0);
	assert.equal(lines[0].endWordIdx, 6);
	assert.equal(lines[5].endWordIdx, 36);
	const punctuated = clipLinesFromWords([
		{ text: "Hello.", start: 0, end: 0.3 },
		{ text: "Next", start: 0.35, end: 0.6 },
		{ text: "one", start: 0.65, end: 0.9 },
	]);
	assert.deepEqual(punctuated.map((l) => l.text), ["Hello.", "Next one"]);
	const runOn = clipLinesFromWords(
		Array.from({ length: 60 }, (_, i) => ({ text: `x${i}`, start: i * 0.3, end: i * 0.3 + 0.25 })),
	);
	assert.ok(runOn.length >= 3, "a run-on speaker still gets lines");
	assert.match(renderClipBoard(lines).split("\n")[1], /^2 \[0:0\d\] w7 w8/);
});

test("board windows overlap and a half-shifted set covers the seams", () => {
	const lines = clipLinesFromWords(talk(120));
	const windows = clipBoardWindows(lines, 40, 8);
	assert.ok(windows.length >= 4, `expected aligned and offset windows, got ${windows.length}`);
	assert.equal(windows[0].first, 1);
	for (const w of windows) {
		assert.equal(w.first, w.lines[0].index);
		assert.equal(w.last, w.lines[w.lines.length - 1].index);
		assert.ok(w.lines.reduce((n, l) => n + (l.endWordIdx - l.startWordIdx), 0) <= 40 + 28);
	}
	assert.deepEqual(clipBoardWindows(lines.slice(0, 3), 400, 50).length, 1);
});

test("picks are held to the window, snapped to lines, and fitted to the length bounds", () => {
	const lines = clipLinesFromWords(talk(72));
	const schema = clipPickSchema(3, 9, 4) as { properties: { clips: { items: { properties: { fromLine: { minimum: number; maximum: number } } }; maxItems: number } } };
	assert.equal(schema.properties.clips.items.properties.fromLine.minimum, 3);
	assert.equal(schema.properties.clips.items.properties.fromLine.maximum, 9);
	assert.equal(schema.properties.clips.maxItems, 4);
	const picks = validateClipPicks(
		{ clips: [{ fromLine: 5, toLine: 3, hook: "w13", title: "A" }, { fromLine: 1, toLine: 2, hook: "", title: "out" }, { fromLine: "8", toLine: 9, hook: "", title: "B" }] },
		3,
		9,
	);
	assert.deepEqual(picks.map((p) => [p.fromLine, p.toLine]), [[3, 5], [8, 9]]);
	assert.throws(() => validateClipPicks({ nope: [] }, 1, 9), /clips must be an array/);
	assert.deepEqual(validateClipPicks({ clips: [] }, 1, 9), []);

	const span = spanFromPick(lines, picks[0], { minSec: 4, maxSec: 90 });
	assert.ok(span);
	assert.equal(span.start_sec, lines[2].start);
	assert.equal(span.end_sec, lines[4].end);
	assert.equal(span.startWordIdx, lines[2].startWordIdx);
	assert.equal(span.endWordIdx, lines[4].endWordIdx);
	assert.match(span.text, /^w13 /);
	// Too long: lines come off the end until it fits.
	const trimmed = spanFromPick(lines, { fromLine: 1, toLine: 12, hook: "", title: "" }, { minSec: 4, maxSec: 20 });
	assert.ok(trimmed && trimmed.end_sec - trimmed.start_sec <= 20);
	// Too short: it grows into the next lines.
	const grown = spanFromPick(lines, { fromLine: 1, toLine: 1, hook: "", title: "" }, { minSec: 8, maxSec: 90 });
	assert.ok(grown && grown.end_sec - grown.start_sec >= 8);
	assert.equal(spanFromPick(lines, { fromLine: 1, toLine: 1, hook: "", title: "" }, { minSec: 500, maxSec: 600 }), null);
});

test("the pick prompt shows the board and the one-call score fills every field", () => {
	const lines = clipLinesFromWords(talk(24));
	const prompt = buildClipPickPrompt({
		window: { lines, first: 1, last: lines.length },
		minSec: 8,
		maxSec: 60,
		maxClips: 3,
		existingClipRanges: [{ start_sec: 0, end_sec: 3 }],
		ideaBrief: "Say FOLDHOME by 8 seconds.",
	});
	assert.match(prompt, /^TRANSCRIPT/);
	assert.match(prompt, /1 \[0:00\] w1 w2/);
	assert.match(prompt, /BRIEF:\nSay FOLDHOME/);
	assert.match(prompt, /ALREADY CLIPPED.*0:00-0:03/);
	assert.match(prompt, /"fromLine":1/);
	const example = (more: Partial<Parameters<typeof buildClipPickPrompt>[0]> = {}) =>
		buildClipPickPrompt({ window: { lines, first: 41, last: 100 }, minSec: 8, maxSec: 60, maxClips: 3, ...more }).match(/"fromLine":(\d+),"toLine":(\d+)/)?.slice(1).map(Number);
	assert.deepEqual(example(), [41, 44], "the window's first lines: models go on after the example and leave out what is before it");
	assert.deepEqual(example({ window: { lines, first: 5, last: 6 } }), [5, 6]);
	assert.deepEqual(example({ exampleLine: 60 }), [60, 63]);
	assert.doesNotMatch(JSON.stringify(CLIP_SCORE_SCHEMA), /"(maxLength|minLength|pattern)":/);
	const score = validateClipScore({ title: '"Why the house wins"', reason: "Clear payoff", hook_quality: 11, completeness: "8", engagement: 6, suggested_platform: "TikTok" });
	assert.equal(score.title, "Why the house wins");
	assert.equal(score.hook_quality, 10);
	assert.equal(score.completeness, 8);
	assert.equal(score.suggested_platform, "tiktok");
	assert.equal(validateClipScore({ title: "x", reason: "", hook_quality: 5, completeness: 5, engagement: 5, suggested_platform: "mastodon" }).suggested_platform, "all");
	assert.throws(() => validateClipScore({ reason: "no title" }), /title/);
	assert.equal(compositeClipScore({ hook_quality: 10, completeness: 10, engagement: 10 }), 1);
	assert.match(buildClipScorePrompt({ text: "the words", durationSec: 22.4, sceneLines: "[0:03] a man at a desk" }), /CLIP \(22 seconds\)[\s\S]*ON SCREEN[\s\S]*a man at a desk/);
});

test("the structured helper retries once with the reason, then reports the raw reply", async () => {
	const prompts: string[] = [];
	const replies = ['```json\n{"n": "two"}\n```', "<think>hm</think> {\"n\": 2}"];
	const out = await completeStructuredWith(
		async (step) => {
			prompts.push(step.prompt);
			return replies.shift() ?? "";
		},
		{
			prompt: "count",
			schema: { type: "object" },
			validate: (raw) => {
				const n = (raw as { n?: unknown }).n;
				if (typeof n !== "number") throw new Error("n must be a number");
				return n;
			},
		},
	);
	assert.equal(out, 2);
	assert.equal(prompts.length, 2);
	assert.match(prompts[1], /not usable: n must be a number/);
	await assert.rejects(
		completeStructuredWith(async () => "nothing here", { prompt: "p", schema: {}, validate: () => 1, retries: 0 }),
		(err: unknown) => err instanceof StructuredOutputError && err.raw === "nothing here" && /not JSON/.test(err.message),
	);
	assert.deepEqual(parseLooseJson('{"a":[1,],}'), { a: [1] });
});

test("the catalog gate admits 3B+ browser models with a 4096 window", () => {
	assert.equal(structuredOutputModelOk("qwen3.5-4b"), true);
	assert.equal(structuredOutputModelOk("Qwen3.5-4B-q4f16_1-MLC"), true);
	assert.equal(structuredOutputModelOk("gemma-3-270m"), false);
	assert.equal(structuredOutputModelOk(null), false);
	assert.equal(structuredOutputModelOk("not-a-model"), false);
});

// ─── Deck writer: profiles, text sources, new formats ─────────────────────────

const talkSource: DeckSource = {
	letter: "A",
	kind: "video",
	durationSec: 60,
	file: { fileId: "f1", provider: "SharedStorage", name: "talk.mp4", url: "https://cdn.example/talk.mp4" },
	lines: [
		{ start: 0, end: 4.2, text: "Here's the hard truth." },
		{ start: 4.5, end: 12.8, text: "In crypto there are gamblers and the house." },
		{ start: 13.1, end: 21.4, text: "Liquidity pools let you be the house." },
		{ start: 21.6, end: 30, text: "And fees are how the house gets paid." },
	],
};

function shot(id: number, title: string, extra: Partial<WrittenSlide> = {}): WrittenSlide {
	return { id, point: title, title, lines: [`${title} one`, `${title} two`, `${title} three`], spoken: `${title} said aloud.`, visual: `${title} picture`, ...extra };
}

test("budget profiles cap AI shots and the cpu profile gets none", () => {
	assert.equal(deckBudget("slideshow", 60, "box").maxAiShots, 3);
	assert.equal(deckBudget("slideshow", 120, "box").maxAiShots, 4);
	assert.equal(deckBudget("slideshow", 60, "gpu4b").maxAiShots, 2);
	assert.equal(deckBudget("slideshow", 60, "cpu4b").maxAiShots, 0);
	assert.equal(deckBudget("slideshow", 60).maxAiShots, 3);
});

test("the review merges the new formats and refuses what it cannot fill", () => {
	const written = [
		shot(1, "Open"),
		shot(2, "Chapter"),
		shot(3, "Growth", { stat: "3x" }),
		shot(4, "Nothing numeric"),
		shot(5, "Compare"),
		shot(6, "Thin", { lines: ["only one"] }),
		shot(7, "Words", { lines: ["It just works."] }),
		shot(8, "Name card"),
		shot(9, "Close"),
	];
	const slides = mergeDeckReview(
		written,
		{
			slides: [
				{ id: 1, format: "title" },
				{ id: 2, format: "section" },
				{ id: 3, format: "stat" },
				{ id: 4, format: "stat" },
				{ id: 5, format: "three_up" },
				{ id: 6, format: "two_column" },
				{ id: 7, format: "quote" },
				{ id: 8, format: "lower_third", video: "A", fromSec: 4.4, toSec: 12.9 },
				{ id: 9, format: "cta" },
			],
		},
		[talkSource],
		deckBudget("slideshow", 90),
	);
	assert.deepEqual(
		slides.map((s) => s.format),
		["title", "section", "stat", "bullets", "three_up", "bullets", "quote", "lower_third", "cta"],
	);
	assert.deepEqual(slides[0].lines, ["Open one"]);
	assert.deepEqual(slides[1].lines, []);
	assert.equal(slides[2].stat, "3x");
	assert.equal(slides[7].videoUrl, "https://cdn.example/talk.mp4");
	assert.equal(slides[7].fromSec, 4.5);
	assert.equal(slides[7].toSec, 12.8);
	assert.deepEqual(slides[7].lines, ["Name card one"]);
	for (const slide of slides) assert.ok(SLIDE_FORMATS.includes(slide.format));
	// A number found in the lines serves a stat slide the writer did not mark.
	const found = mergeDeckReview([shot(1, "A"), shot(2, "B", { lines: ["Revenue grew 42% in a year"] }), shot(3, "C")], { slides: [{ id: 1, format: "bullets" }, { id: 2, format: "stat" }, { id: 3, format: "bullets" }] }, []);
	assert.equal(found[1].format, "stat");
	assert.equal(found[1].stat, "42%");
});

test("AI shots past the budget become pictures; clip rules bend per mode", () => {
	const written = [1, 2, 3, 4, 5, 6].map((id) => shot(id, `S${id}`));
	const review = {
		slides: [
			{ id: 1, format: "ai_video", video: "ai", videoPrompt: "a door opens" },
			{ id: 2, format: "ai_video", video: "ai", videoPrompt: "coins fall" },
			{ id: 3, format: "text_and_video", video: "ai", videoPrompt: "a vault" },
			{ id: 4, format: "bullets" },
			{ id: 5, format: "clip", video: "A", fromSec: 0, toSec: 12.8 },
			{ id: 6, format: "clip", video: "A", fromSec: 13, toSec: 30 },
		],
	};
	const capped = mergeDeckReview(written, review, [talkSource], deckBudget("slideshow", 60, "gpu4b"));
	assert.deepEqual(capped.slice(0, 3).map((s) => s.format), ["ai_video", "ai_video", "text_and_image"]);
	const none = mergeDeckReview(written, review, [talkSource], deckBudget("slideshow", 60, "cpu4b"));
	assert.deepEqual(none.slice(0, 3).map((s) => s.format), ["full_image", "full_image", "text_and_image"]);
	// Slideshow rules: the second clip touches the first and follows it, so it becomes a picture.
	assert.deepEqual(capped.slice(4).map((s) => s.format), ["clip", "text_and_image"]);
	// Clip-mode rules: adjacent clips and touching spans are fine, overlapping ones are not.
	const loose = mergeDeckReview(written, review, [talkSource], { ...deckBudget("slideshow", 60), maxClips: 4 }, { adjacentClips: true, gapSeconds: 0 });
	assert.deepEqual(loose.slice(4).map((s) => s.format), ["clip", "clip"]);
	assert.equal(loose[5].fromSec, 13.1);
	const overlapping = mergeDeckReview(
		written.slice(0, 2),
		{ slides: [{ id: 1, format: "clip", video: "A", fromSec: 0, toSec: 12.8 }, { id: 2, format: "clip", video: "A", fromSec: 4.5, toSec: 21.4 }] },
		[talkSource],
		deckBudget("slideshow", 60),
		{ adjacentClips: true, gapSeconds: 0 },
	);
	assert.deepEqual(overlapping.map((s) => s.format), ["clip", "text_and_image"]);
	// snapClip honors a caller's maximum.
	assert.equal(snapClip(talkSource, 0, 30, 20), null);
	assert.deepEqual(snapClip(talkSource, 0, 30, 60), { fromSec: 0, toSec: 30 });
});

test("the heuristic review alternates pictures, keeps a found stat, and closes on an ask", () => {
	const written = [shot(1, "A"), shot(2, "B"), shot(3, "C", { stat: "12k" }), shot(4, "D")];
	const slides = heuristicReview(written, deckBudget("slideshow", 40));
	assert.deepEqual(slides.map((s) => s.format), ["bullets", "text_and_image", "stat", "cta"]);
	assert.deepEqual(heuristicReview(written.slice(0, 3)).map((s) => s.format), ["bullets", "text_and_image", "stat"]);
});

test("text sources join the deck and let a URL request through", () => {
	assert.equal(wantsSlideDeck("Make a slideshow from https://example.com"), false);
	assert.equal(wantsSlideDeck("Make a slideshow from https://example.com", undefined, { textSources: true }), true);
	assert.deepEqual(deckReviewFormats([]).includes("clip"), false);
	assert.deepEqual(deckReviewFormats([talkSource]).includes("lower_third"), true);
});

test("a text source becomes a lettered source with its pictures, ahead of the files", async () => {
	const sources = await loadDeckSources(
		[talkSource.file],
		async () => ({ words: [{ text: "Hello", start: 0, end: 0.5 }, { text: "world.", start: 0.6, end: 1 }], durationSec: 30 }),
		[{ title: "Pricing page", text: "  Plans start   at $9. ", url: "https://example.com/pricing", imageUrls: ["https://example.com/hero.png"] }],
	);
	assert.deepEqual(sources.map((s) => [s.letter, s.kind]), [["A", "text"], ["B", "image"], ["C", "video"]]);
	assert.equal(sources[0].text, "Plans start at $9.");
	assert.equal(sources[1].file.url, "https://example.com/hero.png");
});

test("the cpu profile writes slides one at a time, skips the review, and still returns a deck", async () => {
	const asked: string[] = [];
	let inFlight = 0;
	let maxInFlight = 0;
	const deck = await writeSlideDeck({
		request: "Make 3 slides about DeFi",
		profile: "cpu4b",
		complete: async (step) => {
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await new Promise((r) => setTimeout(r, 2));
			inFlight--;
			asked.push(step.systemPrompt.startsWith("You plan") ? "outline" : step.systemPrompt.startsWith("You write") ? "slide" : "review");
			assert.ok(step.schema && typeof step.schema === "object", "every call carries a schema");
			if (step.systemPrompt.startsWith("You plan")) {
				return JSON.stringify({ title: "DeFi", slides: [{ id: 1, point: "hook" }, { id: 2, point: "pools" }, { id: 3, point: "start" }] });
			}
			return "not json at all";
		},
		loadTranscript: async () => null,
	});
	// Each slide call failed twice (one retry), then fell back to the point itself.
	assert.deepEqual(asked, ["outline", "slide", "slide", "slide", "slide", "slide", "slide"]);
	assert.equal(maxInFlight, 1);
	assert.equal(deck.review, "heuristic");
	assert.equal(deck.profile, "cpu4b");
	assert.equal(deck.budget.maxAiShots, 0);
	assert.deepEqual(deck.written.map((s) => s.title), ["hook", "pools", "start"]);
	assert.equal(deck.slides.length, 3);
});

test("a box deck retries a bad outline with the reason and reads the review through its schema", async () => {
	const outlines: string[] = [];
	const deck = await writeSlideDeck({
		request: "Make 3 slides about DeFi",
		complete: async (step) => {
			if (step.systemPrompt.startsWith("You plan")) {
				outlines.push(step.prompt);
				if (outlines.length === 1) return '{"title":"DeFi","slides":[]}';
				return JSON.stringify({ title: "DeFi", slides: [{ id: 1, point: "hook" }, { id: 2, point: "pools" }, { id: 3, point: "start" }] });
			}
			if (step.systemPrompt.startsWith("You write")) {
				return JSON.stringify({ title: "A slide", lines: ["one", "two", "three"], spoken: "Two sentences.", visual: "a picture", stat: null });
			}
			assert.ok(JSON.stringify(step.schema).includes('"cta"'));
			return JSON.stringify({ slides: [{ id: 1, format: "title" }, { id: 2, format: "three_up" }, { id: 3, format: "cta" }] });
		},
		loadTranscript: async () => null,
	});
	assert.equal(outlines.length, 2);
	assert.match(outlines[1], /not usable: slides needs at least 2/);
	assert.equal(deck.review, "model");
	assert.deepEqual(deck.slides.map((s) => s.format), ["title", "three_up", "cta"]);
});

// ─── Intent router, storyboard flow helpers, editor patch adoption ───────────

import { detectIntent, detectIntentHeuristic, wantsPipeline } from "../lib/ai-director/intent";
import {
	buildStoryboard,
	commitSlidePlanArgs,
	buildPatchPrompt,
	deckSlidePlanArgs,
	describeStoryboardReply,
	runStoryboardTurn,
	storyboardCardFromArgs,
} from "../lib/ai-director/storyboard-flow";
import { setOwnKeysState } from "../lib/llm/own-keys/client";
import { trimDeckToTarget, withNewSlide } from "../lib/ai-director/deck-length";
import { slideNeeds, withScripts } from "../lib/template/components/slide-plan";
import { buildPatchDeckPrompt, opsFromPatch, patchCanSay } from "../lib/ai-director/interpreter";
import { decoderSafeSchema, toolPickSchemaFor, BROWSER_TOOL_ALLOW_LIST } from "../lib/ai-director/agent-loop";

test("the regex router reads the common requests without a model", () => {
	const intent = (text: string, ctx = {}) => detectIntentHeuristic(text, ctx)?.intent ?? null;
	assert.equal(intent("Make a 45 second slideshow about our pricing with a voice"), "slideshow");
	assert.deepEqual(detectIntentHeuristic("Make a 45 second slideshow about pricing with a voice"), {
		intent: "slideshow",
		lengthSeconds: 45,
		wantsVoice: true,
	});
	assert.equal(intent("Make a slideshow from https://example.com/post"), null);
	assert.equal(intent("Make a slideshow from https://example.com/post", { hasTextSources: true }), "slideshow");
	assert.equal(intent("Clip the best moments from my video"), "clip");
	assert.equal(intent("Find the best hooks in this talk"), "clip");
	assert.equal(intent("Post it to TikTok and X on Friday at 6"), "publish");
	assert.equal(intent("Schedule the approved videos"), "publish");
	assert.equal(intent("Make an AI talking video about our launch"), "talking_avatar");
	assert.equal(intent("How do I add a logo?"), "question");
	assert.equal(intent("What is ripple delete"), "question");
	assert.equal(intent("Change the title on slide 2 to Why it works"), "edit");
	assert.equal(intent("Make the captions bold"), "edit");
	assert.equal(intent("Add graphics to this"), "edit");
	assert.equal(intent("add motion graphics"), "edit");
	assert.equal(intent("Animate it with a floating clip"), "edit");
	assert.equal(intent("Make the key words pop in"), "edit");
	assert.equal(intent("Animate this picture"), "edit");
	assert.equal(intent("How do I add graphics?"), "question");
	assert.equal(intent("hello there"), null);
	assert.equal(wantsPipeline("create a video about cats"), true);
	assert.equal(wantsPipeline("what time is it"), false);
	assert.equal(wantsPipeline("haz un video de mi producto"), true);
	assert.equal(wantsPipeline("¿cómo exporto?"), false);
});

test("the model fallback fills the intent schema and an unreadable reply becomes an edit", async () => {
	const asked: Array<Record<string, unknown> | undefined> = [];
	const out = await detectIntent("hmm the thing we talked about", { hasFiles: true }, async (step) => {
		asked.push(step.schema);
		return '{"intent":"clip","lengthSeconds":null,"wantsVoice":null,"sourceHint":"the talk"}';
	});
	assert.deepEqual(out, { intent: "clip", sourceHint: "the talk" });
	assert.equal(asked.length, 1);
	assert.equal(asked[0]?.type, "object");
	const fallback = await detectIntent("zzz", {}, async () => "no");
	assert.deepEqual(fallback, { intent: "edit" });
	// A regex hit never asks the model.
	let calls = 0;
	await detectIntent("Clip the best moments", {}, async () => {
		calls++;
		return "{}";
	});
	assert.equal(calls, 0);
});

test("the card is read from slide_plan args and described without a model", () => {
	const args = deckSlidePlanArgs(
		{
			title: "DeFi in a minute",
			slides: [
				{ format: "title", title: "DeFi", lines: ["The house always wins"], spoken: "Here is the hard truth." },
				{ format: "text_and_image", title: "Pools", lines: ["Be the house"], imageFrom: "ai", imagePrompt: "a vault", spoken: "Pools pay you." },
				{ format: "clip", title: "In his words", videoUrl: "https://cdn.example/talk.mp4", fromSec: 4.5, toSec: 12.8 },
				{ format: "ai_video", title: "The vault", videoFrom: "ai", videoPrompt: "a vault door opens", spoken: "Your money, working." },
				{ format: "cta", title: "Start small", lines: ["Try one pool"], spoken: "Start with one." },
			],
		},
		"pipe-1",
		{ groupId: "grp-1", ratios: ["9:16"] },
	);
	assert.equal(args.pipelineId, "pipe-1");
	assert.equal(args.groupId, "grp-1");
	assert.equal(args.narration, "explain");
	assert.equal(args.commit, false);
	const card = storyboardCardFromArgs(args, { targetSeconds: 45, profile: "gpu4b", review: "model" });
	assert.equal(card.title, "DeFi in a minute");
	assert.equal(card.slides.length, 5);
	assert.deepEqual(card.ratios, ["9:16"]);
	assert.equal(card.narration.mode, "explain");
	assert.equal(card.narration.voiceId, "af_heart", "a narrated card starts with the default voice");
	assert.deepEqual(
		card.pending.map((p) => p.index),
		[1, 3],
		"the AI picture and the AI shot wait for their media",
	);
	assert.ok(card.estimatedSeconds > 20);
	const reply = describeStoryboardReply(card, { fresh: true });
	assert.match(reply, /^Here's a 5-slide plan for about \d:\d\d: "DeFi in a minute"\./);
	assert.match(reply, /1 uses a clip from your videos, 1 gets an AI picture, 1 is a short AI shot/);
	// AI shots no longer block the card: the media stage generates them on Build.
	assert.match(reply, /2 AI shots will be generated when you press Build/);
	// The default voice is already on the card, so nothing asks for one.
	assert.match(reply, /Change anything on the card, then press Generate & build\.$/);
	assert.doesNotMatch(reply, /AI voice explain each slide/);
	const voiced = storyboardCardFromArgs({ ...args, voiceId: "af_heart" });
	assert.match(describeStoryboardReply(voiced, { fresh: false }), /^Updated: 5 slides[\s\S]*press Build\./);
	const prompt = buildPatchPrompt(card.slides, "swap slides 2 and 3");
	assert.match(prompt, /^PLAN:\n1\. title "DeFi"/);
	assert.match(prompt, /3\. clip \[clip\] "In his words"/);
	assert.match(prompt, /USER: swap slides 2 and 3/);
});

/** A plan of four slides with a voice that explains each in so many words, and one more as the card's button adds it. */
function withOneMore(words = 12) {
	const slides = ["Hook", "Prices", "Hours", "Where"].map((title) => ({ format: "bullets", title, lines: [title], spoken: `${"word ".repeat(words)}.` }));
	const args: Record<string, unknown> = { name: "Our shop", slides, narration: "explain", targetSeconds: 20 };
	const card = storyboardCardFromArgs(args);
	return { card, more: { ...args, ...withNewSlide(card) } as Record<string, unknown> & { slides: SlidePlanItem[] } };
}

test("a slide added on the card has its place from the start, and nothing is built or made for the plan until something is on it", async () => {
	const { more } = withOneMore();
	const now = storyboardCardFromArgs(more);
	assert.deepEqual(now.slides.map((s) => s.title), ["Hook", "Prices", "Hours", "Where", ""]);
	assert.deepEqual(now.pending, [{ index: 4, reason: "Slide 5 is empty: write something on it, or remove it." }]);
	assert.equal(now.targetSeconds, 25, "as much longer as a slide is");
	const long = withOneMore(40);
	assert.ok(long.card.estimatedSeconds > 60);
	assert.equal(long.more.targetSeconds, 25, "also when the voice says more than fits, and is cut to what was asked for");
	assert.match(describeStoryboardReply(now, { fresh: false }), / Before it can build: Slide 5 is empty: write something on it, or remove it\. Change/);

	// Said before the AI picture of another slide is made, in words that say all of it.
	more.slides[1] = { ...more.slides[1], format: "text_and_image", imageFrom: "ai" };
	more.slides[3] = { ...more.slides[3], format: "stat" };
	const turn = await buildStoryboard({ message: "Build it", request: "Build it" } as never, more, "");
	assert.equal(turn.reply, "Before I can build: Slide 4 needs its number; Slide 5 is empty: write something on it, or remove it.");
	assert.deepEqual([turn.slideDraft, turn.waiting, turn.backgroundJobs], [more, true, undefined]);
	assert.deepEqual(turn.storyboard?.slides.map((s) => s.format), ["bullets", "text_and_image", "bullets", "stat", "bullets"]);

	const needs = (slide: Partial<SlidePlanItem>) => slideNeeds({ format: "bullets", title: "", lines: [], ...slide });
	assert.deepEqual([needs({}), needs({ title: "Parking" }), needs({ lines: ["Behind the house"] }), needs({ format: "cta", cta: "Call us" })], ["words", null, null, null]);
	assert.deepEqual([needs({ format: "stat", title: "Spaces" }), needs({ format: "stat", stat: "40" })], ["number", null]);
	assert.deepEqual([needs({ format: "full_image" }), needs({ format: "clip" }), needs({ format: "text_and_image" })], [null, null, "words"]);
	// A model or an AI app is told of a big number without one, as before.
	assert.equal(parseSlidePlan(more.slides).slides.length, 4);
});

test("the voice reads a slide that was added without a script, and says all of it", () => {
	const { more } = withOneMore();
	more.slides[4] = { format: "bullets", title: "Parking", lines: ["Behind the house", "Free all day"] };
	const ready = storyboardCardFromArgs(more);
	assert.deepEqual(ready.pending, []);
	const said = withScripts(ready.slides, ready.narration);
	assert.equal(said[4]?.spoken, "Parking. Behind the house. Free all day");
	const long = { ...more, slides: [...more.slides.slice(0, 4), { ...more.slides[4], lines: ["word ".repeat(30)] }] };
	assert.ok(storyboardCardFromArgs(long).estimatedSeconds > ready.estimatedSeconds + 5, "and the plan is as long as that takes");
	assert.deepEqual(said.slice(0, 4), ready.slides.slice(0, 4), "the others say what was written for them");
	assert.deepEqual(trimDeckToTarget(said, ready.narration, ready.targetSeconds).changed, [], "and lose nothing for it");
	assert.equal(withScripts(ready.slides, { ...ready.narration, mode: "read" }), ready.slides);
	// Silent by itself, or a picture with nothing to read.
	const quiet: SlidePlanItem[] = [{ format: "title", title: "Our shop", lines: [] }, { format: "full_image", title: "", lines: [] }];
	assert.deepEqual(withScripts(quiet, ready.narration).map((s) => s.spoken), [undefined, undefined]);
	// Who types a script may begin with any word. A model that says "read" means how, not what.
	more.slides[4].spoken = "read";
	assert.equal(storyboardCardFromArgs(more).slides[4]?.spoken, "read");
	assert.equal(parseSlidePlan(more.slides).slides[4]?.spoken, undefined);
});

test("slides asked for in the chat make the plan longer as well, and only the ones that were added are told of", async () => {
	const page = globalThis as { window?: unknown; fetch: typeof fetch };
	const { fetch: before } = page;
	const ops: Array<Record<string, unknown>> = [];
	const ask = async (slideDraft: Record<string, unknown>) => {
		const turn = await runStoryboardTurn({ message: "Add slides about parking", request: "Add slides about parking", slideDraft });
		assert.ok(turn?.storyboard);
		return { said: turn.reply.split(" Updated: ")[0], card: turn.storyboard, draft: turn.slideDraft };
	};
	page.window = { localStorage: { getItem: (key: string) => (key === "ec.directorModel" ? "ownkey" : null), setItem: () => {} } };
	setOwnKeysState({ configured: true, providers: [{ id: "anthropic", label: "Claude", keyUrl: "", connected: true, hint: "abcd", status: "ok", lastError: null }], uses: { director: { provider: "anthropic", model: "claude-sonnet-4-5" } } });
	page.fetch = (async (url: unknown) => Response.json(String(url).includes("/own-key/") ? { text: JSON.stringify({ ops }) } : { result: { ok: true, committed: false, plan: "" } })) as typeof fetch;
	try {
		const { more } = withOneMore();
		ops.push({ op: "add", title: "Parking", lines: ["Behind the house"], spoken: "word ".repeat(40) });
		const { slides, ...plan } = more;
		const four = { ...plan, slides: slides.slice(0, 4) };
		const longer = await ask(four);
		assert.equal(longer.said, "Added a slide at the end.");
		assert.equal(longer.card.targetSeconds, longer.card.estimatedSeconds);
		assert.equal(longer.draft?.targetSeconds, longer.card.estimatedSeconds);
		const added = longer.card.estimatedSeconds - storyboardCardFromArgs(four).estimatedSeconds;
		assert.ok(added > 10);

		// The voice says more than fits in the length asked for: that is kept, with the new slide on top.
		const { card: tooLong } = withOneMore(40);
		const kept = await ask({ ...plan, targetSeconds: 20, slides: tooLong.slides });
		assert.deepEqual([kept.card.slides.length, kept.card.targetSeconds, kept.draft?.targetSeconds], [5, 20 + added, 20 + added]);

		const full = { ...plan, slides: Array.from({ length: MAX_SLIDES }, () => slides[0]) };
		const same = await ask(full);
		assert.deepEqual([same.said, same.card.slides.length, same.draft?.targetSeconds], ["Skipped add: a plan has at most 12 slides.", 12, plan.targetSeconds]);
	} finally {
		page.fetch = before;
		setOwnKeysState(null);
		delete page.window;
	}
});

test("the editor interpreter maps patch steps onto deck ops and leaves styling to the op grammar", () => {
	const deck = {
		topic: "DeFi",
		themeId: "dark",
		background: "#000",
		slideCount: 3,
		slides: [
			{ i: 0, kind: "title", heading: "Hook", body: "" },
			{ i: 1, kind: "content", heading: "Pools", body: "Be the house" },
			{ i: 2, kind: "cta", heading: "Start", body: "Try one" },
		],
	};
	assert.equal(patchCanSay("move slide 3 before slide 1"), true);
	assert.equal(patchCanSay("make the background dark blue"), false);
	assert.equal(patchCanSay("change the font on slide 2"), false);
	assert.match(buildPatchDeckPrompt(deck, "shorten slide 2"), /2\. \[content\] "Pools" — Be the house[\s\S]*USER: shorten slide 2/);
	const ops = opsFromPatch(
		{
			ops: [
				{ op: "reorder", index: 3, to: 1 },
				{ op: "rewrite", index: 2, title: "Liquidity pools", lines: ["You are the house", "Fees flow to you"] },
				{ op: "remove", index: 9 },
				{ op: "add", title: "Risks", lines: ["Impermanent loss"] },
				{ op: "set_format", index: 1, format: "stat" },
				{ op: "set_length", seconds: 30 },
			],
		},
		deck,
	);
	assert.deepEqual(ops, [
		{ op: "move_slide", index: 2, to: 0 },
		{ op: "edit_slide_text", index: 1, heading: "Liquidity pools", body: "You are the house\nFees flow to you" },
		{ op: "add_slide", heading: "Risks", body: "Impermanent loss" },
	]);
});

test("several changes to the open deck land on the slides the user saw", async () => {
	const { commitPendingClipHistory, useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { executeOps, readDeckSpec } = await import("../lib/ai-director/ops");
	const { mergeExtensionBlocksIntoProject } = await import("../lib/editor/ext-sync");
	const track = { id: "deck-titles", type: "text", name: "Titles", clips: [], transitions: [], locked: false, hidden: false, muted: false, solo: false };
	const project = useProjectStore.getState().project;
	useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, tracks: [track] } } as never });

	/** A deck of these titles, 2 s each, then what `ops` leave of it. */
	const after = async (...ops: Parameters<typeof executeOps>[0]) => {
		const slides = ["Hook", "Quote", "Stat", "List", "Ask"].map((heading, index) => {
			const clip = useProjectStore.getState().createTextClip("deck-titles", index * 2, heading, 2);
			assert.ok(clip, "a title on the timeline");
			return { index, kind: "content" as const, heading, body: "", startTime: index * 2, duration: 2, headingClipId: clip.id };
		});
		const live = useProjectStore.getState().project;
		mergeExtensionBlocksIntoProject(live as never, {
			deckSpec: { topic: "Deck", themeId: "dark", tracks: { heading: "deck-titles" }, slides },
		});
		useProjectStore.setState({ project: { ...live } });
		const done = await executeOps(ops, { context: {} as never });
		const deck = readDeckSpec();
		assert.ok(deck);
		assert.equal(JSON.stringify(deck).includes("shown"), false, "the numbers kept for this message are not saved");
		assert.deepEqual(deck.slides.map((s) => s.index), deck.slides.map((_, i) => i));
		const onTimeline = deck.slides.map((s) => {
			const title = useProjectStore.getState().getTextClip(s.headingClipId ?? "");
			assert.equal(title?.startTime, s.startTime, `${s.heading} starts where its slide does`);
			return title?.text;
		});
		assert.deepEqual(onTimeline, deck.slides.map((s) => s.heading));
		return { order: onTimeline.join(" "), said: done.summary };
	};

	const removeThenMove = await after({ op: "remove_slide", index: 1 }, { op: "move_slide", index: 2, to: 0 });
	assert.equal(removeThenMove.order, "Stat Hook List Ask");
	// The reply names the slide by the number the user used for it.
	const moveThenEdit = await after({ op: "move_slide", index: 2, to: 0 }, { op: "edit_slide_text", index: 1, heading: "Quoted" });
	assert.equal(moveThenEdit.order, "Stat Hook Quoted List Ask");
	assert.match(moveThenEdit.said, /Updated slide 2 text/);
	const swap = await after({ op: "move_slide", index: 1, to: 3 }, { op: "move_slide", index: 3, to: 1 });
	assert.equal(swap.order, "Hook List Stat Quote Ask");
	const replaced = await after({ op: "remove_slide", index: 1 }, { op: "add_slide", at: 1, heading: "New" }, { op: "remove_slide", index: 4 });
	assert.equal(replaced.order, "Hook New Stat List");
	assert.equal((await after({ op: "reorder_slides", order: [2, 0, 1] })).order, "Stat Hook Quote List Ask");

	// "Undo this" takes back the message, and not the edit the user made before it.
	const titles = () => useProjectStore.getState().getAllTextClips().map((c) => `${c.text} ${c.startTime}`);
	const own = useProjectStore.getState().createTextClip("deck-titles", 20, "Mine", 2);
	useProjectStore.getState().updateTextContent(own?.id ?? "", "Mine, edited");
	await after();
	commitPendingClipHistory();
	const before = titles();
	const done = await executeOps([{ op: "remove_slide", index: 1 }, { op: "move_slide", index: 3, to: 0 }, { op: "edit_slide_text", index: 2, heading: "New" }], { context: {} as never });
	assert.notDeepEqual(titles(), before);
	assert.equal(done.undoSteps, 1);
	await useProjectStore.getState().undo();
	assert.deepEqual([...titles()].sort(), [...before].sort());
	assert.ok(titles().includes("Mine, edited 20"));
});

test("a browser model picks from the allow-list and tool schemas lose what decoders reject", () => {
	const pick = toolPickSchemaFor(BROWSER_TOOL_ALLOW_LIST) as { properties: { tool: { enum: unknown[] } } };
	assert.ok(pick.properties.tool.enum.includes("editor_set_text"));
	assert.ok(pick.properties.tool.enum.includes(null));
	assert.ok(BROWSER_TOOL_ALLOW_LIST.length < 40);
	const cleaned = decoderSafeSchema({
		type: "object",
		properties: {
			url: { type: "string", format: "uri", default: "x" },
			nested: { type: "object", properties: { when: { type: "string", format: "date-time" } } },
			ref: { $ref: "#/x" },
		},
	}) as { properties: Record<string, Record<string, unknown>> };
	assert.equal(cleaned.properties.url.format, undefined);
	assert.equal(cleaned.properties.url.default, undefined);
	assert.equal((cleaned.properties.nested.properties as Record<string, Record<string, unknown>>).when.format, undefined);
	assert.deepEqual(cleaned.properties.ref, {});
});

// ─── Sources that were only selected on the pipeline are not the subject ─────

import { buildDeckReviewPrompt, deckLinesFromWords, sourceStance, writerSources } from "../lib/ai-director/slide-deck";
import { stripThinkBlocks } from "../lib/llm/backends/webllm-backend";

const pipelineVideo = {
	fileId: "jordan-50",
	provider: "SharedStorage",
	name: "Jordan-50.mp4",
	url: "https://example.com/jordan-50.mp4",
	contentType: "video/mp4",
};

test("pipeline files are material unless the user picked them or points at their footage", () => {
	assert.equal(sourceStance("Make a 45 second slideshow about Action Editor", "pipeline"), "material");
	assert.equal(sourceStance("Make a 45 second slideshow about Action Editor", "picked"), "subject");
	assert.equal(sourceStance("Make a 45 second slideshow about Action Editor", "none"), "subject");
	assert.equal(sourceStance("Make a 45 second slideshow about Action Editor", undefined), "subject");
	assert.equal(sourceStance("Make a slideshow from my videos", "pipeline"), "subject");
	assert.equal(sourceStance("Turn this footage into a 30 second deck", "pipeline"), "subject");
	assert.equal(sourceStance("Make the video 45 seconds", "pipeline"), "material");
	const text: DeckSource = { letter: "A", file: { fileId: "p", provider: "Text", name: "Pricing" }, kind: "text", lines: [], durationSec: 0, text: "Plans start at $9." };
	assert.deepEqual(writerSources([text, talkSource], "material").map((s) => s.kind), ["text"]);
	assert.deepEqual(writerSources([text, talkSource], "subject").map((s) => s.kind), ["text", "video"]);
});

test("a slideshow about a subject never sees the pipeline's unrelated videos, in writing or in review", async () => {
	const prompts: Record<string, string[]> = { outline: [], slide: [], review: [] };
	const run = (filesFrom: "pipeline" | "picked") =>
		writeSlideDeck({
			request: "Make 3 slides about Action Editor",
			files: [pipelineVideo],
			filesFrom,
			complete: async (step) => {
				const kind = step.systemPrompt.startsWith("You plan") ? "outline" : step.systemPrompt.startsWith("You write") ? "slide" : "review";
				prompts[kind].push(step.prompt);
				if (kind === "outline") {
					return JSON.stringify({ title: "Action Editor", slides: [{ id: 1, point: "hook" }, { id: 2, point: "how" }, { id: 3, point: "start" }] });
				}
				if (kind === "slide") {
					return JSON.stringify({ title: "A slide", lines: ["one", "two"], spoken: "Two sentences.", visual: "a picture", stat: null });
				}
				return JSON.stringify({ slides: [{ id: 1, format: "title" }, { id: 2, format: "bullets" }, { id: 3, format: "cta" }] });
			},
			loadTranscript: async () => ({
				words: [
					{ text: "the", start: 0, end: 0.2 },
					{ text: "gamblers", start: 0.3, end: 0.8 },
					{ text: "and", start: 0.9, end: 1 },
					{ text: "the", start: 1.1, end: 1.2 },
					{ text: "house.", start: 1.3, end: 1.8 },
				],
				durationSec: 20,
			}),
		});
	await run("pipeline");
	assert.equal(prompts.outline.length, 1);
	assert.doesNotMatch(prompts.outline[0], /gamblers|WHAT THE SOURCES SAY|Build on what the sources say/);
	assert.ok(prompts.slide.every((p) => !/gamblers|SOURCES SAY/.test(p)));
	assert.doesNotMatch(prompts.review[0], /gamblers|SOURCES \(times/);
	assert.ok(!JSON.stringify(prompts.review[0]).includes('"clip"'), "nothing offered to clip from");

	prompts.outline = [];
	prompts.slide = [];
	prompts.review = [];
	await run("picked");
	assert.match(prompts.outline[0], /gamblers/);
	assert.match(prompts.outline[0], /Build on what the sources say/);
	assert.match(prompts.review[0], /gamblers/);
});

test("the review prompt fits the question queue's 12,000-character cap with six long transcripts", () => {
	const words = Array.from({ length: 900 }, (_, i) => ({ text: `word${i}`, start: i * 0.4, end: i * 0.4 + 0.3 }));
	const sources: DeckSource[] = Array.from({ length: 6 }, (_, i) => ({
		letter: String.fromCharCode(65 + i),
		file: { fileId: `v${i}`, provider: "SharedStorage", name: `Video ${i}.mp4`, url: `https://example.com/v${i}.mp4` },
		kind: "video",
		lines: deckLinesFromWords(words),
		durationSec: 360,
	}));
	const written: WrittenSlide[] = Array.from({ length: 7 }, (_, i) => ({
		id: i + 1,
		point: `Point ${i + 1} of the deck, stated in a full sentence for size.`,
		title: `Slide ${i + 1} title`,
		lines: ["one short line", "another short line", "a third short line", "a fourth"],
		spoken: "About thirty spoken words go here so the slide has a narration the voice can read out loud to the viewer.",
		visual: "a concrete picture of the point in one sentence",
	}));
	const prompt = buildDeckReviewPrompt({ request: "Make a 60 second slideshow from my videos", written, sources });
	assert.ok(prompt.length < 12_000, `review prompt is ${prompt.length} chars`);
	assert.ok(sources.every((s) => prompt.includes(`"${s.file.name}"`)), "every video is still listed");
});

test("a review that is refused keeps the written slides and places media by rules", async () => {
	const deck = await writeSlideDeck({
		request: "Make 3 slides about Action Editor",
		complete: async (step) => {
			if (step.systemPrompt.startsWith("You plan")) {
				return JSON.stringify({ title: "Action Editor", slides: [{ id: 1, point: "hook" }, { id: 2, point: "how" }, { id: 3, point: "start" }] });
			}
			if (step.systemPrompt.startsWith("You write")) {
				return JSON.stringify({ title: "A slide", lines: ["one", "two"], spoken: "Two sentences.", visual: "a picture", stat: null });
			}
			throw new Error("prompt is too long");
		},
		loadTranscript: async () => null,
	});
	assert.equal(deck.review, "heuristic");
	assert.equal(deck.slides.length, 3);
	assert.deepEqual(deck.written.map((s) => s.title), ["A slide", "A slide", "A slide"]);
});

test("with no files and no pipeline sources the deck is written from the request alone", async () => {
	const prompts: string[] = [];
	const deck = await writeSlideDeck({
		request: "Make 3 slides about Action Editor",
		files: [],
		filesFrom: "none",
		complete: async (step) => {
			prompts.push(step.prompt);
			if (step.systemPrompt.startsWith("You plan")) {
				return JSON.stringify({ title: "Action Editor", slides: [{ id: 1, point: "hook" }, { id: 2, point: "how" }, { id: 3, point: "start" }] });
			}
			if (step.systemPrompt.startsWith("You write")) {
				return JSON.stringify({ title: "A slide", lines: ["one", "two"], spoken: "Two sentences.", visual: "a picture", stat: null });
			}
			return JSON.stringify({ slides: [{ id: 1, format: "title" }, { id: 2, format: "bullets" }, { id: 3, format: "cta" }] });
		},
		loadTranscript: async () => {
			throw new Error("no file should be read");
		},
	});
	assert.ok(prompts.every((p) => !/SOURCES/.test(p)), "no source block anywhere");
	assert.equal(deck.title, "Action Editor");
	assert.equal(deck.slides.length, 3);
	assert.ok(!deck.slides.some((s) => s.format === "clip"), "nothing to clip from");
});

test("the WebLLM answer drops think blocks when thinking is off", () => {
	assert.equal(stripThinkBlocks("<think>\n\n</think>\n\n{\"a\":1}"), '{"a":1}');
	assert.equal(stripThinkBlocks("<think>\nThinking Process: long\n</think>\nHello"), "Hello");
	assert.equal(stripThinkBlocks("<think>never closed"), "");
	assert.equal(stripThinkBlocks("plain"), "plain");
});

test("the review chooses media but never writes prompts; the slide's visual becomes the prompt", () => {
	const props = (
		reviewSchema() as { properties: { slides: { items: { properties: Record<string, unknown> } } } }
	).properties.slides.items.properties;
	assert.ok(!("imagePrompt" in props) && !("videoPrompt" in props));
	const written: WrittenSlide[] = [
		{ id: 1, point: "hook", title: "Hook", lines: ["one"], spoken: "Spoken.", visual: "a creator at a desk, soft light" },
		{ id: 2, point: "how", title: "How", lines: ["two"], spoken: "Spoken.", visual: "a glowing graph rising" },
	];
	const slides = mergeDeckReview(
		written,
		{ slides: [{ id: 1, format: "ai_video", video: "ai", say: "Watch." }, { id: 2, format: "text_and_image", image: "ai" }] },
		[],
		deckBudget("", 45),
	);
	assert.equal(slides[0].videoPrompt, "a creator at a desk, soft light");
	assert.equal(slides[1].imagePrompt, "a glowing graph rising");
	const prompt = buildDeckReviewPrompt({ request: "Make a deck", written, sources: [] });
	assert.doesNotMatch(prompt, /imagePrompt|videoPrompt|No words, letters/);
});

test("a build commits into the pipeline and group the Director works in now, not the one the draft was planned in", () => {
	const draft = deckSlidePlanArgs(
		{ title: "Switched", slides: [{ format: "title", title: "Hi", lines: ["there"] }] },
		"pipe-old",
		{ groupId: "grp-old", narration: "read" },
	);
	// The user switched pipelines after the plan: the old group never travels along.
	const moved = commitSlidePlanArgs(draft, {}, { pipelineId: "pipe-new", groupId: "grp-new" });
	assert.equal(moved.pipelineId, "pipe-new");
	assert.equal(moved.groupId, "grp-new");
	assert.equal(moved.commit, true);
	assert.equal(moved.narration, "read");
	const movedNoGroup = commitSlidePlanArgs(draft, {}, { pipelineId: "pipe-new", groupId: null });
	assert.equal(movedNoGroup.pipelineId, "pipe-new");
	assert.equal("groupId" in movedNoGroup, false, "a group from another pipeline is dropped");
	// Same pipeline: the draft's group stands when the place names none.
	const same = commitSlidePlanArgs(draft, {}, { pipelineId: "pipe-old", groupId: null });
	assert.equal(same.pipelineId, "pipe-old");
	assert.equal(same.groupId, "grp-old");
	// No pipeline up top: the draft is sent as planned.
	const none = commitSlidePlanArgs(draft, { captionStyle: "karaoke" }, {});
	assert.equal(none.pipelineId, "pipe-old");
	assert.equal(none.groupId, "grp-old");
	assert.equal(none.captionStyle, "karaoke");
	// Draft-only keys never reach slide_plan.
	const stripped = commitSlidePlanArgs({ ...draft, campaign: { id: "c" }, targetSeconds: 45 }, {}, { pipelineId: "pipe-new", groupId: "g" });
	assert.equal("campaign" in stripped, false);
	assert.equal("targetSeconds" in stripped, false);
});

test("a storyboard shot is made in the first slot's shape", () => {
	assert.equal(shotRatio(["9:16", "16:9"]), "9:16");
	assert.equal(shotRatio(["16:9"]), "16:9");
	assert.equal(shotRatio(["4:5"]), "1:1");
	assert.equal(shotRatio([]), "9:16");
	assert.equal(slidePlanTransition(undefined), "crossfade");
	assert.equal(slidePlanTransition("cut"), "cut");
	assert.equal(slidePlanTransition("wipe"), "crossfade");
});

test("an AI shot gets the house look unless the user named one", async () => {
	const { shotPrompt, HOUSE_VISUAL_STYLE } = await import("../lib/ai-director/storyboard-media");
	const slide = { format: "full_image" as const, title: "A kitchen", lines: [], imageFrom: "ai" as const, imagePrompt: "a sunny kitchen" };
	assert.equal(shotPrompt(slide, "image"), `a sunny kitchen. ${HOUSE_VISUAL_STYLE}`);
	assert.equal(shotPrompt(slide, "image", "watercolor"), "a sunny kitchen. watercolor");
	assert.equal(shotPrompt({ ...slide, imagePrompt: "a sunny kitchen, watercolor" }, "image", "watercolor"), "a sunny kitchen, watercolor");
});

test("a narrated card starts with the default voice, so the build is not held for it", async () => {
	const { storyboardCardFromArgs, DEFAULT_DIRECTOR_VOICE } = await import("../lib/ai-director/storyboard-flow");
	const card = storyboardCardFromArgs({ slides: [{ format: "title", title: "Hi", lines: [] }], narration: "read" });
	assert.equal(card.narration.voiceId, DEFAULT_DIRECTOR_VOICE);
	const chosen = storyboardCardFromArgs({ slides: [{ format: "title", title: "Hi", lines: [] }], narration: "read", voiceId: "am_adam" });
	assert.equal(chosen.narration.voiceId, "am_adam");
	const silent = storyboardCardFromArgs({ slides: [{ format: "title", title: "Hi", lines: [] }], narration: "off" });
	assert.equal(silent.narration.voiceId, undefined);
});
