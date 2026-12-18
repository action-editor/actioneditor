import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Masks have no ShotStack primitive, so they persist inside the
 * `__OPENREEL_EXT__` merge blob. This covers the template plane specifically:
 * build extensions from a mask engine, serialize through a JSON round-trip
 * (a superset of what Postgres JSONB does), and confirm the masks come back
 * intact — plus the carry-forward rules, which are the easy thing to get wrong.
 */

import {
	buildExtensionsFromEngines,
	readExtensionsFromProject,
	writeExtensionsToProject,
	type MaskEngineLike,
	type ProjectLike,
} from "../lib/editor/ext-sync";
import type { MaskExt } from "../lib/editor/extensions";
import {
	openReelToShotstack,
	type ShotstackEdit,
	shotstackToOpenReel,
} from "../lib/template/converter";

function makeMask(id: string, clipId: string): MaskExt {
	return {
		id,
		clipId,
		type: "drawn",
		path: {
			points: [
				{ x: 0.1, y: 0.1 },
				{ x: 0.9, y: 0.15 },
				{ x: 0.85, y: 0.9 },
				{ x: 0.2, y: 0.8 },
			],
			closed: true,
		},
		feathering: 7,
		inverted: true,
		expansion: -3,
		opacity: 0.65,
		keyframes: [],
		revision: 4,
	};
}

function engineWith(masks: MaskExt[]): MaskEngineLike {
	return { getAllMasks: () => masks };
}

/** Save into a project's merge, then reload as the editor would. */
function roundTrip(project: ProjectLike): ReturnType<typeof readExtensionsFromProject> {
	const cloned = JSON.parse(JSON.stringify(project)) as ProjectLike;
	return readExtensionsFromProject(cloned);
}

// ── Masks survive the full save → JSONB → load round-trip ──
{
	const mask = makeMask("mask-1", "clip-1");
	const project: ProjectLike = { timeline: { tracks: [] } };

	const ext = buildExtensionsFromEngines({
		maskEngine: engineWith([mask]),
		project,
		existing: null,
	});
	assert.equal(ext.masks?.length, 1, "mask is collected from the engine");

	writeExtensionsToProject(project, ext);
	const reloaded = roundTrip(project);

	assert.ok(reloaded, "extensions blob is present after round-trip");
	assert.equal(reloaded?.masks?.length, 1, "mask survives the round-trip");
	assert.deepEqual(
		reloaded?.masks?.[0],
		mask,
		"every mask field survives verbatim, including path points",
	);
}

// ── A mask on a plain clip still names a clip after the template is reopened ──
//
// The mask is kept by clip id. A clip with no keyframes or effects was saved
// without its id, came back under a new one, and the mask (a circular frame on
// a video, say) was attached to nothing after the first reload.
{
	const quiet = console.log;
	console.log = () => {};
	try {
		const loaded = shotstackToOpenReel({
			timeline: {
				tracks: [
					{ clips: [{ asset: { type: "video", src: "https://example.com/a.mp4" }, start: 0, length: 5 }] },
				],
			},
			output: { format: "mp4", size: { width: 1080, height: 1920 } },
		} as unknown as ShotstackEdit);
		const clipId = loaded.timeline.tracks[0].clips[0].id;
		const mask = makeMask("mask-plain", clipId);
		writeExtensionsToProject(
			loaded as unknown as ProjectLike,
			buildExtensionsFromEngines({
				maskEngine: engineWith([mask]),
				project: loaded as unknown as ProjectLike,
				existing: null,
			}),
		);
		const saved = JSON.parse(JSON.stringify(openReelToShotstack(loaded))) as ShotstackEdit;
		const reopened = shotstackToOpenReel(saved);
		const masks = readExtensionsFromProject(reopened as unknown as ProjectLike)?.masks ?? [];
		assert.equal(masks.length, 1, "the mask is in the reopened template");
		const clipIds = reopened.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id));
		assert.ok(
			clipIds.includes(masks[0].clipId),
			"and its clipId is a clip in the reopened project",
		);
		assert.equal(masks[0].clipId, clipId);
	} finally {
		console.log = quiet;
	}
}

// ── A save with no mask source must not drop previously saved masks ──
{
	const mask = makeMask("mask-1", "clip-1");
	const ext = buildExtensionsFromEngines({
		project: { timeline: { tracks: [] } },
		existing: { v: 1, masks: [mask] },
	});
	assert.equal(
		ext.masks?.length,
		1,
		"masks carry forward when the save has no engine and no project masks",
	);
}

