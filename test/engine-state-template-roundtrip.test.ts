import assert from "node:assert/strict";

/**
 * Four more engines whose state was runtime-only: variable speed, background
 * removal, adjustment layers and compound (nested) clips. Each kept its data in
 * a module-level singleton with no field on the project, so a save wrote
 * nothing and a reload found the engine empty — while preview and export kept
 * reading it. Speed was the worst of them: a ramped clip played correctly until
 * reload, then silently reverted to 1x in both preview and the exported MP4.
 *
 * Mirrors test/mask-template-roundtrip.test.ts for each new bucket, including
 * the carry-forward rules, which are the easy thing to get wrong.
 */

import {
	buildExtensionsFromEngines,
	readExtensionsFromProject,
	writeExtensionsToProject,
	type ProjectLike,
} from "../lib/editor/ext-sync";
import type { MotionSpec } from "../lib/template/components/motion";
import type {
	AdjustmentLayerExt,
	BackgroundRemovalExt,
	ClipSpeedExt,
	MotionTrackingExt,
	NestedSequencesExt,
} from "../lib/editor/extensions";

function roundTrip(project: ProjectLike) {
	// Force the blob through JSON, which is what the DB round-trip does.
	const clone = JSON.parse(JSON.stringify(project)) as ProjectLike;
	return readExtensionsFromProject(clone);
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

function makeSpeed(clipId: string): ClipSpeedExt {
	return {
		clipId,
		baseSpeed: 2,
		reverse: false,
		keyframes: [
			{ id: "k1", time: 0, speed: 1, easing: "linear" },
			{ id: "k2", time: 1.5, speed: 0.25, easing: "easeInOut" },
		],
		pitchCorrection: true,
		freezeFrames: [
			{ id: "f1", clipId, sourceTime: 2.5, startTime: 3, duration: 0.75 },
		],
		originalDuration: 8,
	};
}

function makeMotionTracking(): MotionTrackingExt {
	return {
		tracks: [
			{
				trackId: "track-a",
				clipId: "clip-1",
				frameRate: 30,
				region: { x: 100, y: 80, width: 120, height: 90 },
				algorithm: "optical-flow",
				keyframes: [
					{ frame: 0, x: 160, y: 125, scale: 1, rotation: 0 },
					{ frame: 1, x: 162.5, y: 126.25, scale: 1.01, rotation: 0.0031 },
				],
				confidence: [1, 0.92],
				lostFrames: [],
			},
		],
		attachments: [
			{
				elementId: "text-clip-1",
				trackId: "track-a",
				offset: { x: 20, y: -40 },
				applyScale: true,
				applyRotation: false,
			},
		],
	};
}

function makeBackgroundRemoval(): BackgroundRemovalExt {
	return {
		enabled: true,
		mode: "blur",
		blurAmount: 12,
		backgroundColor: "#00ff00",
		edgeBlur: 2,
		threshold: 0.55,
	};
}

function makeAdjustmentLayer(id: string): AdjustmentLayerExt {
	return {
		id,
		trackId: "track-1",
		name: "Warm grade",
		startTime: 0,
		duration: 6,
		effects: [
			{ id: "e1", type: "colorGrading", params: { temperature: 15 }, enabled: true },
		],
		opacity: 0.85,
		blendMode: "overlay",
		enabled: true,
		affectedTracks: "all",
	};
}

function makeNested(): NestedSequencesExt {
	return {
		compounds: [
			{
				id: "compound-1",
				name: "Intro",
				content: { clips: [{ id: "c1" }], tracks: [{ id: "t1" }], duration: 4 },
				createdAt: 1,
				modifiedAt: 2,
				color: "#3b82f6",
			},
		],
		instances: [
			{
				id: "inst-1",
				compoundClipId: "compound-1",
				trackId: "track-2",
				startTime: 10,
				duration: 4,
				inPoint: 0,
				outPoint: 4,
				volume: 1,
			},
		],
	};
}

// ── Speed ────────────────────────────────────────────────────────────────────

{
	const project: ProjectLike = { timeline: { tracks: [] } };
	const entry = makeSpeed("clip-1");
	const ext = buildExtensionsFromEngines({
		speedEngine: { getAllSpeedData: () => [entry] },
		project,
		existing: null,
	});
	assert.equal(ext.speed?.length, 1, "speed data collected from the engine");

	writeExtensionsToProject(project, ext);
	const reloaded = roundTrip(project);
	assert.deepEqual(
		reloaded?.speed?.[0],
		entry,
		"ramp keyframes, freeze frames and pitch correction all survive",
	);
}

{
	const ext = buildExtensionsFromEngines({
		project: { timeline: { tracks: [] } },
		existing: { v: 1, speed: [makeSpeed("clip-1")] },
	});
	assert.equal(
		ext.speed?.length,
		1,
		"speed carries forward when the save has no engine",
	);
}

{
	const ext = buildExtensionsFromEngines({
		speedEngine: { getAllSpeedData: () => [] },
		project: { timeline: { tracks: [] } },
		existing: { v: 1, speed: [makeSpeed("clip-1")] },
	});
	assert.equal(
		ext.speed,
		undefined,
		"clearing the last speed ramp is persisted rather than resurrected",
	);
}

{
	const ext = buildExtensionsFromEngines({
		speedEngine: { getAllSpeedData: () => [makeSpeed("from-engine")] },
		project: { timeline: { tracks: [] }, speed: [makeSpeed("stale")] },
		existing: null,
	});
	assert.equal(ext.speed?.[0].clipId, "from-engine", "the live engine wins");
}

// ── Background removal ───────────────────────────────────────────────────────

{
	const project: ProjectLike = { timeline: { tracks: [] } };
	const settings = makeBackgroundRemoval();
	const ext = buildExtensionsFromEngines({
		backgroundRemovalEngine: { getAllSettings: () => ({ "clip-1": settings }) },
		project,
		existing: null,
	});
	writeExtensionsToProject(project, ext);
	assert.deepEqual(
		roundTrip(project)?.backgroundRemoval?.["clip-1"],
		settings,
		"background removal settings survive the round-trip",
	);
}

{
	const ext = buildExtensionsFromEngines({
		backgroundRemovalEngine: { getAllSettings: () => ({}) },
		project: { timeline: { tracks: [] } },
		existing: { v: 1, backgroundRemoval: { "clip-1": makeBackgroundRemoval() } },
	});
	assert.equal(
		ext.backgroundRemoval,
		undefined,
		"turning background removal off everywhere is persisted",
	);
}

{
	const ext = buildExtensionsFromEngines({
		project: { timeline: { tracks: [] } },
		existing: { v: 1, backgroundRemoval: { "clip-1": makeBackgroundRemoval() } },
	});
	assert.ok(
		ext.backgroundRemoval?.["clip-1"],
		"background removal carries forward with no engine",
	);
}

// ── Adjustment layers ────────────────────────────────────────────────────────

{
	const project: ProjectLike = { timeline: { tracks: [] } };
	const layer = makeAdjustmentLayer("adj-1");
	const ext = buildExtensionsFromEngines({
		adjustmentLayerEngine: { getAllLayers: () => [layer] },
		project,
		existing: null,
	});
	writeExtensionsToProject(project, ext);
	assert.deepEqual(
		roundTrip(project)?.adjustmentLayers?.[0],
		layer,
		"adjustment layer with its effects survives",
	);
}

{
	const ext = buildExtensionsFromEngines({
		adjustmentLayerEngine: { getAllLayers: () => [] },
		project: { timeline: { tracks: [] } },
		existing: { v: 1, adjustmentLayers: [makeAdjustmentLayer("adj-1")] },
	});
	assert.equal(
		ext.adjustmentLayers,
		undefined,
		"deleting the last adjustment layer is persisted",
	);
}

// ── Nested sequences ─────────────────────────────────────────────────────────

{
	const project: ProjectLike = { timeline: { tracks: [] } };
	const nested = makeNested();
	const ext = buildExtensionsFromEngines({
		nestedSequenceEngine: { serializeState: () => nested },
		project,
		existing: null,
	});
	writeExtensionsToProject(project, ext);
	const reloaded = roundTrip(project);
	assert.deepEqual(
		reloaded?.nestedSequences,
		nested,
		"compound definitions and their instances both survive",
	);
}

{
	// A compound with no instances is still a library entry the user expects to
	// find after reloading, so it must persist on its own.
	const project: ProjectLike = { timeline: { tracks: [] } };
	const nested: NestedSequencesExt = {
		compounds: makeNested().compounds,
		instances: [],
	};
	const ext = buildExtensionsFromEngines({
		nestedSequenceEngine: { serializeState: () => nested },
		project,
		existing: null,
	});
	writeExtensionsToProject(project, ext);
	assert.equal(
		roundTrip(project)?.nestedSequences?.compounds.length,
		1,
		"an unused compound clip is not dropped as empty",
	);
}

{
	const ext = buildExtensionsFromEngines({
		nestedSequenceEngine: {
			serializeState: () => ({ compounds: [], instances: [] }),
		},
		project: { timeline: { tracks: [] } },
		existing: { v: 1, nestedSequences: makeNested() },
	});
	assert.equal(
		ext.nestedSequences,
		undefined,
		"clearing all compounds is persisted rather than resurrected",
	);
}

// ── Motion tracks ────────────────────────────────────────────────────────────
// A track costs a full decode pass over the clip, so losing it on reload means
// paying that cost again for work already done.

{
	const project: ProjectLike = { timeline: { tracks: [] } };
	const tracking = makeMotionTracking();
	const ext = buildExtensionsFromEngines({
		motionTrackingEngine: { serializeState: () => tracking },
		project,
		existing: null,
	});
	writeExtensionsToProject(project, ext);
	const reloaded = roundTrip(project);
	assert.deepEqual(
		reloaded?.motionTracking,
		tracking,
		"the tracked path and its attachment both survive",
	);
	// The attachment is the half that makes a track do anything on screen.
	assert.equal(
		reloaded?.motionTracking?.attachments[0]?.elementId,
		"text-clip-1",
		"the pinned element must come back pinned",
	);
}

{
	// The engine serialises both keys even with nothing tracked, so key-count
	// emptiness checks would write an empty bucket on every single save.
	const ext = buildExtensionsFromEngines({
		motionTrackingEngine: {
			serializeState: () => ({ tracks: [], attachments: [] }),
		},
		project: { timeline: { tracks: [] } },
		existing: null,
	});
	assert.equal(
		ext.motionTracking,
		undefined,
		"an untracked project must not carry an empty motionTracking bucket",
	);
}

{
	const ext = buildExtensionsFromEngines({
		motionTrackingEngine: {
			serializeState: () => ({ tracks: [], attachments: [] }),
		},
		project: { timeline: { tracks: [] } },
		existing: { v: 1, motionTracking: makeMotionTracking() },
	});
	assert.equal(
		ext.motionTracking,
		undefined,
		"deleting the last track is persisted rather than resurrected",
	);
}

{
	const ext = buildExtensionsFromEngines({
		project: { timeline: { tracks: [] } },
		existing: { v: 1, motionTracking: makeMotionTracking() },
	});
	assert.ok(
		ext.motionTracking?.tracks.length,
		"with no engine at all, an existing track carries forward",
	);
}

// ── Buckets are independent ──────────────────────────────────────────────────

{
	// One save with every engine reporting at once: no bucket may clobber
	// another, and blocks not derived from an engine still carry forward.
	const project: ProjectLike = { timeline: { tracks: [] } };
	const ext = buildExtensionsFromEngines({
		maskEngine: { getAllMasks: () => [{ id: "m", clipId: "c" } as never] },
		particleEngine: { getAllEffects: () => [{ id: "p", clipId: "c" } as never] },
		speedEngine: { getAllSpeedData: () => [makeSpeed("clip-1")] },
		backgroundRemovalEngine: {
			getAllSettings: () => ({ "clip-1": makeBackgroundRemoval() }),
		},
		adjustmentLayerEngine: { getAllLayers: () => [makeAdjustmentLayer("adj-1")] },
		nestedSequenceEngine: { serializeState: () => makeNested() },
		project,
		existing: { v: 1, avatars: { "clip-a": { foo: "bar" } as never } },
	});
	writeExtensionsToProject(project, ext);

	const reloaded = roundTrip(project);
	assert.ok(reloaded?.masks?.length, "masks persisted");
	assert.ok(reloaded?.particles?.length, "particles persisted");
	assert.ok(reloaded?.speed?.length, "speed persisted");
	assert.ok(reloaded?.backgroundRemoval, "background removal persisted");
	assert.ok(reloaded?.adjustmentLayers?.length, "adjustment layers persisted");
	assert.ok(reloaded?.nestedSequences, "nested sequences persisted");
	assert.ok(reloaded?.avatars?.["clip-a"], "avatars carried forward alongside");
}

{
	// An engine that throws must not take the save down, and must be treated as
	// "no source" so the previous data carries forward.
	const ext = buildExtensionsFromEngines({
		speedEngine: {
			getAllSpeedData: () => {
				throw new Error("engine not ready");
			},
		},
		project: { timeline: { tracks: [] } },
		existing: { v: 1, speed: [makeSpeed("clip-1")] },
	});
	assert.equal(
		ext.speed?.length,
		1,
		"a throwing engine carries the previous save forward",
	);
}

// ── Forward compatibility with pre-existing templates ────────────────────────

{
	// A template saved before any of these fields existed must load cleanly and
	// simply report nothing for the new buckets.
	const legacy: ProjectLike = {
		timeline: { tracks: [] },
		_shotstack: {
			merge: [
				{
					find: "__OPENREEL_EXT__",
					replace: JSON.stringify({ v: 1, clips: { "clip-1": { strokeWidth: 2 } } }),
				},
			],
		},
	};
	const ext = readExtensionsFromProject(legacy);
	assert.ok(ext, "a pre-existing blob still parses");
	assert.equal(ext?.speed, undefined, "no speed block");
	assert.equal(ext?.nestedSequences, undefined, "no nested block");
	assert.equal(
		ext?.clips?.["clip-1"].strokeWidth,
		2,
		"the blocks that were there are unaffected",
	);
}

{
	// Older still: a template saved before the merge field existed at all. Every
	// read has to survive it, because this is what every template in the account
	// looked like before this mechanism shipped — the alternative to a null here is
	// a load that throws and an editor that opens blank.
	const shapes = { "shape-1": { shapeType: "rectangle" } };
	assert.equal(
		readExtensionsFromProject({ timeline: { tracks: [] } }),
		null,
		"no _shotstack side-band at all",
	);
	assert.equal(
		readExtensionsFromProject({ timeline: { tracks: [] }, _shotstack: {} }),
		null,
		"side-band present but no merge list",
	);
	assert.equal(
		readExtensionsFromProject({
			timeline: { tracks: [] },
			_shotstack: { merge: [], shapeClipData: shapes },
		}),
		null,
		"a merge list holding other keys but not this one",
	);
	assert.equal(
		readExtensionsFromProject({
			timeline: { tracks: [] },
			_shotstack: { merge: [{ find: "NAME", replace: "Acme" }] },
		}),
		null,
		"real merge fields, none of them ours",
	);
	assert.equal(
		readExtensionsFromProject({
			timeline: { tracks: [] },
			_shotstack: { merge: [{ find: "__OPENREEL_EXT__", replace: "" }] },
		}),
		null,
		"an empty blob, which is what a fresh project writes",
	);
	assert.equal(
		readExtensionsFromProject({
			timeline: { tracks: [] },
			_shotstack: { merge: [{ find: "__OPENREEL_EXT__", replace: "{not json" }] },
		}),
		null,
		"a truncated blob degrades to null rather than throwing mid-load",
	);
	assert.equal(readExtensionsFromProject(null), null, "no project");
	assert.equal(readExtensionsFromProject(undefined), null, "no project at all");
}

{
	// And a save from such a template must not lose the side-band it does have.
	const legacy: ProjectLike = {
		timeline: { tracks: [] },
		_shotstack: { shapeClipData: { "shape-1": { shapeType: "rectangle" } } },
	};
	writeExtensionsToProject(legacy, { v: 1, speed: [makeSpeed("clip-1")] });
	assert.deepEqual(
		legacy._shotstack?.shapeClipData,
		{ "shape-1": { shapeType: "rectangle" } },
		"writing the blob into a template that never had one leaves its other side-band data alone",
	);
	assert.equal(
		roundTrip(legacy)?.speed?.length,
		1,
		"and the new blob is readable afterwards",
	);
}

// ── Lottie, stickers and 3D ──────────────────────────────────────────────────
//
// These four were the last engine-owned layers with no ShotStack primitive AND
// no `_shotstack.*ClipData` sideband, so they rendered all session and were
// gone on reopen: the animation, the sticker, the 3D viewport and everything
// standing in it. Shapes and SVGs were never affected, which is what made it
// look like graphics persisted.

{
	const project: ProjectLike = { timeline: { tracks: [] } };
	const ext = buildExtensionsFromEngines({
		project,
		graphicsEngine: {
			getAllShapeClips: () => [],
			getAllSVGClips: () => [],
			getAllStickerClips: () => [
				{
					id: "sticker-1",
					trackId: "gfx-1",
					imageUrl: "https://cdn.example/star.png",
					transform: { position: { x: 0.5, y: 0.5 } },
				},
			] as never,
			getAllLottieClips: () => [
				{ id: "lottie-1", trackId: "gfx-1", url: "https://cdn.example/a.json" },
			],
		},
		sceneEngine: {
			getAllSceneClips: () => [{ id: "scene-1", trackId: "s3d-1" }],
			getAllObjectClips: () => [
				{ id: "obj-1", trackId: "o3d-1", sceneId: "scene-1" },
			],
		},
	});
	writeExtensionsToProject(project, ext);
	const back = roundTrip(project);

	assert.equal(back?.lottieClips?.length, 1, "a Lottie clip survives the save");
	assert.equal(back?.stickerClips?.length, 1, "so does a sticker");
	assert.equal(back?.sceneClips?.[0]?.id, "scene-1", "and the 3D viewport");
	assert.equal(
		back?.object3dClips?.[0]?.sceneId,
		"scene-1",
		"an object keeps the scene it belongs to, or it renders nowhere",
	);
}

{
	// A Lottie document can be megabytes. When the clip can be refetched there
	// is no reason to spend the extension budget on a second copy of it — but
	// a pasted-in animation has nowhere else to live and must be kept whole.
	const animationJson = { v: "5.7", layers: [{ ty: 4 }] };
	const ext = buildExtensionsFromEngines({
		project: { timeline: { tracks: [] } },
		graphicsEngine: {
			getAllShapeClips: () => [],
			getAllSVGClips: () => [],
			getAllStickerClips: () => [],
			getAllLottieClips: () =>
				[
					{ id: "fetchable", url: "https://cdn.example/a.json", animationJson },
					{ id: "inline-only", animationJson },
				] as never,
		},
	});

	const byId = Object.fromEntries(
		(ext.lottieClips ?? []).map((c) => [
			c.id,
			c as unknown as Record<string, unknown>,
		]),
	);
	assert.equal(
		byId.fetchable.animationJson,
		undefined,
		"a Lottie with a URL is stored without its inline copy",
	);
	assert.deepEqual(
		byId["inline-only"].animationJson,
		animationJson,
		"a Lottie with no other source keeps its document",
	);
}

{
	// The carry-forward rule these buckets share with the rest: no live engine
	// means "no source", which must preserve the last save rather than wipe it.
	const ext = buildExtensionsFromEngines({
		project: {
			timeline: { tracks: [] },
			sceneClips: [{ id: "scene-kept" }],
			lottieClips: [{ id: "lottie-kept" }],
		},
	});
	assert.equal(
		ext.sceneClips?.[0]?.id,
		"scene-kept",
		"a save with the 3D engine down keeps the scene the template already had",
	);
	assert.equal(
		ext.lottieClips?.[0]?.id,
		"lottie-kept",
		"same for Lottie",
	);
}

{
	// ── Motion graphics bucket ──
	// Specs and the project Look are data on the project (no engine). They
	// must survive the JSON round-trip, be pruned when their clip is gone, and
	// be carried forward when a save has no project motion at all.
	const spec: MotionSpec = {
		enter: "fly-left",
		rest: "pip-tr",
		idle: "float",
		exit: "fly-back",
		frame: "rounded",
		path: "none",
		emphasis: "none",
		speed: "normal",
		shadow: true,
		avoidFace: true,
		sound: true,
		snapToBeat: true,
	};
	const project: ProjectLike & { motion?: unknown } = {
		timeline: { tracks: [{ clips: [{ id: "clip-live" }] }] },
		motion: {
			settings: {
				look: "punchy",
				soundsEnabled: true,
				density: "medium",
				snapToBeat: true,
				avoidFace: true,
				motionVersion: 1,
			},
			clips: {
				"clip-live": { spec, soundClipIds: ["sfx-1"], frameClipId: "frame-1", kind: "floating_clip" },
				"clip-gone": { spec: "custom" },
				"text-live": { spec: "custom" },
			},
		},
	};
	const ext = buildExtensionsFromEngines({
		project,
		titleEngine: { getAllTextClips: () => [] },
		graphicsEngine: {
			getAllShapeClips: () => [],
			getAllSVGClips: () => [],
			getAllStickerClips: () => [],
		},
	});
	assert.equal(ext.motion?.settings?.look, "punchy", "the project Look is saved");
	assert.deepEqual(
		ext.motion?.clips["clip-live"],
		{ spec, soundClipIds: ["sfx-1"], frameClipId: "frame-1", kind: "floating_clip" },
		"a live clip keeps its spec and the ids the compile made",
	);
	assert.equal(
		ext.motion?.clips["clip-gone"],
		undefined,
		"a clip that is on neither the timeline nor an engine is pruned",
	);
	assert.equal(
		ext.motion?.clips["text-live"],
		undefined,
		"pruning checks the title engine too",
	);

	writeExtensionsToProject(project, ext);
	const back = roundTrip(project);
	assert.equal(back?.motion?.settings?.soundsEnabled, true, "settings round-trip through JSON");
	assert.deepEqual(back?.motion?.clips["clip-live"]?.spec, spec, "the spec round-trips through JSON");

	// No engines at all (a server-side rebuild) keeps every entry.
	const serverSide = buildExtensionsFromEngines({ project });
	assert.equal(
		serverSide.motion?.clips["clip-gone"]?.spec,
		"custom",
		"with no engines to check against nothing is pruned",
	);

	// Carry-forward: a save from a project with no motion field keeps the last blob's.
	const carried = buildExtensionsFromEngines({
		project: { timeline: { tracks: [] } },
		existing: { v: 1, motion: { settings: back?.motion?.settings, clips: { "clip-live": { spec: "custom" } } } },
	});
	assert.equal(
		carried.motion?.clips["clip-live"]?.spec,
		"custom",
		"a project that never touched motion keeps what was saved",
	);

	// A project with an empty motion bucket writes nothing.
	const empty = buildExtensionsFromEngines({ project: { timeline: { tracks: [] }, motion: { clips: {} } } });
	assert.equal(empty.motion, undefined, "an empty bucket is not written");
}

console.log("engine-state-template-roundtrip: all assertions passed");
