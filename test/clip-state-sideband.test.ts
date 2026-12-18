import assert from "node:assert/strict";

/**
 * A saved template reopens with its media clips as they were left: effects
 * chain, keyframes, audio fades and cross-clip transitions. None has a
 * ShotStack field, so before the `openreelClip` marker a save dropped all of
 * them (a blurred end card and a push-in rendered in the session and were
 * gone in every render of the saved template).
 */

import {
	CLIP_STATE_META_KEY,
	clipStateFor,
	readClipState,
	transitionsFromClipStates,
	withClipState,
} from "../lib/clip/state-sideband";
import { openReelToShotstack, shotstackToOpenReel, type ShotstackEdit } from "../lib/template/converter";

const edit: ShotstackEdit = {
	timeline: {
		tracks: [
			{
				clips: [
					{ asset: { type: "video", src: "https://example.com/a.mp4", trim: 4 }, start: 0, length: 5 },
					{ asset: { type: "video", src: "https://example.com/b.mp4", trim: 10 }, start: 5, length: 5 },
				],
			},
		],
	},
	output: { format: "mp4", size: { width: 1920, height: 1080 } },
} as unknown as ShotstackEdit;

/** Save, push through JSON (what Postgres JSONB does), and load again. */
function reload(project: ReturnType<typeof shotstackToOpenReel>) {
	const saved = JSON.parse(JSON.stringify(openReelToShotstack(project))) as ShotstackEdit;
	return { saved, project: shotstackToOpenReel(saved) };
}

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed++;
	console.log(`  ok ${name}`);
}

console.log("clip-state-sideband");

test("a plain template saves without a marker, and every clip with its id", () => {
	// The id used to be written only beside a marker, so a plain clip came back
	// under a new id on every reload and whatever is kept by clip id (a crop, a
	// mask) lost its clip. See test/template-id-roundtrip.test.ts.
	const project = shotstackToOpenReel(edit);
	const ids = project.timeline.tracks[0].clips.map((c) => c.id);
	const { saved, project: again } = reload(project);
	const clips = saved.timeline.tracks[0].clips as unknown as Record<string, unknown>[];
	for (const clip of clips) assert.equal(CLIP_STATE_META_KEY in clip, false);
	assert.deepEqual(clips.map((c) => c.id), ids);
	assert.deepEqual(again.timeline.tracks[0].clips.map((c) => c.id), ids);
});

test("effects, keyframes, fades and a transition survive two save/load cycles", () => {
	const project = shotstackToOpenReel(edit);
	const track = project.timeline.tracks[0];
	const [a, b] = track.clips;
	b.effects = [
		{ id: "fx1", type: "blur", params: { radius: 22 }, enabled: true },
		{ id: "fx2", type: "brightness", params: { value: -40 }, enabled: true },
	];
	a.keyframes = [
		{ id: "k1", time: 0, property: "transform.scale.x", value: 1, easing: "linear" },
		{ id: "k2", time: 5, property: "transform.scale.x", value: 1.12, easing: "linear" },
	];
	(a as unknown as Record<string, unknown>).fade = { fadeIn: 0.5, fadeOut: 0 };
	track.transitions = [{ id: "t1", clipAId: a.id, clipBId: b.id, type: "crossfade", duration: 0.5, params: {} }];

	let current = project;
	for (let i = 0; i < 2; i++) current = reload(current).project;

	const t2 = current.timeline.tracks[0];
	const [a2, b2] = t2.clips;
	assert.equal(a2.id, a.id, "the transition source keeps its id");
	assert.equal(b2.id, b.id);
	assert.deepEqual(b2.effects.map((e) => e.type), ["blur", "brightness"]);
	assert.equal(b2.effects[0].params.radius, 22);
	assert.equal(a2.keyframes.length, 2, "keyframes are not doubled by a second load");
	assert.equal(a2.keyframes[1].value, 1.12);
	assert.deepEqual((a2 as unknown as Record<string, unknown>).fade, { fadeIn: 0.5, fadeOut: 0 });
	assert.equal(t2.transitions.length, 1);
	assert.deepEqual(
		{ ...t2.transitions[0], id: "" },
		{ id: "", clipAId: a.id, clipBId: b.id, type: "crossfade", duration: 0.5, params: {} },
	);
	assert.equal(a2.inPoint, 4, "trim is unchanged");
	assert.equal(b2.inPoint, 10);
});

test("clearing the state removes a stale marker the original clip carried", () => {
	const project = shotstackToOpenReel(edit);
	project.timeline.tracks[0].clips[1].effects = [{ id: "fx", type: "blur", params: { radius: 5 }, enabled: true }];
	const once = reload(project).project;
	once.timeline.tracks[0].clips[1].effects = [];
	const { saved } = reload(once);
	const clip = saved.timeline.tracks[0].clips[1] as unknown as Record<string, unknown>;
	assert.equal(CLIP_STATE_META_KEY in clip, false);
});

test("a transition whose source clip is gone is dropped", () => {
	const states = new Map([["b", { transitionFrom: { clipId: "missing", type: "wipe", duration: 1, params: {} } }]]);
	assert.deepEqual(transitionsFromClipStates([{ id: "b" }], states, () => "x"), []);
});

test("the reader rejects malformed fields", () => {
	const state = readClipState({
		[CLIP_STATE_META_KEY]: {
			effects: "nope",
			keyframes: [1, null, { id: "k" }],
			fade: { fadeIn: -2, fadeOut: "x" },
			transitionFrom: { clipId: "a", type: "crossfade", duration: 0 },
		},
	});
	assert.deepEqual(state, { keyframes: [{ id: "k" }], fade: { fadeIn: 0, fadeOut: 0 } });
});

test("withClipState always writes the clip's own id, over one carried in", () => {
	const out = withClipState({ start: 0 }, "clip-a", clipStateFor({ id: "clip-a" }, []));
	assert.deepEqual(out, { start: 0, id: "clip-a" });
	// A duplicated clip's preserved original still holds its source's id.
	const copy = withClipState({ start: 0, id: "clip-a" }, "clip-b", undefined);
	assert.deepEqual(copy, { start: 0, id: "clip-b" });
});

console.log(`${passed} passed`);
