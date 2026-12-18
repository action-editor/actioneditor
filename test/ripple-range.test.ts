/**
 * Removing a stretch of time from every track at once.
 *
 * `rippleDelete` closes the gap on one track only, so taking 2.4 s out of the
 * middle of a finished video took 32 moves, a delete and re-add, a keyframe
 * rewrite, an audio swap and a background trim. The planner in
 * packages/actioneditor-core/src/timeline/ripple-range.ts works the whole edit out;
 * the editor's store applies it as one undo step, from the clip menu
 * ("Ripple Delete All Tracks") and from editor_edit_clip op rippleDeleteRange.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	cutAutomation,
	cutKeyframes,
	cutTimelineKeyframes,
	planRippleRange,
	type RippleRangePlan,
	rebaseEdgeKeyframes,
} from "../packages/actioneditor-core/src/timeline/ripple-range";
import type {
	Clip,
	Keyframe,
	Marker,
	Subtitle,
	Track,
	Transition,
} from "../packages/actioneditor-core/src/types/timeline";

const kf = (id: string, time: number, property = "opacity", value: unknown = 1): Keyframe =>
	({ id, time, property, value, easing: "linear" }) as Keyframe;

function clip(id: string, startTime: number, duration: number, extra: Partial<Clip> = {}): Clip {
	return {
		id,
		mediaId: `media-${id}`,
		trackId: "",
		startTime,
		duration,
		inPoint: 0,
		outPoint: duration,
		effects: [],
		audioEffects: [],
		transform: {},
		volume: 1,
		keyframes: [],
		...extra,
	} as unknown as Clip;
}

function track(
	id: string,
	type: Track["type"],
	clips: Clip[],
	extra: Partial<Track> = {},
): Track {
	return {
		id,
		type,
		name: id,
		clips: clips.map((c) => ({ ...c, trackId: id })),
		transitions: [],
		locked: false,
		hidden: false,
		muted: false,
		solo: false,
		...extra,
	} as Track;
}

let tails = 0;
const newClipId = (source: string) => `${source}-tail-${++tails}`;

function plan(
	tracks: Track[],
	start: number,
	end: number,
	extra: Partial<Parameters<typeof planRippleRange>[0]> = {},
): RippleRangePlan {
	const result = planRippleRange({ tracks, start, end, newClipId, ...extra });
	assert.ok(result.ok, result.ok ? "" : result.error);
	return result as RippleRangePlan;
}

const geo = (c: Clip) => [c.id, c.startTime, c.duration, c.inPoint, c.outPoint];
const clipsOn = (p: RippleRangePlan, trackId: string) =>
	p.tracks.find((t) => t.trackId === trackId)?.clips ?? [];

test("a clip inside the range goes, later clips on every track slide left", () => {
	const p = plan(
		[
			track("v", "video", [clip("a", 0, 10), clip("b", 10, 5), clip("c", 15, 10)]),
			track("music", "audio", [clip("m", 20, 8)]),
			track("early", "image", [clip("e", 0, 4)]),
		],
		10,
		15,
	);
	assert.deepEqual(clipsOn(p, "v").map(geo), [
		["a", 0, 10, 0, 10],
		["c", 10, 10, 0, 10],
	]);
	assert.deepEqual(clipsOn(p, "music").map(geo), [["m", 15, 8, 0, 8]]);
	assert.equal(clipsOn(p, "early").length, 0, "a track with nothing after the range is not rewritten");
	assert.deepEqual(p.removed, ["b"]);
	assert.deepEqual(p.shifted.sort(), ["c", "m"]);
	assert.equal(p.delta, 5);
});

test("a clip across the start loses its end, one across the end loses its start", () => {
	const p = plan(
		[
			track("v", "video", [
				clip("head", 0, 12, { inPoint: 3, outPoint: 15 }),
				clip("tail", 12, 10, { inPoint: 20, outPoint: 30 }),
			]),
		],
		10,
		15,
	);
	assert.deepEqual(clipsOn(p, "v").map(geo), [
		// 2 s off the end: the source window ends 2 s earlier.
		["head", 0, 10, 3, 13],
		// 3 s off the front: it now starts where the range did, 3 s further into its source.
		["tail", 10, 7, 23, 30],
	]);
	assert.deepEqual(p.cut, [{ clipId: "head" }, { clipId: "tail" }]);
});

test("a video across the whole range becomes a head and a tail cut at the right source point", () => {
	const fadeIn = [kf("kf-entry-opacity-0", 0, "opacity", 0), kf("kf-entry-opacity-1", 0.5)];
	const fadeOut = [kf("kf-exit-opacity-0", 19.5), kf("kf-exit-opacity-1", 20, "opacity", 0)];
	const p = plan(
		[
			track("v", "video", [
				clip("long", 5, 20, {
					inPoint: 100,
					outPoint: 120,
					keyframes: [...fadeIn, ...fadeOut],
					fade: { fadeIn: 1, fadeOut: 2 },
				}),
			]),
		],
		10,
		12.4,
	);
	const [head, tail] = clipsOn(p, "v");
	assert.deepEqual(geo(head), ["long", 5, 5, 100, 105]);
	assert.equal(p.cut[0].clipId, "long");
	assert.equal(tail.id, p.cut[0].newClipId, "the tail's new id is reported");
	assert.deepEqual(geo(tail).slice(1), [10, 12.6, 107.4, 120]);
	// The fade-in stays on the head and the fade-out on the tail: no fade at the cut.
	assert.deepEqual(head.keyframes.map((k) => [k.id, k.time]), [
		["kf-entry-opacity-0", 0],
		["kf-entry-opacity-1", 0.5],
	]);
	assert.deepEqual(tail.keyframes.map((k) => [k.id, k.time]), [
		["kf-exit-opacity-0", 12.1],
		["kf-exit-opacity-1", 12.6],
	]);
	assert.deepEqual(head.fade, { fadeIn: 1, fadeOut: 0 });
	assert.deepEqual(tail.fade, { fadeIn: 0, fadeOut: 2 });
});

test("at 2x the source span cut is twice the timeline span, and a reversed clip loses it from the other end", () => {
	// 10 s on the timeline playing 20 s of source at 2x.
	const fast = clip("fast", 0, 10, { inPoint: 0, outPoint: 20, speed: 2 });
	const p = plan([track("v", "video", [fast])], 4, 6);
	const [head, tail] = clipsOn(p, "v");
	assert.deepEqual(geo(head).slice(1), [0, 4, 0, 8]);
	assert.deepEqual(geo(tail).slice(1), [4, 4, 12, 20]);

	// Reversed: the timeline's first seconds are the END of the source.
	const back = clip("back", 0, 10, { inPoint: 0, outPoint: 10, reversed: true });
	const r = plan([track("v", "video", [back])], 4, 6);
	const [rHead, rTail] = clipsOn(r, "v");
	assert.deepEqual(geo(rHead).slice(1), [0, 4, 6, 10]);
	assert.deepEqual(geo(rTail).slice(1), [4, 4, 0, 4]);

	// The store's reading of speed (the speed engine) wins over the clip's fields.
	const viaEngine = plan([track("v", "video", [clip("x", 0, 10, { outPoint: 30 })])], 0, 2, {
		speedOf: () => ({ speed: 3, reversed: false }),
	});
	assert.deepEqual(geo(clipsOn(viaEngine, "v")[0]).slice(1), [0, 8, 6, 30]);
});

test("an image across the range just gets shorter, with its keyframes rebased", () => {
	const still = clip("slide", 0, 10, {
		keyframes: [
			kf("kf-entry-opacity-0", 0, "opacity", 0),
			kf("kf-entry-opacity-1", 0.5),
			kf("zoom-a", 2, "scale", 1),
			kf("zoom-b", 5, "scale", 1.1),
			kf("zoom-c", 8, "scale", 1.2),
			kf("kf-exit-opacity-0", 9.5),
			kf("kf-exit-opacity-1", 10, "opacity", 0),
		],
	});
	const p = plan([track("i", "image", [still])], 4, 6);
	const [after] = clipsOn(p, "i");
	assert.deepEqual(geo(after), ["slide", 0, 8, 0, 8]);
	assert.deepEqual(p.cut, [{ clipId: "slide" }], "no new clip for an image");
	assert.deepEqual(
		after.keyframes.map((k) => [k.id, k.time]),
		[
			["kf-entry-opacity-0", 0],
			["kf-entry-opacity-1", 0.5],
			["zoom-a", 2],
			// Keyed inside the removed stretch: held at the cut.
			["zoom-b", 4],
			["zoom-c", 6],
			["kf-exit-opacity-0", 7.5],
			["kf-exit-opacity-1", 8],
		],
	);

	// The same clip on a video track is still an image when the caller says so.
	const onVideo = plan([track("v", "video", [still])], 4, 6, { hasSourceTime: () => false });
	assert.equal(clipsOn(onVideo, "v").length, 1);
});

test("keyframe helpers: fade-out follows the new end, a head cut moves the rest", () => {
	const keys = [
		kf("kf-entry-opacity-0", 0, "opacity", 0),
		kf("a", 1, "x", 0),
		kf("b", 6, "x", 10),
		kf("kf-exit-opacity-1", 10, "opacity", 0),
	];
	// Tail trim 10 s -> 7 s.
	assert.deepEqual(
		rebaseEdgeKeyframes(keys, 10, 7).map((k) => [k.id, k.time]),
		[
			["kf-entry-opacity-0", 0],
			["a", 1],
			["b", 6],
			["kf-exit-opacity-1", 7],
		],
	);
	// 2 s off the head: the footage keys move 2 s earlier, the edges stay on the edges.
	assert.deepEqual(
		rebaseEdgeKeyframes(keys, 10, 8, 2).map((k) => [k.id, k.time]),
		[
			["kf-entry-opacity-0", 0],
			["a", 0],
			["b", 4],
			["kf-exit-opacity-1", 8],
		],
	);
	// Nothing cut: an untouched copy.
	assert.deepEqual(cutKeyframes(keys, 10, 3, 3), keys);
	assert.notEqual(cutKeyframes(keys, 10, 3, 3)[0], keys[0]);
	// Timeline-second keys (3D): shifted after the range, held at the cut inside it.
	assert.deepEqual(
		cutTimelineKeyframes([kf("p", 2, "y"), kf("q", 11, "y"), kf("r", 20, "y")], 10, 15).map((k) => [
			k.id,
			k.time,
		]),
		[
			["p", 2],
			["q", 10],
			["r", 15],
		],
	);
});

test("a locked track with content after the range refuses the whole edit and is named", () => {
	const tracks = [
		track("v", "video", [clip("a", 0, 30)]),
		track("Voice", "audio", [clip("vo", 0, 30)], { locked: true }),
	];
	const refused = planRippleRange({ tracks, start: 10, end: 12, newClipId });
	assert.equal(refused.ok, false);
	if (!refused.ok) {
		assert.deepEqual(refused.lockedTracks, ["Voice"]);
		assert.match(refused.error, /"Voice"/);
		assert.match(refused.error, /trackIds/);
	}
	// Leaving it out on purpose is allowed.
	const partial = plan(tracks, 10, 12, { trackIds: ["v"] });
	assert.equal(partial.tracks.length, 1);
	// A locked track that ends before the range is not in the way.
	const early = plan(
		[tracks[0], track("Sting", "audio", [clip("s", 0, 5)], { locked: true })],
		10,
		12,
	);
	assert.equal(early.tracks.length, 1);
	// An unknown track id is an error, not a silent no-op.
	const unknown = planRippleRange({ tracks, start: 1, end: 2, trackIds: ["nope"], newClipId });
	assert.equal(unknown.ok, false);
});

test("the background and one-hour full-canvas clips are left for the re-stretch", () => {
	const p = plan(
		[
			track("bg", "background", [clip("bg", 0, 30)]),
			track("v", "video", [clip("a", 0, 30), clip("cover", 0, 3600)]),
		],
		10,
		15,
	);
	assert.equal(p.tracks.length, 1);
	const after = clipsOn(p, "v");
	assert.deepEqual(geo(after.find((c) => c.id === "cover") as Clip), ["cover", 0, 3600, 0, 3600]);
	assert.ok(!p.tracks.some((t) => t.trackId === "bg"), "the background is re-stretched by the store, not cut");
});

test("captions follow, word by word", () => {
	const sub = (id: string, startTime: number, endTime: number, words?: Array<[string, number, number]>) =>
		({
			id,
			text: words ? words.map((w) => w[0]).join(" ") : id,
			startTime,
			endTime,
			...(words
				? { words: words.map(([text, s, e]) => ({ text, startTime: s, endTime: e })) }
				: {}),
		}) as Subtitle;
	const subtitles = [
		sub("before", 0, 4),
		sub("across", 8, 16, [
			["one", 8, 9.5],
			["two", 9.5, 11],
			["three", 11, 14],
			["four", 14.5, 15.5],
			["five", 15.5, 16],
		]),
		sub("inside", 11, 13),
		sub("after", 20, 22, [["later", 20, 22]]),
	];
	const p = plan([track("v", "video", [clip("a", 0, 30)])], 10, 15, { subtitles });
	assert.deepEqual(p.captions, { removed: 1, trimmed: 1, shifted: 1 });
	const out = p.subtitles as Subtitle[];
	assert.deepEqual(
		out.map((s) => [s.id, s.startTime, s.endTime]),
		[
			["before", 0, 4],
			["across", 8, 11],
			["after", 15, 17],
		],
	);
	const across = out[1];
	// "three" was spoken inside the removed stretch; "two" and "four" are clipped to the cut.
	assert.equal(across.text, "one two four five");
	assert.deepEqual(
		across.words?.map((w) => [w.text, w.startTime, w.endTime]),
		[
			["one", 8, 9.5],
			["two", 9.5, 10],
			["four", 10, 10.5],
			["five", 10.5, 11],
		],
	);
	assert.deepEqual(out[2].words?.[0], { text: "later", startTime: 15, endTime: 17 });

	// Captions on a track that was left out stay put.
	const captionsTrack = track("cc", "captions", []);
	const partial = plan([track("v", "video", [clip("a", 0, 30)]), captionsTrack], 10, 15, {
		subtitles,
		trackIds: ["v"],
	});
	assert.equal(partial.subtitles, null);
});

test("markers follow only when every track is cut; a transition goes with a clip the range removes", () => {
	const markers = [
		{ id: "m1", time: 5, label: "", color: "" },
		{ id: "m2", time: 12, label: "", color: "" },
		{ id: "m3", time: 20, label: "", color: "" },
	] as Marker[];
	const transitions = [
		{ id: "t-ab", clipAId: "a", clipBId: "b", type: "crossfade", duration: 1, params: {} },
		{ id: "t-cd", clipAId: "c", clipBId: "d", type: "crossfade", duration: 1, params: {} },
	] as unknown as Transition[];
	const tracks = [
		track(
			"i",
			"image",
			[clip("a", 0, 10), clip("b", 10, 5), clip("c", 15, 5), clip("d", 20, 5)],
			{ transitions },
		),
	];
	const p = plan(tracks, 10, 15, { markers });
	assert.deepEqual(
		(p.markers as Marker[]).map((m) => [m.id, m.time]),
		[
			["m1", 5],
			["m3", 15],
		],
	);
	assert.deepEqual(p.markerCounts, { removed: 1, shifted: 1 });
	assert.deepEqual(p.transitionsRemoved, ["t-ab"]);
	assert.deepEqual(p.tracks[0].transitions.map((t) => t.id), ["t-cd"]);

	assert.equal(plan(tracks, 10, 15, { markers, trackIds: ["i"] }).markers, null);
});

test("text, graphics and 3D clips follow; 3D keyframes are in timeline seconds", () => {
	const tracks = [
		track("v", "video", [clip("a", 0, 30)]),
		track("t", "text", []),
		track("s", "scene3d", []),
		track("o", "object3d", []),
	];
	const p = plan(tracks, 10, 15, {
		engineClips: [
			{ id: "title", trackId: "t", kind: "text", startTime: 0, duration: 5 },
			{ id: "gone", trackId: "t", kind: "text", startTime: 11, duration: 3 },
			{
				id: "lower",
				trackId: "t",
				kind: "text",
				startTime: 8,
				duration: 12,
				keyframes: [kf("kf-exit-opacity-1", 12, "opacity", 0)],
			},
			{ id: "late", trackId: "t", kind: "text", startTime: 20, duration: 4 },
			{
				id: "scene",
				trackId: "s",
				kind: "scene3d",
				startTime: 0,
				duration: 30,
				keyframes: [kf("cam-1", 5, "camera.position.x"), kf("cam-2", 25, "camera.position.x")],
				keyframeTimes: "timeline",
			},
			{
				id: "prop",
				trackId: "o",
				kind: "object3d",
				startTime: 20,
				duration: 5,
				keyframes: [kf("y-1", 20, "transform.position.y"), kf("y-2", 25, "transform.position.y")],
				keyframeTimes: "timeline",
			},
		],
	});
	assert.deepEqual(p.engineRemoved, [{ id: "gone", kind: "text", trackId: "t" }]);
	const byId = new Map(p.engineUpdated.map((u) => [u.id, u]));
	assert.ok(!byId.has("title"), "a clip before the range is untouched");
	assert.deepEqual(
		[byId.get("lower")?.startTime, byId.get("lower")?.duration],
		[8, 7],
	);
	assert.deepEqual(byId.get("lower")?.keyframes?.map((k) => k.time), [7]);
	assert.deepEqual([byId.get("late")?.startTime, byId.get("late")?.duration], [15, 4]);
	assert.equal(byId.get("late")?.keyframes, undefined, "a clip that only moved keeps its keyframes as they are");
	assert.deepEqual([byId.get("scene")?.startTime, byId.get("scene")?.duration], [0, 25]);
	assert.deepEqual(byId.get("scene")?.keyframes?.map((k) => k.time), [5, 20]);
	assert.deepEqual([byId.get("prop")?.startTime, byId.get("prop")?.duration], [15, 5]);
	assert.deepEqual(byId.get("prop")?.keyframes?.map((k) => k.time), [15, 20]);
});

test("where a time lands, and ranges that are not ranges", () => {
	const p = plan([track("v", "video", [clip("a", 0, 30)])], 10, 15);
	assert.equal(p.mapTime(4), 4);
	assert.equal(p.mapTime(12), 10, "a playhead inside the range lands on the cut");
	assert.equal(p.mapTime(20), 15);
	for (const [start, end] of [
		[5, 5],
		[6, 5],
		[0, Number.NaN],
	]) {
		assert.equal(planRippleRange({ tracks: [], start, end, newClipId }).ok, false);
	}
	// Nothing after the range: nothing to do, and that is not an error.
	const empty = plan([track("v", "video", [clip("a", 0, 5)])], 10, 15);
	assert.equal(empty.tracks.length, 0);
	assert.equal(empty.subtitles, null);
});

/** Keyframes as [id, time, value], values rounded past float noise. */
const keyed = (c: Clip) =>
	c.keyframes.map((k) => [k.id, k.time, Math.round((k.value as number) * 1e6) / 1e6]);

