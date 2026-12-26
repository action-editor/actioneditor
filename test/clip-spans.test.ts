import assert from "node:assert/strict";
import { test } from "node:test";
import { bodySpan, normalizeClipSpans, spansKey, spansTotalSec } from "../lib/bulk-generate/clip-spans";
import { addIdeaTemplateGroups, ideaGroupIdFor, ideaTemplateGroupId } from "../lib/bulk-generate/idea-template-groups";
import { expandBoundVideoToHops } from "../lib/bulk-generate/merge-ai-place";
import { normalizeClipIdea } from "../lib/bulk-generate/merge-data";
import {
	JOIN_PUSH_IN,
	generateClipFromIdea,
	likedClipsFromMergeData,
	placeFootageSpans,
} from "../lib/bulk-generate/run-merge";
import { readCaptionMeta, writeCaptionMeta } from "../lib/caption/srt";
import { type FootageRun, resolveEditTiming } from "../lib/clip/timing";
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

test("footage in several pieces is laid out as one clip of the same length", () => {
	type Placed = { id: string; start: number; length: number; asset: object; openreelTiming?: object };
	const SOURCE = { length: "source", anchor: "start" };
	const END = { length: "fixed", anchor: "end", fromEndSec: 3 };
	const text = (id: string, start: number, length: number, timing?: object) => ({ id, start, length, asset: { type: "text", text: id }, ...(timing ? { openreelTiming: timing } : {}) });
	const bg = { id: "bg", start: 0, length: 13, asset: { type: "image", src: "bg.png" }, openreelBackground: {} };
	/** What is around the footage, which the template has from `at` for 10 seconds. */
	const layouts: Array<[string, number, Placed[]]> = [
		["a card pinned to the end, after the footage", 0, [text("card", 10, 3, END)]],
		["a card pinned to the end, over the footage", 0, [text("card", 7, 3, END)]],
		["a card right after the footage", 0, [text("card", 10, 3)]],
		["a card that follows the footage", 0, [text("card", 10, 3, { length: "fixed", anchor: "after", afterClipId: "footage" })]],
		["a card that follows the footage, counted from its end", 0, [text("card", 0, 3, { length: "fixed", anchor: "after", afterClipId: "footage" })]],
		["a call to action over its last seconds", 0, [text("card", 7, 3)]],
		["titles over it", 0, [text("early", 0, 3), text("late", 6, 2)]],
		["an intro before it, a title over it, a card after it", 4, [text("intro", 0, 4), text("title", 5, 2), text("card", 14, 3)]],
		["a Background behind it", 0, [text("card", 10, 3, END), bg]],
	];
	for (const [name, at, more] of layouts) {
		const template = (timing: object | null) => ({
			timeline: {
				tracks: [
					{ clips: [{ id: "footage", start: at, length: 10, asset: { type: "video", src: "{{ CLIP_SRC }}" }, ...(timing ? { openreelTiming: timing } : {}) }] as Placed[] },
					...more.map((c) => ({ clips: [structuredClone(c)] })),
				],
			},
			merge: [{ find: "CLIP_SRC", replace: "https://cdn.example/part1.mp4" }],
		});
		type Template = ReturnType<typeof template>;
		const rest = (edit: Template) => edit.timeline.tracks.slice(1).map((t) => t.clips.map((c) => [c.id, c.start, c.length]));
		const footage = (edit: Template) => edit.timeline.tracks[0].clips.map((c) => [c.start, c.start + c.length]);

		for (const pieces of [[12, 8, 5], [3, 2]]) {
			const what = `${name}, ${pieces.join(" + ")} s`;
			const one = template(SOURCE);
			const single = resolveEditTiming(one as never, { sourceDurations: { footage: pieces.reduce((a, b) => a + b, 0) } });
			const from = footage(one)[0][0];
			const inARow = pieces.map((s, i) => [from + pieces.slice(0, i).reduce((a, b) => a + b, 0), from + pieces.slice(0, i + 1).reduce((a, b) => a + b, 0)]);

			const joined = template(SOURCE);
			const runs: FootageRun[] = [];
			const durations = placeFootageSpans(joined as never, pieces.map((s, i) => part(i + 1, s)), { runs }) ?? {};
			assert.equal(resolveEditTiming(joined as never, { sourceDurations: durations, runs }).duration, single.duration, what);
			assert.deepEqual([footage(joined), rest(joined)], [inARow, rest(one)], what);
			// Opened later, it is laid out from what was saved: the same.
			const again = structuredClone(joined);
			resolveEditTiming(again as never, { sourceDurations: durations });
			assert.deepEqual([footage(again), rest(again)], [inARow, rest(one)], `${what}, opened again`);

			// A scene's shots go into a clip with a length of its own too.
			for (const timing of [SOURCE, null]) {
				const shots = template(timing);
				const shotRuns: FootageRun[] = [];
				const hops = pieces.map((s, i) => ({ url: part(i + 1, s).url, durationSec: s, status: "done" as const }));
				assert.equal(expandBoundVideoToHops(shots as never, "CLIP_SRC", hops, hops.length, shotRuns), null);
				assert.equal(resolveEditTiming(shots as never, { runs: shotRuns }).duration, single.duration, `${what}, shots`);
				assert.deepEqual([footage(shots), rest(shots)], [inARow, rest(one)], `${what}, shots`);
			}
		}
	}
});

test("a caption after the footage on its track keeps its words when the footage comes in pieces", () => {
	const make = () => ({
		timeline: { tracks: [{ clips: [{ id: "footage", start: 0, length: 5, asset: { type: "video", src: "{{ CLIP_SRC }}" } }, { id: "cap", start: 5, length: 2, asset: { type: "rich-caption", src: "a.srt" } }] }] },
		merge: [{ find: "CLIP_SRC", replace: "https://cdn.example/part1.mp4" }] as Array<{ find: string; replace: unknown }>,
	});
	for (const place of [
		(edit: never) => placeFootageSpans(edit, [part(1, 4), part(2, 3), part(3, 6)]),
		(edit: never) => expandBoundVideoToHops(edit, "CLIP_SRC", [1, 2, 3].map((n) => ({ url: part(n, 4).url, durationSec: 4 }))),
	]) {
		const edit = make();
		writeCaptionMeta(edit, 0, 1, { words: [{ text: "Hello", start: 0, end: 1 }] } as never);
		place(edit as never);
		const at = edit.timeline.tracks[0].clips.findIndex((c) => c.id === "cap");
		assert.deepEqual([at, readCaptionMeta(edit, 0, at)?.words?.[0].text, readCaptionMeta(edit, 0, 1)], [3, "Hello", null]);
	}
});

test("one stretch, or a template with no footage clip, is left alone", () => {
	const edit = { timeline: { tracks: [{ clips: [{ id: "t", start: 0, length: 3, asset: { type: "html", html: "x" } }] }] } };
	assert.equal(placeFootageSpans(edit as never, [part(1, 4), part(2, 5)]), null);
	assert.equal(placeFootageSpans(edit as never, [part(1, 4)]), null);
	assert.equal(edit.timeline.tracks[0].clips.length, 1);
});
