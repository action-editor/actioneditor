import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	groupWantsSlideNarration,
	narrationDurations,
	plannedSlidesForNarration,
	scenesWantKaraoke,
	slideDurationsFromTimeline,
	voiceIdFromScenes,
} from "../lib/bulk-generate/narrate-group-deck";
import { compiledToEdit } from "../lib/template/components/build-edit";
import {
	evenWords,
	lineStartsFromWords,
	placeLineClips,
} from "../lib/template/components/line-times";
import { compileScene } from "../lib/template/components/recipes";
import { estimateSpeechSeconds } from "../lib/template/components/speech-timing";
import {
	describeSlidePlan,
	parseSlideNarration,
	parseSlidePlan,
	slidePlanScenes,
} from "../lib/template/components/slide-plan";

const slides = [
	{
		format: "bullets",
		title: "Why it matters",
		lines: ["One clear idea", "A second point", "A third point", "A fourth point"],
	},
	{
		format: "text_and_image",
		title: "The picture",
		lines: ["Left side copy"],
		imageFrom: "ai",
		imagePrompt: "a quiet desk",
	},
	{
		format: "clip",
		title: "The moment",
		videoUrl: "https://example.com/talk.mp4",
		fromSec: 4,
		toSec: 9,
	},
];

test("a slide plan maps formats and holds an image until it has a url", () => {
	const parsed = parseSlidePlan(slides);
	assert.equal(parsed.slides.length, 3);
	assert.equal(parsed.slides[2]?.format, "clip");
	const built = slidePlanScenes(parsed.slides);
	assert.equal(built.pending.length, 1);
	assert.match(built.pending[0]?.reason ?? "", /Generate a square image \(shape square\)/);
	assert.equal(built.scenes[0]?.kind, "title_bullets");
	assert.equal(built.scenes[1]?.kind, "footage_title");
	assert.equal(built.scenes[1]?.duration, 5);
	assert.equal(built.scenes[1]?.sourceIn, 4);
	const compiled = compileScene(built.scenes[1]!, "9:16");
	const edit = compiledToEdit([compiled], "9:16") as {
		timeline: { tracks: Array<{ clips: Array<{ length?: number; asset?: { trim?: number } }> }> };
	};
	const video = edit.timeline.tracks
		.flatMap((track) => track.clips)
		.find((clip) => clip.asset?.trim === 4);
	assert.equal(video?.asset?.trim, 4);
	assert.equal(video?.length, 5);
	const plan = describeSlidePlan(parsed.slides);
	assert.match(plan, /Four lines of text — Why it matters/);
	assert.match(plan, /0:04–0:09/);
});

test("a line starts when its words are spoken in the real audio", () => {
	const words = evenWords("Why it matters One clear idea A second point", 10, 8);
	assert.equal(words.length, 9);
	assert.equal(words[0]?.start, 10);
	assert.equal(words[8]?.end, 18);
	const starts = lineStartsFromWords(["One clear idea", "A second point"], words);
	assert.equal(starts[0], words[3]?.start);
	assert.equal(starts[1], words[6]?.start);
	const placed = placeLineClips(
		[
			{ id: "title", startTime: 10, duration: 5, text: "Why it matters" },
			{ id: "line", startTime: 12, duration: 3, text: "One clear idea" },
			{ id: "later", startTime: 20, duration: 4, text: "Next slide" },
		],
		{
			lines: ["One clear idea"],
			words,
			windowStart: 10,
			previousEnd: 15,
			windowEnd: 18,
		},
	);
	assert.equal(placed[1]?.startTime, starts[0]);
	assert.equal(placed[1]?.duration, 18 - (starts[0] ?? 0));
	assert.equal(placed[0]?.startTime, 10);
	assert.equal(placed[0]?.duration, 8);
	assert.equal(placed[2]?.startTime, 23);
});