test("on footage, a key moved to a cut takes the value the animation had on that frame", () => {
	// A linear pan from x 0 to x 100 over a 10 s shot.
	const pan = [kf("p0", 0, "x", 0), kf("p1", 10, "x", 100)];

	// Across the whole range: the head ends on the frame at 4 s, the tail starts
	// on the one at 6 s, and each moves exactly as that stretch did before.
	const split = plan([track("v", "video", [clip("shot", 0, 10, { keyframes: pan })])], 4, 6);
	const [head, tail] = clipsOn(split, "v");
	assert.deepEqual(keyed(head), [
		["p0", 0, 0],
		["p1", 4, 40],
	]);
	assert.deepEqual(keyed(tail), [
		["p0", 0, 60],
		["p1", 4, 100],
	]);

	// The range takes the shot's end: it now ends on the frame at 8 s.
	const lostEnd = plan([track("v", "video", [clip("shot", 0, 10, { keyframes: pan })])], 8, 12);
	assert.deepEqual(keyed(clipsOn(lostEnd, "v")[0]), [
		["p0", 0, 0],
		["p1", 8, 80],
	]);

	// The range takes its start: it now starts 3 s into its source, on the frame at 3 s.
	const lostStart = plan([track("v", "video", [clip("shot", 5, 10, { keyframes: pan })])], 2, 8);
	const [late] = clipsOn(lostStart, "v");
	assert.deepEqual(geo(late), ["shot", 2, 7, 3, 10]);
	assert.deepEqual(keyed(late), [
		["p0", 0, 30],
		["p1", 7, 100],
	]);

	// An image has no frames to match: its keys keep their own values and the
	// animation closes over the gap.
	const still = plan([track("i", "image", [clip("card", 0, 10, { keyframes: pan })])], 8, 12);
	assert.deepEqual(keyed(clipsOn(still, "i")[0]), [
		["p0", 0, 0],
		["p1", 8, 100],
	]);
});

