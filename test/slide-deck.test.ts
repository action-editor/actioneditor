import assert from "node:assert/strict";
import { test } from "node:test";
import {
	brandNoteFrom,
	buildDeckPresentPrompt,
	buildDeckReviewPrompt,
	buildDeckSlidePrompt,
	deckDraftNotes,
	deckBudget,
	deckLengthFromAnswer,
	deckLengthNotes,
	deckLinesFromWords,
	deckTargetSeconds,
	mergeDeckReview,
	pendingDeckRequest,
	mergeSlideDraft,
	parseDeckJson,
	wantsSlideDeck,
	writeSlideDeck,
	type DeckSource,
	type WrittenSlide,
} from "../lib/ai-director/slide-deck";
import {
	describeSlidePlan,
	parseSlideNarration,
	parseSlidePlan,
	slidePlanScenes,
} from "../lib/template/components/slide-plan";

const video: DeckSource = {
	letter: "A",
	kind: "video",
	durationSec: 60,
	file: { fileId: "f1", provider: "SharedStorage", name: "talk.mp4", url: "https://cdn.example/talk.mp4" },
	lines: [
		{ start: 0, end: 4.2, text: "Here's the hard truth." },
		{ start: 4.5, end: 12.8, text: "In crypto there are gamblers and the house." },
		{ start: 13.1, end: 21.4, text: "Liquidity pools let you be the house." },
	],
};

function slide(id: number, title: string): WrittenSlide {
	return { id, point: title, title, lines: [`${title} line`], spoken: `${title} said aloud.`, visual: `${title} picture` };
}

test("a slideshow request goes to the deck writer; a follow-up or a website does not", () => {
	assert.equal(wantsSlideDeck("Create a slideshow video about decentralized finance."), true);
	assert.equal(wantsSlideDeck("Make 5 slides on staking"), true);
	assert.equal(wantsSlideDeck("Make a slideshow", "slide_plan args: {}"), false);
	assert.equal(wantsSlideDeck("Make a slideshow from https://example.com"), false);
	assert.equal(wantsSlideDeck("Clip the best hook"), false);
	assert.equal(deckBudget("Make 5 slides on staking", 60).count, 5);
	assert.equal(deckBudget("Create a slideshow", 60).count, 7);
	assert.equal(deckBudget("40 slides", 60).count, 12);
	assert.equal(deckBudget("Create a slideshow", 30).count, 3);
	assert.equal(deckBudget("Create a slideshow", 120).count, 12);
});

test("the length comes from the request or the answer to one question", () => {
	assert.equal(deckTargetSeconds("Make a 30-second slideshow"), 30);
	assert.equal(deckTargetSeconds("a one minute deck"), 60);
	assert.equal(deckTargetSeconds("2 min please"), 120);
	assert.equal(deckTargetSeconds("about 1:30"), 90);
	assert.equal(deckTargetSeconds("90s"), 90);
	assert.equal(deckTargetSeconds("half a minute"), 30);
	assert.equal(deckTargetSeconds("a minute and a half"), 90);
	assert.equal(deckTargetSeconds("1 and a half minutes"), 90);
	assert.equal(deckTargetSeconds("Create a slideshow video about decentralized finance."), null);
	assert.equal(deckTargetSeconds("Make 30 slides"), null);
	assert.equal(deckLengthFromAnswer("45"), 45);
	assert.equal(deckLengthFromAnswer("2"), 120);
	assert.equal(deckLengthFromAnswer("keep it short"), 30);
	assert.equal(deckLengthFromAnswer("whatever you think"), 60);
	const notes = deckLengthNotes("Create a slideshow about DeFi");
	assert.equal(pendingDeckRequest(`earlier\n${notes}`), "Create a slideshow about DeFi");
	assert.equal(pendingDeckRequest("slide_plan args: {}"), null);
});

test("a narrated slide's words fit its share of the length", () => {
	const budget = deckBudget("slideshow", 60);
	assert.equal(budget.count, 7);
	assert.equal(budget.spokenWords, 20);
	assert.equal(budget.clipSeconds, 24);
	assert.equal(budget.maxClips, 2);
});