test("a slide that ends early pulls its text and the next slide back with it", () => {
	const words = evenWords("Why it matters One clear idea", 10, 3);
	const placed = placeLineClips(
		[
			{ id: "title", startTime: 10, duration: 5, text: "Why it matters" },
			{ id: "short", startTime: 10, duration: 2, text: "A kicker" },
			{ id: "later", startTime: 15, duration: 4, text: "Next slide" },
		],
		{ lines: [], words, windowStart: 10, previousEnd: 15, windowEnd: 13.4 },
	);
	// The title reached the old end, so it reaches the new one.
	assert.ok(Math.abs((placed[0]?.duration ?? 0) - 3.4) < 1e-9);
	// A clip that ended early keeps its own end.
	assert.equal(placed[1]?.duration, 2);
	// The next slide moves up by the cut.
	assert.equal(placed[2]?.startTime, 13.4);
});

test("a crossfaded next slide moves with the resize instead of being trimmed", () => {
	const words = evenWords("Why it matters", 10, 3);
	const placed = placeLineClips(
		[
			{ id: "title", startTime: 10, duration: 5, text: "Why it matters" },
			{ id: "next", startTime: 14.5, duration: 5, text: "Next slide" },
		],
		{ lines: [], words, windowStart: 10, previousEnd: 15, windowEnd: 17, overlap: 0.5 },
	);
	assert.equal(placed[0]?.duration, 7);
	assert.equal(placed[1]?.startTime, 16.5);
	assert.equal(placed[1]?.duration, 5);
});

test("narration uses each slide's length, not each line's start", () => {
	const narration = parseSlideNarration({ narration: "read", voiceId: "af_heart" });
	const built = slidePlanScenes(parseSlidePlan([slides[0], slides[2]]).slides, narration);
	const durations = narrationDurations({ componentScenes: built.scenes });
	assert.equal(durations.length, built.scenes.length);
	assert.ok((durations[0] ?? 0) > 5);
	assert.equal(durations[1], 5);
	const clustered = slideDurationsFromTimeline([
		{
			type: "image",
			clips: [
				{ startTime: 0, duration: 8 },
				{ startTime: 8, duration: 5 },
			],
		},
		{
			type: "text",
			clips: [
				{ startTime: 0, duration: 8 },
				{ startTime: 2, duration: 6 },
			],
		},
	]);
	assert.deepEqual(clustered, [8, 5]);
});

test("read mode speaks the on-slide lines with karaoke", () => {
	const narration = parseSlideNarration({
		narration: "read",
		voiceId: "af_heart",
	});
	assert.equal(narration.mode, "read");
	assert.equal(narration.karaoke, true);
	const parsed = parseSlidePlan([slides[0]]);
	const built = slidePlanScenes(parsed.slides, narration);
	const scene = built.scenes[0];
	const spoken = String(scene?.values.AI_VOICEOVER);
	assert.match(spoken, /Why it matters/);
	assert.match(spoken, /A fourth point/);
	assert.equal(scene?.values.AI_VOICE, "af_heart");
	assert.equal(scene?.motion?.BODY?.recipe, "with_speech");
	assert.equal(scene?.expand?.karaoke, true);
	assert.ok((scene?.duration ?? 0) >= estimateSpeechSeconds(spoken));
	const plan = describeSlidePlan(parsed.slides, narration);
	assert.match(plan, /af_heart reads the slides/);
	assert.match(plan, /Karaoke highlights each spoken word/);
});

