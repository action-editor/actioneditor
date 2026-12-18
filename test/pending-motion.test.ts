/**
 * Motion graphics a template carries as recipes: the composer writes the
 * `openreelMotion` sideband, the converter collects it per OpenReel clip id,
 * and the pending-motion plan hands the editor exactly the clips that still
 * need keying — never one that already has a motion entry.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { compiledToEdit } from "../lib/template/components/build-edit";
import { compileGraphic } from "../lib/template/components/graphics-recipes";
import { readClipMotion, shotstackToOpenReel } from "../lib/template/converter";
import { pendingMotionPlan } from "../packages/actioneditor-editor/editor/motion/pending-motion";

const PIC = "https://cdn.example.com/a.jpg";

test("the converter collects a composed graphic's motion by the clip id it assigns", () => {
	const scene = compileGraphic(
		{ kind: "floating_clip", values: { MEDIA: PIC }, motion: { enter: "drop", rest: "pip-bl" } },
		"16:9",
		{ mergePrefix: "S1_" },
	);
	const edit = compiledToEdit([scene], "16:9");
	const project = shotstackToOpenReel(edit as never, { projectName: "t", projectId: "p" });
	const pending = project._shotstack?.motionByClipId ?? {};
	const ids = Object.keys(pending);
	assert.ok(ids.length >= 1, "at least the picture is pending");
	const mediaClipIds = new Set(project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id)));
	const textClipIds = new Set(Object.keys(project._shotstack?.textClipData ?? {}));
	const shapeClipIds = new Set(Object.keys(project._shotstack?.shapeClipData ?? {}));
	for (const id of ids) {
		assert.ok(
			mediaClipIds.has(id) || textClipIds.has(id) || shapeClipIds.has(id),
			`${id} names a clip the project will hold`,
		);
	}
	const picture = ids.map((id) => pending[id]).find((m) => m.kind === "floating_clip" && m.spec);
	assert.ok(picture, "the picture carries its kind and spec");
	assert.equal(picture.spec?.enter, "drop");
	assert.equal(picture.spec?.rest, "pip-bl");
	assert.ok(picture.zone && picture.zone.w > 0 && picture.zone.h > 0, "the recipe's zone pins the rest");
});

test("readClipMotion keeps the valid fields and drops the rest", () => {
	const m = readClipMotion({
		openreelMotion: {
			kind: "zoom_still",
			spec: { enter: "pop" },
			zone: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
			zoomTo: { x: 0.2, y: 0.3, scale: 1.25 },
			pathPoints: [{ x: 0, y: 0, t: 0 }, { x: 1, y: 1, t: 2 }, { x: "no" }],
			maskHole: { x: 0.2, y: 0.2, w: 0.3, h: 0.3, shape: "circle" },
			fillLength: true,
			wipeReveal: "rl",
			rotate3d: { x: 10, y: "y" },
			muted: true,
		},
	});
	assert.ok(m);
	assert.equal(m.kind, "zoom_still");
	assert.deepEqual(m.spec, { enter: "pop" });
	assert.deepEqual(m.zoomTo, { x: 0.2, y: 0.3, scale: 1.25 });
	assert.equal(m.pathPoints?.length, 2, "a malformed point is dropped");
	assert.equal(m.maskHole?.shape, "circle");
	assert.equal(m.fillLength, true);
	assert.equal(m.wipeReveal, undefined, "only the lr wipe exists");
	assert.deepEqual(m.rotate3d, { x: 10, y: 0, z: 0 });
	assert.equal(m.muted, true);
	assert.equal(readClipMotion({}), undefined);
	assert.equal(readClipMotion({ openreelMotion: { zone: { x: 0, y: 0, w: 0, h: 1 } } }), undefined, "an empty zone is nothing");
});

test("pendingMotionPlan skips clips the editor already keyed", () => {
	const pending = {
		a: { kind: "floating_clip", spec: { enter: "pop" } },
		b: { kind: "keyword_pop", spec: { enter: "drop" } },
		c: { fillLength: true },
	};
	const plan = pendingMotionPlan(pending, { b: { spec: "custom" } });
	assert.deepEqual(plan.map((e) => e.clipId), ["a", "c"]);
	assert.deepEqual(pendingMotionPlan(pending, null).map((e) => e.clipId), ["a", "b", "c"]);
	assert.deepEqual(pendingMotionPlan(undefined, null), []);
});