test("a reply's JSON is read through fences, prose, and trailing commas", () => {
	assert.deepEqual(parseDeckJson('Sure!\n```json\n{"a":[1,2,],}\n```'), { a: [1, 2] });
	assert.deepEqual(parseDeckJson('[{"id":1,"point":"x"}]'), [{ id: 1, point: "x" }]);
	assert.equal(parseDeckJson("no json here"), null);
});

test("words become sentences with times", () => {
	const lines = deckLinesFromWords([
		{ text: "Hello", start: 0, end: 0.4 },
		{ text: "there.", start: 0.5, end: 0.9 },
		{ text: "Next", start: 1, end: 1.3 },
		{ text: "one", start: 1.4, end: 1.7 },
	]);
	assert.deepEqual(lines, [
		{ start: 0, end: 0.9, text: "Hello there." },
		{ start: 1, end: 1.7, text: "Next one" },
	]);
});

test("each slide prompt marks its own point and the review lists source times", () => {
	const slidePrompt = buildDeckSlidePrompt({ title: "DeFi", points: ["hook", "pools"], index: 1 });
	assert.match(slidePrompt, /2\. pools {3}<- this slide/);
	assert.match(slidePrompt, /"spoken"/);
	const review = buildDeckReviewPrompt({ request: "DeFi", written: [slide(1, "Hook")], sources: [video] });
	assert.match(review, /A\. video "talk\.mp4"/);
	assert.match(review, /\[4\.5-12\.8\] In crypto/);
	assert.match(review, /"clip"/);
	const noSources = buildDeckReviewPrompt({ request: "DeFi", written: [slide(1, "Hook")], sources: [] });
	assert.doesNotMatch(noSources, /"clip"/);
});

test("the editor pass orders slides, snaps a clip to sentences, and turns a bad clip into a picture", () => {
	const written = [slide(1, "Hook"), slide(2, "House"), slide(3, "Pools"), slide(4, "Start")];
	const slides = mergeDeckReview(
		written,
		{
			slides: [
				{ id: 2, format: "clip", source: "A", fromSec: 4.4, toSec: 21 },
				{ id: 1, format: "text_and_image", image: "ai", imagePrompt: "a casino table at night" },
				{ id: 3, format: "clip", source: "Z", fromSec: 1, toSec: 9 },
				{ id: 2, format: "bullets" },
			],
		},
		[video],
	);
	assert.deepEqual(
		slides.map((s) => s.format),
		["clip", "text_and_image", "text_and_image"],
	);
	assert.equal(slides[0].videoUrl, "https://cdn.example/talk.mp4");
	assert.equal(slides[0].fromSec, 4.5);
	assert.equal(slides[0].toSec, 21.4);
	assert.equal(slides[0].spoken, undefined);
	assert.equal(slides[1].imagePrompt, "a casino table at night");
	assert.equal(slides[2].imagePrompt, "Pools picture");
});

test("clips are never back to back and never touch in the same video; AI shots stay short", () => {
	const long: DeckSource = {
		...video,
		durationSec: 120,
		lines: [
			{ start: 0, end: 10, text: "One." },
			{ start: 10.2, end: 20, text: "Two." },
			{ start: 20.3, end: 30, text: "Three." },
			{ start: 40, end: 52, text: "Four." },
			{ start: 70, end: 80, text: "Five." },
		],
	};
	const written = [1, 2, 3, 4, 5, 6].map((id) => slide(id, `S${id}`));
	written[3].spoken = "A short line for the shot.";
	written[4].spoken = "This voiceover runs far too long to fit inside a five second AI video shot at all, so it goes.";
	written[5].spoken = written[4].spoken;
	const slides = mergeDeckReview(
		written,
		{
			slides: [
				{ id: 1, format: "clip", video: "A", fromSec: 0, toSec: 20 },
				{ id: 2, format: "clip", video: "A", fromSec: 40, toSec: 52 },
				{ id: 3, format: "text_and_video", video: "A", fromSec: 20.3, toSec: 30 },
				{ id: 4, format: "ai_video", video: "ai", videoPrompt: "slow push in on a vault door" },
				{ id: 5, format: "video_and_image", video: "ai", videoPrompt: "coins falling", image: "ai", imagePrompt: "a ledger" },
				{ id: 6, format: "ai_video", video: "ai", videoPrompt: "a door opens", say: "Every trade pays the house." },
			],
		},
		[long],
		deckBudget("slideshow", 120),
	);
	assert.deepEqual(
		slides.map((s) => s.format),
		["clip", "text_and_image", "text_and_image", "ai_video", "video_and_image", "ai_video"],
	);
	assert.equal(slides[5].spoken, "Every trade pays the house.");
	assert.equal(slides[0].toSec, 20);
	assert.equal(slides[3].videoFrom, "ai");
	assert.equal(slides[3].spoken, "A short line for the shot.");
	assert.equal(slides[4].spoken, undefined);
	assert.equal(slides[4].imagePrompt, "a ledger");
});