// ── An engine reporting zero masks must be able to clear them ──
{
	const mask = makeMask("mask-1", "clip-1");
	const ext = buildExtensionsFromEngines({
		maskEngine: engineWith([]),
		project: { timeline: { tracks: [] } },
		existing: { v: 1, masks: [mask] },
	});
	assert.equal(
		ext.masks,
		undefined,
		"deleting the last mask is persisted rather than resurrected from `existing`",
	);
}

// ── Pipeline saves pass a project with masks already packed ──
{
	const mask = makeMask("mask-2", "clip-9");
	const ext = buildExtensionsFromEngines({
		project: { timeline: { tracks: [] }, masks: [mask] },
		existing: null,
	});
	assert.equal(ext.masks?.length, 1, "masks are read off the project when no engine is given");
	assert.equal(ext.masks?.[0].id, "mask-2", "the right mask is picked up");
}

// ── The engine wins over a stale project copy ──
{
	const fromEngine = makeMask("engine-mask", "clip-1");
	const stale = makeMask("stale-mask", "clip-1");
	const ext = buildExtensionsFromEngines({
		maskEngine: engineWith([fromEngine]),
		project: { timeline: { tracks: [] }, masks: [stale] },
		existing: null,
	});
	assert.equal(ext.masks?.length, 1, "only one source is used");
	assert.equal(ext.masks?.[0].id, "engine-mask", "the live engine is authoritative");
}

// ── Masks alone are enough to write the blob ──
{
	// `writeExtensionsToProject` no-ops on empty extensions; a project whose
	// only OpenReel data is a mask must still persist.
	const project: ProjectLike = { timeline: { tracks: [] } };
	writeExtensionsToProject(project, { v: 1, masks: [makeMask("m", "c")] });
	assert.ok(
		readExtensionsFromProject(project)?.masks?.length,
		"a masks-only extensions blob is not treated as empty",
	);
}

// ── Masks don't disturb other extension blocks ──
{
	const project: ProjectLike = { timeline: { tracks: [] } };
	const ext = buildExtensionsFromEngines({
		maskEngine: engineWith([makeMask("m", "c")]),
		project,
		existing: {
			v: 1,
			avatars: { "clip-a": { foo: "bar" } as never },
			deckSpec: { slides: [{ clipIndex: 0 }] } as never,
		},
	});
	writeExtensionsToProject(project, ext);
	const reloaded = roundTrip(project);
	assert.ok(reloaded?.masks?.length, "masks persisted");
	assert.ok(reloaded?.avatars?.["clip-a"], "avatars still carried forward");
	assert.ok(reloaded?.deckSpec, "deckSpec still carried forward");
}

// ── Saving a mask is only half of it: the render path has to read it back ──
{
	// A mask survived every assertion above and still disappeared from the still
	// and the MP4, because the code that turns a saved template back into a
	// project unpacked every engine block from the blob EXCEPT masks. The live
	// preview hid it: that reads the MaskEngine singleton the edit went into, so
	// only a reload — which is what template_render_image / template_render_video
	// do — could show the gap.
	const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
	const hydrator = read("lib/editor/reconstruct-template-graphics.ts");

	// Every engine-owned block, asserted as a set rather than one line, so the
	// next block added to the blob cannot be forgotten here the way masks were.
	for (const block of [
		"masks",
		"particles",
		"speed",
		"backgroundRemoval",
		"adjustmentLayers",
		"nestedSequences",
		"motionTracking",
		"photoProjects",
	]) {
		assert.match(
			hydrator,
			new RegExp(`orProject\\.${block} = ext\\?\\.${block}`),
			`the template hydrator has to hand ${block} back to the project, or it exists only in the blob`,
		);
	}
	assert.match(
		hydrator,
		/orProject\.colorGrading = deserializeColorGradingMap\(ext\?\.colorGrading\)/,
		"colorGrading needs its LUT decoded rather than assigned raw",
	);

	// Assigning it matters because loadProject is what pushes it into the engine.
	const engineBridge = read("packages/actioneditor-editor/stores/engine-project-state.ts");
	assert.match(
		engineBridge,
		/loadMasks\(project\.masks \?\? \[\]\)/,
		"loadProject pushes project.masks into the MaskEngine the renderer reads",
	);

	// And the render tools reach the hydrator at all.
	const loader = read("lib/ai-director/load-template-into-store.ts");
	assert.match(
		loader,
		/reconstructTemplateGraphics\(/,
		"loading a template for render goes through the hydrator",
	);
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(
		handlers,
		/loadTemplateIntoStore\(/,
		"template_render_image / template_render_video load through that same path",
	);
}

console.log("mask-template-roundtrip.test.ts: all assertions passed");
