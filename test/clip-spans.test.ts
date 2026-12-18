import assert from "node:assert/strict";
import { test } from "node:test";
import { bodySpan, normalizeClipSpans, spansKey, spansTotalSec } from "../lib/bulk-generate/clip-spans";
import { addIdeaTemplateGroups, ideaGroupIdFor, ideaTemplateGroupId } from "../lib/bulk-generate/idea-template-groups";
import { normalizeClipIdea } from "../lib/bulk-generate/merge-data";
import {
	JOIN_PUSH_IN,
	generateClipFromIdea,
	likedClipsFromMergeData,
	placeFootageSpans,
} from "../lib/bulk-generate/run-merge";
import { resolveEditTiming } from "../lib/clip/timing";
import { ideasFromClipJob } from "../lib/pipeline/agent/apply-clip-ideas";
import { takeNewClipIdeas } from "../lib/pipeline/agent/ideas-quota";

const SPANS = [
	{ startSec: 300, endSec: 304.2 },
	{ startSec: 100, endSec: 130 },
	{ startSec: 131, endSec: 137.5 },
];

test("spans: two or more clean stretches make a joined clip; anything less is an ordinary one", () => {
	assert.deepEqual(normalizeClipSpans(SPANS), SPANS);
	assert.deepEqual(normalizeClipSpans([{ start_sec: 1, end_sec: 9 }, { fromSec: 20, toSec: 26 }]), [
		{ startSec: 1, endSec: 9 },
		{ startSec: 20, endSec: 26 },
	]);
	assert.equal(normalizeClipSpans([SPANS[0]]), undefined);
	assert.equal(normalizeClipSpans([SPANS[0], { startSec: 5, endSec: 5.2 }]), undefined);
	assert.equal(normalizeClipSpans("x"), undefined);
	assert.equal(normalizeClipSpans(Array.from({ length: 9 }, (_, i) => ({ startSec: i * 10, endSec: i * 10 + 5 })))?.length, 6);
	assert.equal(Math.round(spansTotalSec(SPANS) * 10) / 10, 40.7);
	assert.deepEqual(bodySpan(SPANS), SPANS[1]);
	assert.equal(spansKey(SPANS), "300000-304200+100000-130000+131000-137500");
});

test("a joined idea keeps its spans from the job result to the row generate reads", () => {
	const [idea] = ideasFromClipJob(
		{ fileId: "f1", provider: "supabase", sourceVideoUrl: "https://cdn.example/talk.mp4" },
		{ ideas: [{ start_sec: 100, end_sec: 130, title: "Joined", spans: SPANS }] },
	);
	assert.deepEqual(idea.spans, SPANS);
	// Its group is its own, beside the body's ordinary idea.
	const plain = ideaTemplateGroupId("f1", 100, 130);
	assert.notEqual(ideaGroupIdFor(idea), plain);
	assert.ok(ideaGroupIdFor(idea).startsWith(`${plain}_j`));
	assert.equal(ideaGroupIdFor({ ...idea, spans: undefined }), plain);
	// Both are new to a pipeline that has neither.
	assert.equal(takeNewClipIdeas([], [idea, { ...idea, spans: undefined }], 5).length, 2);
	assert.equal(takeNewClipIdeas([ideaGroupIdFor(idea)], [idea], 5).length, 0);

	const config = addIdeaTemplateGroups(null, [idea]);
	const group = (config.groups ?? []).find((g) => g.id === ideaGroupIdFor(idea));
	assert.ok(group, "the joined idea made its group");
	const [clip] = likedClipsFromMergeData(group.mergeData);
	assert.deepEqual(clip.spans, SPANS);
	assert.equal(clip.startSec, 100);
	assert.deepEqual(generateClipFromIdea(normalizeClipIdea({ id: "x", startSec: 1, endSec: 2 })!).spans, undefined);
});

const part = (n: number, durationSec: number) => ({ url: `https://cdn.example/part${n}.mp4`, durationSec });