test("volume and pan automation are cut with the sound, holding the level at each cut", () => {
	const fall = [
		{ time: 0, value: 1 },
		{ time: 10, value: 0 },
	];
	assert.deepEqual(cutAutomation(fall, 0, 4), [
		{ time: 0, value: 1 },
		{ time: 4, value: 0.6 },
	]);
	assert.deepEqual(cutAutomation(fall, 6, 10), [
		{ time: 0, value: 0.4 },
		{ time: 4, value: 0 },
	]);
	// A point on the cut is not doubled.
	assert.deepEqual(
		cutAutomation(
			[
				{ time: 2, value: 0.5 },
				{ time: 6, value: 1 },
			],
			6,
			10,
		),
		[{ time: 0, value: 1 }],
	);
	assert.deepEqual(cutAutomation([], 0, 4), []);

	const voice = clip("voice", 0, 10, {
		automation: { volume: fall, pan: [{ time: 2, value: -1 }] },
	});
	const p = plan([track("a", "audio", [voice])], 4, 6);
	const [head, tail] = clipsOn(p, "a");
	assert.deepEqual(head.automation, {
		volume: [
			{ time: 0, value: 1 },
			{ time: 4, value: 0.6 },
		],
		pan: [{ time: 2, value: -1 }],
	});
	assert.deepEqual(tail.automation, {
		volume: [
			{ time: 0, value: 0.4 },
			{ time: 4, value: 0 },
		],
		pan: [{ time: 0, value: -1 }],
	});
});

