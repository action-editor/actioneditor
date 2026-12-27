/**
 * The Motion section's model: a hand-edited clip shows Custom in every row,
 * a knob change from Custom starts at the Look's spec, and the section makes
 * exactly one applyMotionToClip call per change (one undo step).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	baseSpec,
	CUSTOM_VALUE,
	FOLLOW_NONE,
	followValue,
	knobOptionLabel,
	knobRows,
	MOTION_KNOB_LABELS,
	nextSpec,
	toggleRows,
} from "../packages/actioneditor-editor/editor/motion/inspector-model";
import { MOTION_KNOBS, type MotionSpec, motionForLook } from "../lib/template/components/motion";

const knobKeys = Object.keys(MOTION_KNOBS) as Array<keyof typeof MOTION_KNOBS>;

test("knobRows shows a spec's values, one row per knob in MOTION_KNOBS order", () => {
	const spec = motionForLook("punchy");
	const rows = knobRows(spec);
	assert.deepEqual(
		rows.map((r) => r.key),
		knobKeys,
	);
	for (const row of rows) {
		assert.equal(row.value, spec[row.key]);
		assert.equal(row.custom, false);
		assert.equal(row.label, MOTION_KNOB_LABELS[row.key]);
		assert.ok(row.options.includes(row.value as never), `${row.key} option list holds its value`);
	}
});

test("a custom clip shows Custom as the selected value in every row and an unset toggle", () => {
	for (const row of knobRows(CUSTOM_VALUE, { look: "clean" })) {
		assert.equal(row.value, CUSTOM_VALUE);
		assert.equal(row.custom, true);
		// The options stay the real enum: Custom is added by the component as an extra option.
		assert.ok(!row.options.includes(CUSTOM_VALUE as never));
	}
	for (const t of toggleRows(CUSTOM_VALUE)) assert.equal(t.value, null);
	assert.equal(followValue(CUSTOM_VALUE), CUSTOM_VALUE);
});

test("an untouched clip (null) shows the Look's spec", () => {
	const look = motionForLook("cinematic");
	const rows = knobRows(null, { look: "cinematic" });
	for (const row of rows) assert.equal(row.value, look[row.key]);
	assert.equal(followValue(null), FOLLOW_NONE);
	assert.deepEqual(baseSpec(null, { look: "cinematic" }), look);
});

test("words and shapes start with no frame, whatever the Look's is; one that was picked stays", () => {
	const words = { look: "playful", kind: "callout_box", unframed: true } as const;
	assert.equal(knobRows(null, words).find((row) => row.key === "frame")?.value, "none");
	assert.equal(nextSpec(CUSTOM_VALUE, { knob: "enter", value: "pop" }, words).frame, "none");
	assert.equal(nextSpec({ ...motionForLook("playful"), frame: "pill" }, { knob: "enter", value: "pop" }, words).frame, "pill");
	assert.equal(baseSpec(null, { look: "playful", kind: "callout_box" }).frame, "circle", "a picture has the Look's");
});

test("nextSpec from Custom starts at motionForLook(look) and sets the one knob", () => {
	const spec = nextSpec(CUSTOM_VALUE, { knob: "enter", value: "pop" }, { look: "playful" });
	const expected: MotionSpec = { ...motionForLook("playful"), enter: "pop" };
	assert.deepEqual(spec, expected);
	// The kind's overrides apply too.
	const sticker = nextSpec(CUSTOM_VALUE, { knob: "speed", value: "fast" }, { look: "clean", kind: "sticker" });
	assert.equal(sticker.enter, motionForLook("clean", "sticker").enter);
	assert.equal(sticker.speed, "fast");
});

test("nextSpec from a spec changes only that knob", () => {
	const current = motionForLook("corporate");
	const spec = nextSpec(current, { knob: "rest", value: "pip-bl" });
	assert.equal(spec.rest, "pip-bl");
	const { rest: _a, ...restOfNext } = spec;
	const { rest: _b, ...restOfCurrent } = current;
	assert.deepEqual(restOfNext, restOfCurrent);
	// Toggles are booleans.
	assert.equal(nextSpec(current, { knob: "shadow", value: false }).shadow, false);
	assert.equal(nextSpec(current, { knob: "snapToBeat", value: false }).snapToBeat, false);
	// An unknown enum value leaves the spec alone.
	assert.deepEqual(nextSpec(current, { knob: "enter", value: "teleport" }), current);
});

test("the Follow picker sets and clears follow", () => {
	const current = motionForLook("clean");
	const face = nextSpec(current, { knob: "follow", value: "face" });
	assert.equal(face.follow, "face");
	assert.equal(followValue(face), "face");
	const none = nextSpec(face, { knob: "follow", value: FOLLOW_NONE });
	assert.equal("follow" in none, false);
	assert.equal(followValue(none), FOLLOW_NONE);
	assert.deepEqual(nextSpec(current, { knob: "follow", value: "satellite" }), current);
});

test("one knob change is one applyMotionToClip call with the full spec", async () => {
	const calls: Array<{ clipId: string; motion: MotionSpec | "custom" }> = [];
	const applyMotionToClip = async (clipId: string, motion: MotionSpec | "custom") => {
		calls.push({ clipId, motion });
		return { ok: true, clipId, applied: motion, soundClipIds: [] as string[] };
	};
	// What the component does on a change: build the spec, call once.
	const change = async (current: MotionSpec | "custom" | null, knob: "enter" | "idle", value: string) => {
		const spec = nextSpec(current, { knob, value }, { look: "clean" });
		const res = await applyMotionToClip("clip-1", spec);
		return res.applied;
	};
	const first = await change(CUSTOM_VALUE, "enter", "drop");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].clipId, "clip-1");
	assert.equal((calls[0].motion as MotionSpec).enter, "drop");
	assert.equal((calls[0].motion as MotionSpec).rest, motionForLook("clean").rest);
	await change(first, "idle", "sway");
	assert.equal(calls.length, 2);
	assert.equal((calls[1].motion as MotionSpec).enter, "drop", "the earlier change survives");
	assert.equal((calls[1].motion as MotionSpec).idle, "sway");
});

test("option labels read as words", () => {
	assert.equal(knobOptionLabel("fly-left"), "Fly left");
	assert.equal(knobOptionLabel("tilt3d"), "Tilt 3d");
	assert.equal(knobOptionLabel("custom"), "Custom");
	assert.equal(knobOptionLabel("none"), "None");
});
