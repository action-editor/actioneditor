/**
 * A shape sized with editor_add_shape sizeX/sizeY (a 4×1085 rule) saved as
 * 162×162 and came back that size. The side-band entry is written when the shape
 * is created, at the 15% base square, and only the editor's Save button synced
 * the live size back into it; an agent or park save never did.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { syncShapeClipsIntoSideband, syncShapeGeometry } from "../lib/editor/sideband/shape-clip";
import { openReelToShotstack, shotstackToOpenReel, type ShotstackEdit } from "../lib/template/converter";
import { shapeSidebandEntry } from "../packages/actioneditor-editor/stores/graphics-sideband";

const canvas = { width: 1080, height: 1920 };
const base = 1080 * 0.15; // 162

function liveRule(id = "rule") {
	return {
		id,
		type: "shape",
		shapeType: "rectangle",
		trackId: "gfx",
		startTime: 0,
		duration: 5,
		style: { fill: { type: "solid", color: "#d4af37", opacity: 1 }, cornerRadius: 0 },
		// What editorAddShape leaves on the engine clip after updateShapeTransform.
		transform: {
			position: { x: 0.25, y: 0.5 },
			scale: { x: 4 / base, y: 1085 / base },
			rotation: 0,
			opacity: 1,
			anchor: { x: 0.5, y: 0.5 },
		},
	};
}

test("the side-band entry made at creation is the base square", () => {
	const created = { ...liveRule(), transform: { ...liveRule().transform, scale: { x: 1, y: 1 } } };
	const entry = shapeSidebandEntry(created as never, canvas);
	assert.equal(entry.width, 162);
	assert.equal(entry.height, 162);
});

test("syncing the live clip writes its size everywhere the importer reads it", () => {
	const created = { ...liveRule(), transform: { ...liveRule().transform, scale: { x: 1, y: 1 } } };
	const entry = shapeSidebandEntry(created as never, canvas);
	const synced = syncShapeGeometry(entry, liveRule(), canvas);
	assert.equal(synced.width, 4);
	assert.equal(synced.height, 1085);
	const asset = synced.originalAsset as Record<string, any>;
	assert.equal(asset.width, 4);
	assert.equal(asset.height, 1085);
	assert.deepEqual([asset.rectangle.width, asset.rectangle.height], [4, 1085]);
	const clip = synced.originalClip as Record<string, number>;
	assert.deepEqual([clip.width, clip.height], [4, 1085]);
	assert.deepEqual(synced.position, { x: -0.25, y: 0 });
});

test("a shape with no side-band entry is left alone", () => {
	const map: Record<string, Record<string, unknown>> = {};
	assert.equal(syncShapeClipsIntoSideband(map, [liveRule()], canvas), 0);
	assert.deepEqual(map, {});
});

test("4×1085 survives save → JSON → load, in both converter directions", () => {
	const edit = {
		timeline: { tracks: [{ clips: [{ asset: { type: "video", src: "https://example.com/a.mp4" }, start: 0, length: 5 }] }] },
		output: { format: "mp4", size: canvas },
	} as unknown as ShotstackEdit;
	const project = shotstackToOpenReel(edit) as any;
	project.settings = { ...project.settings, ...canvas };
	project.timeline.tracks.unshift({ id: "gfx", type: "graphics", name: "Graphics", clips: [], transitions: [] });

	const created = { ...liveRule(), transform: { ...liveRule().transform, scale: { x: 1, y: 1 } } };
	const shapeClipData: Record<string, Record<string, unknown>> = {
		rule: shapeSidebandEntry(created as never, canvas),
	};
	// What saveProjectAsTemplate (and the host's Save) now do before converting.
	syncShapeClipsIntoSideband(shapeClipData, [liveRule()], canvas);
	project._shotstack = { ...(project._shotstack ?? {}), shapeClipData };

	const saved = JSON.parse(JSON.stringify(openReelToShotstack(project))) as ShotstackEdit;
	const stShape = saved.timeline.tracks
		.flatMap((t) => t.clips as unknown as Record<string, any>[])
		.find((c) => c.asset?.type === "shape");
	assert.ok(stShape, "the shape is in the saved row");
	assert.deepEqual([stShape.width, stShape.height], [4, 1085]);
	assert.deepEqual([stShape.asset.width, stShape.asset.height], [4, 1085]);
	assert.deepEqual([stShape.asset.rectangle.width, stShape.asset.rectangle.height], [4, 1085]);

	const reloaded = shotstackToOpenReel(saved) as any;
	const entries = Object.values(reloaded._shotstack.shapeClipData) as Record<string, any>[];
	assert.equal(entries.length, 1);
	assert.deepEqual([entries[0].width, entries[0].height], [4, 1085]);
	// The load rebuilds transform.scale as scale * (w / base): the size the agent set.
	const scale = entries[0].scale || 1;
	assert.ok(Math.abs(scale * (entries[0].width / base) - 4 / base) < 1e-9);
	assert.ok(Math.abs(scale * (entries[0].height / base) - 1085 / base) < 1e-9);
});