test("a fixed-time deck: the footage slide becomes one clip per stretch and later slides move", () => {
	const edit = {
		timeline: {
			tracks: [
				{
					clips: [
						{ id: "intro", start: 0, length: 2, asset: { type: "html", html: "<p>Intro</p>" } },
						{ id: "s2", start: 2, length: 8, fit: "cover", asset: { type: "video", src: "{{ CLIP_SRC }}" } },
						{ id: "cta", start: 10, length: 3, asset: { type: "html", html: "<p>Follow</p>" } },
					],
				},
				{ clips: [{ id: "bg", start: 0, length: 13, asset: { type: "image", src: "https://cdn.example/bg.png" } }] },
			],
		},
		merge: [{ find: "CLIP_SRC", replace: "https://cdn.example/part1.mp4" }],
	};
	const durations = placeFootageSpans(edit as never, [part(1, 4), part(2, 30), part(3, 6)]);
	assert.deepEqual(durations, { s2: 4, "s2-span-1": 30, "s2-span-2": 6 });
	const clips = edit.timeline.tracks[0].clips as Array<Record<string, unknown>>;
	assert.deepEqual(
		clips.map((c) => [c.id, c.start, c.length]),
		[
			["intro", 0, 2],
			["s2", 2, 4],
			["s2-span-1", 6, 30],
			["s2-span-2", 36, 6],
			["cta", 42, 3],
		],
	);
	// The first keeps the template's token; the rest play their own files.
	assert.equal((clips[1].asset as { src: string }).src, "{{ CLIP_SRC }}");
	assert.equal((clips[2].asset as { src: string }).src, "https://cdn.example/part2.mp4");
	assert.equal((clips[3].asset as { src: string }).src, "https://cdn.example/part3.mp4");
	// Every stretch keeps the slide's own fit; every other one is pushed in.
	assert.ok(clips.slice(1, 4).every((c) => c.fit === "cover"));
	assert.deepEqual([clips[1].scale, clips[2].scale, clips[3].scale], [undefined, JOIN_PUSH_IN, undefined]);
	// The background that ran to the deck's end still does.
	assert.equal((edit.timeline.tracks[1].clips[0] as { length: number }).length, 45);
});

test("an elastic template chains the stretches after one another", () => {
	const edit = {
		timeline: {
			tracks: [
				{
					clips: [
						{
							id: "footage",
							start: 0,
							length: 5,
							asset: { type: "video", src: "{{CLIP_SRC}}" },
							openreelTiming: { length: "source", anchor: "start" },
						},
						{
							id: "cta",
							start: 0,
							length: 3,
							asset: { type: "html", html: "<p>Follow</p>" },
							openreelTiming: { length: "fixed", anchor: "after", afterClipId: "footage" },
						},
					],
				},
			],
		},
		merge: [{ find: "CLIP_SRC", replace: "https://cdn.example/part1.mp4" }],
	};
	const durations = placeFootageSpans(edit as never, [part(1, 4), part(2, 30)], { pushIn: false });
	assert.deepEqual(durations, { footage: 4, "footage-span-1": 30 });
	const clips = edit.timeline.tracks[0].clips as Array<Record<string, unknown>>;
	assert.equal(clips.length, 3);
	assert.equal(clips[1].scale, undefined);
	assert.deepEqual(clips[1].openreelTiming, { length: "source", anchor: "start" });
	resolveEditTiming(edit as never, { sourceDurations: durations ?? {} });
	// The call to action that followed the footage follows its last stretch.
	assert.deepEqual(
		clips.map((c) => [c.id, c.start, c.length]),
		[
			["footage", 0, 4],
			["footage-span-1", 4, 30],
			["cta", 34, 3],
		],
	);
});

test("one stretch, or a template with no footage clip, is left alone", () => {
	const edit = { timeline: { tracks: [{ clips: [{ id: "t", start: 0, length: 3, asset: { type: "html", html: "x" } }] }] } };
	assert.equal(placeFootageSpans(edit as never, [part(1, 4), part(2, 5)]), null);
	assert.equal(placeFootageSpans(edit as never, [part(1, 4)]), null);
	assert.equal(edit.timeline.tracks[0].clips.length, 1);
});
