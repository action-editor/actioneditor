/**
 * The backdrop is the one layer whose length is not the user's to set: it is
 * defined as "however long this video turns out to be". That makes two things
 * easy to get wrong, and both are what these tests hold.
 *
 * First, it must not be part of what measures the content — if it were, every
 * resync would pin the video to whatever length the backdrop already had, and
 * trimming footage would never shorten anything.
 *
 * Second, a pipeline re-run must *replace* the backdrop rather than lay a new
 * one behind the old. Stacking is what made the previous Assets-panel flow
 * unusable: every click added another track and none of them were visible.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PIPELINE_SETTING_ALLOWLIST } from "../lib/ai-director/pipeline-settings-schema";
import {
	isBackgroundClip,
	readBackgroundClipMeta,
	withBackgroundClipMeta,
} from "../lib/editor/background-track";
import {
	combineTemplatesForRow,
	type ShotstackEdit,
} from "../lib/bulk-generate/combine";
import type { PlannerSlide } from "../lib/bulk-generate/types";
import { DEFAULT_BULK_BACKGROUND } from "../lib/bulk-generate/types";
import {
	// The converter and the bulk-generate combiner each declare their own
	// structurally-compatible view of a ShotStack edit.
	type ShotstackEdit as ConverterEdit,
	type ORProject,
	openReelToShotstack,
	shotstackToOpenReel,
} from "../lib/template/converter";
import type { Project } from "../packages/actioneditor-core/src/types/project";
import type { Clip, Track } from "../packages/actioneditor-core/src/types/timeline";
import {
	calculateContentDuration,
	MIN_BACKGROUND_DURATION_SEC,
	syncBackgroundTrackLength,
} from "../packages/actioneditor-editor/stores/project/project-helpers";
import { readSource } from "./helpers/read-source";

/* ------------------------------------------------------------------ */
/*  Fixtures                                                           */
/* ------------------------------------------------------------------ */

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

function clip(id: string, startTime: number, duration: number): Clip {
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
		transform: {
			position: { x: 0, y: 0 },
			scale: { x: 1, y: 1 },
			rotation: 0,
			anchor: { x: 0.5, y: 0.5 },
			opacity: 1,
		},
		volume: 1,
		keyframes: [],
	};
}

function track(id: string, type: Track["type"], clips: Clip[]): Track {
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
	};
}

function project(tracks: Track[], duration = 0): Project {
	return {
		id: "p1",
		name: "test",
		createdAt: 0,
		modifiedAt: 0,
		settings: {
			width: 1920,
			height: 1080,
			frameRate: 30,
			sampleRate: 48000,
			channels: 2,
		},
		mediaLibrary: { items: [] },
		timeline: { tracks, subtitles: [], duration, markers: [] },
	};
}

/** A one-slide plan whose template holds a single 4s video clip. */
function contentSlide(): {
	slides: PlannerSlide[];
	edits: Map<string, ShotstackEdit>;
} {
	const slide: PlannerSlide = {
		id: "s1",
		templateId: "t1",
		title: "Content",
		track: 0,
		repeats: false,
		minRepeats: 1,
		maxRepeats: 1,
		mergeFields: "",
		timingMode: "absolute",
		startTime: 0,
		minDuration: 0,
		maxDuration: 0,
	};
	const edits = new Map<string, ShotstackEdit>([
		[
			"t1",
			{
				timeline: {
					tracks: [
						{
							clips: [
								{
									asset: { type: "video", src: "https://example.test/a.mp4" },
									start: 0,
									length: 4,
								},
							],
						},
					],
				},
			},
		],
	]);
	return { slides: [slide], edits };
}

/* ------------------------------------------------------------------ */
/*  Marker                                                             */
/* ------------------------------------------------------------------ */

test("the marker survives a JSON round-trip and only claims marked clips", () => {
	const marked = withBackgroundClipMeta(
		{ asset: { type: "image" }, start: 0, length: 5 },
		{ presetId: "solid-black" },
	);
	const revived = JSON.parse(JSON.stringify(marked));

	assert.equal(isBackgroundClip(revived), true);
	assert.equal(readBackgroundClipMeta(revived)?.presetId, "solid-black");
	assert.equal(isBackgroundClip({ asset: { type: "image" } }), false);
	assert.equal(readBackgroundClipMeta(undefined), null);
});

/* ------------------------------------------------------------------ */
/*  Content duration                                                   */
/* ------------------------------------------------------------------ */