test("a transition stays on the cut it sits on while both its clips survive", () => {
	const t = (id: string, clipAId: string, clipBId: string, duration = 1) =>
		({ id, clipAId, clipBId, type: "crossfade", duration, params: {} }) as unknown as Transition;
	const joins = (p: RippleRangePlan) =>
		p.tracks[0].transitions.map((x) => [x.id, x.clipAId, x.clipBId, x.duration]);

	// Slides: the middle one gets shorter, and the crossfades either side of it stay.
	const slides = plan(
		[
			track("i", "image", [clip("a", 0, 10), clip("b", 10, 10), clip("c", 20, 10)], {
				transitions: [t("ab", "a", "b"), t("bc", "b", "c")],
			}),
		],
		12,
		15,
	);
	assert.deepEqual(clipsOn(slides, "i").map(geo), [
		["a", 0, 10, 0, 10],
		["b", 10, 7, 0, 7],
		["c", 17, 10, 0, 10],
	]);
	assert.deepEqual(joins(slides), [
		["ab", "a", "b", 1],
		["bc", "b", "c", 1],
	]);
	assert.deepEqual(slides.transitionsRemoved, []);

	// Footage cut in two: its end now belongs to the tail piece, and so does the
	// transition there, held to the tail's 2 s.
	const shots = plan(
		[
			track("v", "video", [clip("a", 0, 10), clip("b", 10, 10), clip("c", 20, 10)], {
				transitions: [t("ab", "a", "b"), t("bc", "b", "c", 3)],
			}),
		],
		15,
		18,
	);
	const tailId = shots.cut[0].newClipId;
	assert.ok(tailId);
	assert.deepEqual(joins(shots), [
		["ab", "a", "b", 1],
		["bc", tailId, "c", 2],
	]);
	assert.deepEqual(shots.transitionsRemoved, []);
});