test("an unreadable editor pass keeps the written order", () => {
	const written = [slide(1, "Hook"), slide(2, "House"), slide(3, "Pools")];
	const slides = mergeDeckReview(written, null, []);
	assert.deepEqual(slides.map((s) => s.title), ["Hook", "House", "Pools"]);
	assert.equal(slides[1].format, "text_and_image");
});

test("a clip speaks for itself when the voice explains the other slides", () => {
	const parsed = parseSlidePlan([
		{ format: "bullets", title: "Hook", lines: ["a"], spoken: "Say this." },
		{ format: "clip", title: "In his words", videoUrl: "https://cdn.example/talk.mp4", fromSec: 4.5, toSec: 12.8 },
	]);
	const built = slidePlanScenes(parsed.slides, parseSlideNarration({ narration: "explain" }));
	assert.equal(built.pending.length, 0);
	assert.equal(built.scenes.length, 2);
	assert.equal(built.scenes[1].values.AI_VOICEOVER, undefined);
});

test("unpunctuated speech breaks at a pause, not at a word count", () => {
	const words = Array.from({ length: 30 }, (_, i) => ({
		text: `w${i}`,
		start: i * 0.4 + (i >= 20 ? 0.6 : 0),
		end: i * 0.4 + 0.3 + (i >= 20 ? 0.6 : 0),
	}));
	const lines = deckLinesFromWords(words);
	assert.equal(lines.length, 2);
	assert.equal(lines[0].text.split(" ").length, 20);
	assert.ok(lines.every((line) => line.end >= line.start));
});

test("the saved draft builds with no slides and patches indexed ones", () => {
	const draft = {
		name: "DeFi",
		narration: "explain",
		commit: false,
		slides: [
			{ format: "bullets", title: "Hook", lines: ["a"] },
			{ format: "text_and_image", title: "Pools", lines: ["b"], imageFrom: "ai", imagePrompt: "vault" },
		],
	};
	const build = mergeSlideDraft(draft, { commit: true, voiceId: "af_heart" });
	assert.equal(build.commit, true);
	assert.equal(build.voiceId, "af_heart");
	assert.equal((build.slides as unknown[]).length, 2);
	const patched = mergeSlideDraft(draft, {
		slides: [{ index: 2, mediaUrl: "https://cdn.example/vault.png" }],
	});
	const slides = patched.slides as Array<Record<string, unknown>>;
	assert.equal(slides[1].mediaUrl, "https://cdn.example/vault.png");
	assert.equal(slides[1].title, "Pools");
	assert.equal(slides[1].index, undefined);
	assert.equal(patched.commit, false);
	const replaced = mergeSlideDraft(draft, { slides: [{ format: "bullets", title: "Only" }] });
	assert.equal((replaced.slides as unknown[]).length, 1);
	assert.equal(mergeSlideDraft(null, { slides: [] }).slides instanceof Array, true);
});

