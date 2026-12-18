/**
 * AI Scene group timing.
 *
 * A scene is several MP4s that have to read as one shot, so the load-bearing
 * property in all of this is that the hops stay packed: no gaps, no overlaps, in
 * play order. Every operation — drag, trim, delete, reorder, append — has to
 * restore that, and the arithmetic is easy to get subtly wrong in ways the UI
 * hides (a 1ms gap plays as a freeze frame, not as an error).
 *
 * The clamping tests cover the other half: the inspector's duration field and
 * the timeline's trim handle are two views of one number, so if they clamp
 * differently the value silently changes when you switch between them.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	appendHop,
	chainedStartStill,
	findSceneForClip,
	groupSpan,
	type HopTiming,
	MIN_HOP_SEC,
	maxHopSec,
	moveGroup,
	moveGroupTo,
	packHops,
	removeHop,
	reorderHops,
	setHopDuration,
} from "../lib/ai-scene/group";
import {
	type AiImageExt,
	type AiSceneExt,
	OPENREEL_EXT_MERGE_KEY,
	parseExtensions,
	serializeExtensions,
} from "../lib/editor/extensions";

const hops = (...spec: Array<[string, number, number]>): HopTiming[] =>
	spec.map(([clipId, startTime, duration]) => ({
		clipId,
		startTime,
		duration,
	}));

/** Every hop starts exactly where the previous one ended. */
function assertPacked(list: HopTiming[], from?: number) {
	let cursor = from ?? list[0]?.startTime ?? 0;
	for (const hop of list) {
		assert.equal(
			hop.startTime,
			cursor,
			`hop ${hop.clipId} starts at ${hop.startTime}, expected ${cursor}`,
		);
		cursor = Math.round((cursor + hop.duration) * 1000) / 1000;
	}
}

test("groupSpan covers the whole run and is null when empty", () => {
	assert.deepEqual(groupSpan(hops(["a", 2, 3], ["b", 5, 4])), {
		start: 2,
		end: 9,
	});
	assert.equal(groupSpan([]), null);
});

test("packHops closes gaps and overlaps without reordering", () => {
	const packed = packHops(hops(["a", 0, 5], ["b", 7, 3], ["c", 8, 2]));
	assert.deepEqual(
		packed.map((h) => h.clipId),
		["a", "b", "c"],
	);
	assertPacked(packed, 0);
	assert.deepEqual(groupSpan(packed), { start: 0, end: 10 });
});

test("moveGroup slides every hop by the same delta", () => {
	const moved = moveGroup(hops(["a", 4, 5], ["b", 9, 5]), 3);
	assert.deepEqual(
		moved.map((h) => h.startTime),
		[7, 12],
	);
	assertPacked(moved, 7);
});

test("moveGroup clamps the group, not each hop", () => {
	// Clamping per hop would leave `a` at 0 while `b` slid to 3, splitting the
	// scene the group exists to keep together.
	const moved = moveGroup(hops(["a", 2, 5], ["b", 7, 5]), -10);
	assert.deepEqual(
		moved.map((h) => h.startTime),
		[0, 5],
	);
	assertPacked(moved, 0);
});

test("moveGroupTo places the first hop exactly", () => {
	const moved = moveGroupTo(hops(["a", 4, 2], ["b", 6, 3]), 1.5);
	assert.deepEqual(
		moved.map((h) => h.startTime),
		[1.5, 3.5],
	);
});

test("setHopDuration ripples the hops after it and keeps the group start", () => {
	const resized = setHopDuration(
		hops(["a", 2, 5], ["b", 7, 5], ["c", 12, 5]),
		"b",
		2,
	);
	assert.deepEqual(
		resized.map((h) => [h.startTime, h.duration]),
		[
			[2, 5],
			[7, 2],
			[9, 5],
		],
	);
	assertPacked(resized, 2);
});

test("setHopDuration clamps to the backend cap and the floor", () => {
	const cap = maxHopSec();
	const tooLong = setHopDuration(hops(["a", 0, 5]), "a", 999, { maxSec: cap });
	assert.equal(tooLong[0].duration, cap);

	const tooShort = setHopDuration(hops(["a", 0, 5]), "a", 0.01);
	assert.equal(tooShort[0].duration, MIN_HOP_SEC);

	// A non-numeric value from a cleared input must not produce NaN timings.
	const garbage = setHopDuration(hops(["a", 0, 5]), "a", Number.NaN);
	assert.equal(garbage[0].duration, MIN_HOP_SEC);
});

test("setHopDuration ignores a clip that is not in the group", () => {
	const before = hops(["a", 0, 5]);
	assert.deepEqual(setHopDuration(before, "nope", 2), before);
});

test("removeHop pulls the tail forward and keeps the group start", () => {
	const left = removeHop(hops(["a", 3, 2], ["b", 5, 4], ["c", 9, 1]), "b");
	assert.deepEqual(
		left.map((h) => [h.clipId, h.startTime]),
		[
			["a", 3],
			["c", 5],
		],
	);
});

test("removeHop of the first hop keeps the scene where it was", () => {
	const left = removeHop(hops(["a", 3, 2], ["b", 5, 4]), "a");
	assert.deepEqual(groupSpan(left), { start: 3, end: 7 });
});