test("float noise at an edge leaves no sliver of a clip behind", () => {
	// Starting a hair before the range, the clip loses its start; it does not
	// become a 0.0000001 s head and a tail.
	const early = plan([track("v", "video", [clip("noisy", 10 - 1e-7, 5)])], 10, 12);
	assert.deepEqual(clipsOn(early, "v").map(geo), [["noisy", 10, 3, 2, 5]]);
	assert.deepEqual(early.cut, [{ clipId: "noisy" }]);
	// Ending a hair after it, the clip loses its end, with no tail piece.
	const late = plan([track("v", "video", [clip("noisy", 8, 4 + 1e-7)])], 10, 12);
	assert.deepEqual(clipsOn(late, "v").map(geo), [["noisy", 8, 2, 0, 2]]);
	assert.deepEqual(late.cut, [{ clipId: "noisy" }]);
});

test("sound fades stay on a clip's outer edges, each no longer than what is left", () => {
	const faded = clip("music", 0, 10, { fade: { fadeIn: 3, fadeOut: 3 } });
	const p = plan([track("a", "audio", [faded])], 2, 9);
	const [head, tail] = clipsOn(p, "a");
	assert.deepEqual([head.duration, head.fade], [2, { fadeIn: 2, fadeOut: 0 }]);
	assert.deepEqual([tail.duration, tail.fade], [1, { fadeIn: 0, fadeOut: 1 }]);
	// Losing its end, a clip keeps both fades: the fade-out now ends where the clip does.
	const shortened = plan([track("a", "audio", [faded])], 8, 12);
	assert.deepEqual(clipsOn(shortened, "a")[0].fade, { fadeIn: 3, fadeOut: 3 });
});