test("content duration ignores the backdrop measuring itself", () => {
	const p = project([
		track("v", "video", [clip("a", 0, 6)]),
		// Left over from a longer edit — must not hold the content at 30s.
		track("bg", "background", [clip("b", 0, 30)]),
	]);

	assert.equal(calculateContentDuration(p), 6);
});

test("content duration ignores the 1h decorative sentinel and honours engine clips", () => {
	const p = project([
		track("v", "video", [clip("a", 0, 6)]),
		track("g", "graphics", [clip("deco", 0, 3600)]),
	]);

	assert.equal(calculateContentDuration(p), 6);
	// A title outlasting the footage does extend the video.
	assert.equal(calculateContentDuration(p, 9), 9);
});

/* ------------------------------------------------------------------ */
/*  Auto-resize                                                        */
/* ------------------------------------------------------------------ */

test("the backdrop is stretched to the content and pinned to zero", () => {
	const before = project([
		track("v", "video", [clip("a", 0, 12)]),
		track("bg", "background", [clip("b", 3, 5)]),
	]);

	const after = syncBackgroundTrackLength(before);
	const bg = after.timeline.tracks.find((t) => t.type === "background");

	assert.equal(bg?.clips[0].startTime, 0);
	assert.equal(bg?.clips[0].duration, 12);
	assert.equal(bg?.clips[0].outPoint, 12);
	assert.ok(after.timeline.duration >= 12);
});

test("trimming the footage shortens the backdrop with it", () => {
	const long = syncBackgroundTrackLength(
		project([
			track("v", "video", [clip("a", 0, 20)]),
			track("bg", "background", [clip("b", 0, 1)]),
		]),
	);
	assert.equal(
		long.timeline.tracks.find((t) => t.type === "background")?.clips[0]
			.duration,
		20,
	);

	// The same edit an editor trim or an MCP setClipTiming produces.
	const trimmed = syncBackgroundTrackLength({
		...long,
		timeline: {
			...long.timeline,
			tracks: long.timeline.tracks.map((t) =>
				t.type === "video"
					? { ...t, clips: [{ ...t.clips[0], duration: 7, outPoint: 7 }] }
					: t,
			),
		},
	});

	assert.equal(
		trimmed.timeline.tracks.find((t) => t.type === "background")?.clips[0]
			.duration,
		7,
	);
});

test("an empty timeline still shows the colour", () => {
	const synced = syncBackgroundTrackLength(
		project([track("bg", "background", [clip("b", 0, 1)])]),
	);

	assert.equal(
		synced.timeline.tracks[0].clips[0].duration,
		MIN_BACKGROUND_DURATION_SEC,
	);
});

test("a project with no backdrop is returned untouched", () => {
	const p = project([track("v", "video", [clip("a", 0, 4)])]);
	assert.equal(syncBackgroundTrackLength(p), p);
});

test("a project already in sync is returned untouched, so callers can skip the write", () => {
	const p = syncBackgroundTrackLength(
		project([
			track("v", "video", [clip("a", 0, 8)]),
			track("bg", "background", [clip("b", 0, 8)]),
		]),
	);

	assert.equal(syncBackgroundTrackLength(p), p);
});

/* ------------------------------------------------------------------ */
/*  Generate                                                           */
/* ------------------------------------------------------------------ */

test("generate lays the backdrop behind everything for the full length", () => {
	const { slides, edits } = contentSlide();

	const combined = combineTemplatesForRow(
		slides,
		edits,
		{},
		{
			background: { src: "https://cdn.test/bg.png", presetId: "mesh-aurora" },
		},
	);

	const tracks = combined.timeline?.tracks ?? [];
	// ShotStack draws tracks[0] on top, so the backdrop is the last track.
	const bgTrack = tracks[tracks.length - 1];
	const bgClip = bgTrack.clips[0] as Record<string, unknown>;

	assert.equal(tracks.filter((t) => isBackgroundClip(t.clips[0])).length, 1);
	assert.equal(isBackgroundClip(bgClip), true);
	assert.equal(readBackgroundClipMeta(bgClip)?.presetId, "mesh-aurora");
	assert.equal(bgClip.start, 0);
	assert.equal(bgClip.length, 4);
	assert.equal(bgClip.fit, "cover");
	assert.deepEqual(bgClip.asset, {
		type: "image",
		src: "https://cdn.test/bg.png",
	});
});