test("explain mode speaks a longer script than the slide", () => {
	const narration = parseSlideNarration({
		narration: "explain",
		voiceId: "clone:6ad5102c-436f-78fe-fb7e-736c00000000",
		karaoke: true,
	});
	const missing = slidePlanScenes(parseSlidePlan([slides[0]]).slides, narration);
	assert.equal(missing.scenes.length, 0);
	assert.match(missing.pending[0]?.reason ?? "", /longer words/);
	const spoken =
		"The four lines are only the outline. The voice walks through why each one matters and what to do next.";
	const parsed = parseSlidePlan([{ ...slides[0], spoken }]);
	const built = slidePlanScenes(parsed.slides, narration);
	const scene = built.scenes[0];
	assert.equal(scene?.values.AI_VOICEOVER, spoken);
	assert.notEqual(scene?.values.AI_VOICEOVER, scene?.values.BODY);
	assert.equal(scene?.motion?.BODY?.recipe, undefined);
	assert.equal(scene?.expand?.karaoke, true);
	assert.match(String(scene?.values.AI_VOICE), /^clone:/);
	const heard = plannedSlidesForNarration({ componentScenes: built.scenes });
	assert.equal(heard[0]?.narration, spoken);
	assert.equal(voiceIdFromScenes({ componentScenes: built.scenes }), scene?.values.AI_VOICE);
	assert.equal(scenesWantKaraoke({ componentScenes: built.scenes }), true);
	assert.equal(groupWantsSlideNarration({ componentScenes: built.scenes }, false), true);
});

test("karaoke can be turned off and a missing voice stays off", () => {
	const quiet = parseSlideNarration({ narration: "read", karaoke: false });
	assert.equal(quiet.karaoke, false);
	const built = slidePlanScenes(parseSlidePlan([slides[0]]).slides, quiet);
	assert.equal(built.scenes[0]?.expand?.karaoke, undefined);
	assert.equal(parseSlideNarration({}).mode, "off");
	assert.equal(parseSlideNarration({ voiceId: "not a voice" }).voiceId, undefined);
});

test("the director asks for a voice that can read or explain", () => {
	const prompt = readFileSync("lib/ai-director/agent-loop.ts", "utf8");
	assert.match(prompt, /narration "read" or "explain"/);
	assert.match(prompt, /clone:<id>/);
	assert.match(prompt, /highlighting each spoken word/);
});

test("a text slide borrows the nearest picture as a dimmed backdrop", async () => {
	const { slidePlanScenes, sceneHasVisual } = await import("../lib/template/components/slide-plan");
	const { compileScene } = await import("../lib/template/components/recipes");
	const { compiledToEdit } = await import("../lib/template/components/build-edit");
	const built = slidePlanScenes([
		{ format: "title", title: "Hello", lines: [] },
		{ format: "bullets", title: "Why", lines: ["One", "Two"] },
		{ format: "text_and_image", title: "See", lines: ["It"], imageFrom: "ai", mediaUrl: "https://cdn.test/a.png" },
		{ format: "cta", title: "Go", lines: [], cta: "Try it" },
	]);
	assert.equal(built.scenes.length, 4);
	assert.equal(built.scenes[0].backdrop?.src, "https://cdn.test/a.png");
	assert.equal(built.scenes[1].backdrop?.src, "https://cdn.test/a.png");
	assert.equal(built.scenes[2].backdrop, undefined);
	assert.ok(sceneHasVisual(built.scenes[2]));
	assert.equal(built.scenes[3].backdrop?.src, "https://cdn.test/a.png");
	const compiled = compileScene(built.scenes[0], "9:16");
	const backdrop = compiled.clips.find((c) => c.slotKey === "BACKDROP");
	assert.ok(backdrop && backdrop.kind === "media" && backdrop.kenBurns && backdrop.opacity === 0.35);
	assert.ok(!compiled.mergeKeys.includes("BACKDROP"));
	const edit = compiledToEdit([compiled], "9:16") as {
		timeline: { tracks: Array<{ clips?: Array<Record<string, unknown>> }> };
	};
	const clips = edit.timeline.tracks.flatMap((t) => t.clips ?? []);
	const raw = clips.find((c) => (c.asset as { src?: string })?.src === "https://cdn.test/a.png");
	assert.ok(raw);
	assert.equal(raw.opacity, 0.35);
	assert.equal(raw.effect, "kenBurnsIn");
});

test("a deck with no pictures keeps its plates", async () => {
	const { slidePlanScenes } = await import("../lib/template/components/slide-plan");
	const built = slidePlanScenes([
		{ format: "title", title: "Hello", lines: [] },
		{ format: "bullets", title: "Why", lines: ["One"] },
	]);
	assert.ok(built.scenes.every((s) => !s.backdrop));
});