test("the next turn reads a one-line-per-slide summary and the brand block", () => {
	const notes = deckDraftNotes([
		{ format: "clip", title: "In his words", lines: [], videoUrl: "u", fromSec: 57.9, toSec: 73.6 },
		{ format: "text_and_image", title: "Pools", lines: ["b"], imageFrom: "ai", imagePrompt: "a glass vault" },
	]);
	assert.match(notes, /1\. In his words — source clip 0:58-1:14 \(~16s\)/);
	assert.match(notes, /2\. Pools — text beside an AI picture: a glass vault/);
	assert.match(notes, /Length: about 0:\d\d/);
	assert.match(notes, /commit true, their voiceId, and no slides/);
	assert.equal(
		brandNoteFrom("Make slides\n\nFILES: none.\nBRAND: none. Ask about a logo.\n\nWORKING IN pipelineId=p"),
		"BRAND: none. Ask about a logo.",
	);
	assert.match(
		buildDeckPresentPrompt({ request: "DeFi slides", title: "DeFi", slides: [], brand: "BRAND: none." }),
		/USER: DeFi slides\n\nBRAND: none\./,
	);
});

test("video slides wait for their AI shot, then build the side-by-side layouts", () => {
	const narration = parseSlideNarration({ narration: "explain" });
	const draft = parseSlidePlan([
		{ format: "ai_video", title: "The vault", videoFrom: "ai", videoPrompt: "push in on a vault", spoken: "Your money, working." },
		{ format: "text_and_video", title: "In his words", lines: ["Be the house"], videoUrl: "https://cdn.example/talk.mp4", fromSec: 57.9, toSec: 73.6 },
		{ format: "video_and_image", title: "Fees", videoFrom: "ai", videoPrompt: "coins falling", imageFrom: "ai", imagePrompt: "a ledger" },
	]);
	const waiting = slidePlanScenes(draft.slides, narration);
	assert.deepEqual(
		waiting.pending.map((p) => p.reason),
		[
			"Generate a 5-second AI video for slide 1: push in on a vault",
			"Generate a 5-second AI video for slide 3: coins falling",
			"Generate a square image (shape square) for slide 3: a ledger",
		],
	);
	assert.equal(waiting.scenes.length, 1);
	assert.equal(waiting.scenes[0].kind, "split_video_end");
	assert.equal(waiting.scenes[0].sourceIn, 57.9);
	assert.equal(waiting.scenes[0].values.AI_VOICEOVER, undefined);

	const ready = parseSlidePlan([
		{ format: "ai_video", title: "The vault", videoFrom: "ai", videoUrl: "https://cdn.example/vault.mp4", spoken: "Your money, working." },
		{ format: "video_and_image", title: "Fees", videoFrom: "ai", videoUrl: "https://cdn.example/coins.mp4", imageFrom: "ai", mediaUrl: "https://cdn.example/ledger.png" },
	]);
	const built = slidePlanScenes(ready.slides, narration);
	assert.equal(built.pending.length, 0);
	assert.deepEqual(built.scenes.map((s) => s.kind), ["footage_title", "video_and_image"]);
	assert.equal(built.scenes[0].duration, 5);
	assert.equal(built.scenes[0].values.AI_VOICEOVER, "Your money, working.");
	assert.match(describeSlidePlan(ready.slides, narration), /AI video — The vault \(~5s\)[\s\S]*Length: about 0:10/);
});

test("the deck asks for every slide before the editor pass", async () => {
	const asked: string[] = [];
	const deck = await writeSlideDeck({
		request: "Make 3 slides about DeFi",
		complete: async (step) => {
			asked.push(step.systemPrompt.startsWith("You plan") ? "outline" : step.systemPrompt.startsWith("You write") ? "slide" : "review");
			if (step.systemPrompt.startsWith("You plan")) {
				return JSON.stringify({ title: "DeFi", slides: [{ id: 1, point: "hook" }, { id: 2, point: "pools" }, { id: 3, point: "start" }] });
			}
			if (step.systemPrompt.startsWith("You write")) {
				return JSON.stringify({ title: "A slide", lines: ["one"], spoken: "Two sentences.", visual: "a picture" });
			}
			return JSON.stringify({ slides: [{ id: 3, format: "bullets" }, { id: 1, format: "full_image", image: "ai", imagePrompt: "sunrise" }, { id: 2, format: "bullets" }] });
		},
		loadTranscript: async () => null,
	});
	assert.deepEqual(asked, ["outline", "slide", "slide", "slide", "review"]);
	assert.equal(deck.title, "DeFi");
	assert.deepEqual(deck.slides.map((s) => s.format), ["bullets", "full_image", "bullets"]);
});