test("re-generating swaps the backdrop instead of stacking another behind it", () => {
	const { slides, edits } = contentSlide();
	// A template that already carries a backdrop from an earlier run.
	const withOld = new Map(edits);
	const base = withOld.get("t1") as {
		timeline: { tracks: Array<{ clips: unknown[] }> };
	};
	base.timeline.tracks.push({
		clips: [
			withBackgroundClipMeta(
				{
					asset: { type: "image", src: "https://cdn.test/old.png" },
					start: 0,
					length: 4,
				},
				{ presetId: "solid-white" },
			),
		],
	});

	const combined = combineTemplatesForRow(
		slides,
		withOld,
		{},
		{
			background: { src: "https://cdn.test/new.png", presetId: "solid-black" },
		},
	);

	const backdrops = (combined.timeline?.tracks ?? []).filter((t) =>
		isBackgroundClip(t.clips[0]),
	);
	assert.equal(backdrops.length, 1);
	assert.equal(
		readBackgroundClipMeta(backdrops[0].clips[0])?.presetId,
		"solid-black",
	);
});

test("a pipeline with no backdrop configured generates none", () => {
	const { slides, edits } = contentSlide();

	const combined = combineTemplatesForRow(slides, edits, {}, {});

	assert.equal(DEFAULT_BULK_BACKGROUND.enabled, false);
	assert.equal(
		(combined.timeline?.tracks ?? []).some((t) => isBackgroundClip(t.clips[0])),
		false,
	);
});

/* ------------------------------------------------------------------ */
/*  Template round-trip                                                */
/* ------------------------------------------------------------------ */

test("a backdrop reopens as a background track, not a stray image track", () => {
	const { slides, edits } = contentSlide();
	const combined = combineTemplatesForRow(
		slides,
		edits,
		{},
		{
			background: {
				src: "https://cdn.test/bg.png",
				presetId: "gradient-ocean",
			},
		},
	);

	const imported = shotstackToOpenReel(combined as unknown as ConverterEdit);
	const bgTrack = imported.timeline.tracks.find((t) => t.type === "background");

	assert.ok(bgTrack, "expected a background track after import");
	assert.equal(bgTrack.name, "Background");
	const presetId =
		imported._shotstack?.backgroundClipData?.[bgTrack.clips[0].id]?.presetId;
	assert.equal(presetId, "gradient-ocean");

	// And exporting it again keeps the marker, so the next open still knows.
	const exported = openReelToShotstack(imported as ORProject);
	const exportedTracks = exported.timeline?.tracks ?? [];
	const marked = exportedTracks.filter((t) =>
		isBackgroundClip(t.clips?.[0] as Record<string, unknown>),
	);
	assert.equal(marked.length, 1);
	assert.equal(
		readBackgroundClipMeta(marked[0].clips[0] as Record<string, unknown>)
			?.presetId,
		"gradient-ocean",
	);
});

/* ------------------------------------------------------------------ */
/*  Wiring the headless suite cannot execute                           */
/* ------------------------------------------------------------------ */

test("pipeline generate no longer stamps a pipeline-wide backdrop", () => {
	// The backdrop is authored on each ratio template now (a `length: "fill"`
	// clip), so the run has nothing to inject.
	for (const file of [
		"packages/actioneditor-editor/editor/BulkGenerateSection.tsx",
		"packages/actioneditor-editor/editor/generate/use-generate-run.ts",
		"lib/bulk-generate/run-merge.ts",
	]) {
		const source = read(file);
		assert.doesNotMatch(source, /resolveBackground/);
		assert.doesNotMatch(source, /background:\s*clipBackground\s*\?\?\s*undefined/);
	}
});

test("MCP retiming resyncs the backdrop, and never measures it", () => {
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");

	// setClipTiming and bumpTimelineDuration write the store directly, so they
	// have to ask for the resync themselves.
	assert.ok(
		(ops.match(/syncBackgroundTrack\(\)/g) ?? []).length >= 3,
		"expected setClipTiming, bumpTimelineDuration and editor_edit_clip to resync",
	);
	// editor_state reports content duration to the agent; a backdrop counted
	// there would make every video look as long as its own backdrop.
	assert.match(ops, /backgroundTrackIds/);
});

test("pipeline backdrop is not a changeable generator setting", () => {
	assert.equal(PIPELINE_SETTING_ALLOWLIST["background.enabled"], undefined);
	assert.equal(PIPELINE_SETTING_ALLOWLIST["background.presetId"], undefined);
	assert.equal(PIPELINE_SETTING_ALLOWLIST["subtitles.enabled"], undefined);
	assert.equal(PIPELINE_SETTING_ALLOWLIST["agent.karaokeCaptions"]?.type, "boolean");
});