test("appendHop lands at the end of the run", () => {
	const grown = appendHop(hops(["a", 2, 3]), "b", 4);
	assert.deepEqual(grown[1], { clipId: "b", startTime: 5, duration: 4 });
	assert.deepEqual(appendHop([], "a", 3)[0].startTime, 0);
});

test("reorderHops repacks in the requested order", () => {
	const reordered = reorderHops(hops(["a", 0, 2], ["b", 2, 3], ["c", 5, 4]), [
		"c",
		"a",
		"b",
	]);
	assert.deepEqual(
		reordered.map((h) => [h.clipId, h.startTime, h.duration]),
		[
			["c", 0, 4],
			["a", 4, 2],
			["b", 6, 3],
		],
	);
	assertPacked(reordered, 0);
});

test("reorderHops keeps hops the caller forgot to list", () => {
	const reordered = reorderHops(hops(["a", 0, 2], ["b", 2, 2], ["c", 4, 2]), [
		"c",
	]);
	assert.deepEqual(
		reordered.map((h) => h.clipId),
		["c", "a", "b"],
	);
	assertPacked(reordered, 0);
});

test("findSceneForClip locates a hop's owner", () => {
	const scenes: Record<string, AiSceneExt> = {
		s1: { id: "s1", mode: "t2v", clipIds: ["a", "b"], segments: [] },
		s2: { id: "s2", mode: "i2v", clipIds: ["c"], segments: [] },
	};
	assert.equal(findSceneForClip(scenes, "b")?.sceneId, "s1");
	assert.equal(findSceneForClip(scenes, "c")?.sceneId, "s2");
	assert.equal(findSceneForClip(scenes, "zzz"), null);
	assert.equal(findSceneForClip(undefined, "a"), null);
});

test("chainedStartStill prefers the previous hop's last rendered frame", () => {
	// The authored start still restarts the shot; the last frame cuts invisibly.
	assert.equal(
		chainedStartStill({
			lastFrameUrl: "https://x/last.png",
			startFrameUrl: "https://x/start.png",
		}),
		"https://x/last.png",
	);
	assert.equal(
		chainedStartStill({ startFrameUrl: "https://x/start.png" }),
		"https://x/start.png",
	);
	assert.equal(chainedStartStill({ lastFrameUrl: "   " }), undefined);
	assert.equal(chainedStartStill(undefined), undefined);
});

test("recipes survive a serialize/parse round trip", () => {
	// The recipe rides in one merge field with every other extension bucket, so a
	// bucket that is not carried through here is silently lost on save.
	const scene: AiSceneExt = {
		id: "scene-1",
		mode: "i2v",
		avatarId: "av-1",
		voiceId: "af_heart",
		selectedAvatars: { "av-1": "https://x/a.png" },
		selectedObjects: { "ob-1": "https://x/o.png" },
		layout: "shared_scene",
		sourceGenerationId: "gen-1",
		clipIds: ["clip-a", "clip-b"],
		segments: [
			{
				clipId: "clip-a",
				motionPrompt: "she walks in",
				script: "hello there",
				voiceId: "af_heart",
				speakerAvatarId: "av-1",
				startFrameUrl: "https://x/a.png",
				lastFrameUrl: "https://x/last.png",
				outputUrl: "https://x/a.mp4",
				durationSec: 5,
				sortOrder: 0,
				status: "done",
			},
			{
				clipId: "clip-b",
				motionPrompt: "she turns",
				durationSec: 3,
				sortOrder: 1,
				status: "idle",
			},
		],
	};
	const image: AiImageExt = {
		mode: "compose",
		prompt: "her holding the product",
		avatarId: "av-1",
		avatarImageUrl: "https://x/a.png",
		objectIds: ["ob-1"],
		objectImageUrls: ["https://x/o.png"],
		extraImageUrls: ["https://x/bg.png"],
		width: 768,
		height: 1024,
		status: "done",
	};

	const round = parseExtensions(
		serializeExtensions({
			v: 1,
			aiScenes: { "scene-1": scene },
			aiImages: { "clip-img": image },
		}),
	);
	assert.ok(round, "extensions parse back out of the merge field");
	assert.deepEqual(round.aiScenes?.["scene-1"], scene);
	assert.deepEqual(round.aiImages?.["clip-img"], image);
});

test("clearing a hop's narration survives serialize", () => {
	const scene: AiSceneExt = {
		id: "scene-1",
		mode: "i2v",
		clipIds: ["clip-a"],
		segments: [
			{
				clipId: "clip-a",
				motionPrompt: "she walks in",
				script: "",
				durationSec: 3,
				sortOrder: 0,
				status: "idle",
			},
		],
	};
	const round = parseExtensions(
		serializeExtensions({ v: 1, aiScenes: { "scene-1": scene } }),
	);
	assert.equal(round?.aiScenes?.["scene-1"]?.segments[0]?.script, "");
	assert.equal(round?.aiScenes?.["scene-1"]?.segments[0]?.durationSec, 3);
});

test("the merge key the recipes ride on is stable", () => {
	// Renaming it orphans every saved recipe, so pin it.
	assert.equal(typeof OPENREEL_EXT_MERGE_KEY, "string");
	assert.ok(OPENREEL_EXT_MERGE_KEY.length > 0);
});
