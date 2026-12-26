/**
 * Auto Cut Silence and Split on Beats, run against the real project store.
 *
 * Both passes cut through `store.splitClip`, which takes a time on the timeline:
 * clip/split subtracts the clip's start itself, and the validator refuses a time
 * outside the clip's timeline span. The bridges passed a time inside the clip,
 * which only worked for a clip at 0 s; on any later clip a cut was refused (so
 * nothing was removed) or landed at the wrong second. test/auto-edit-tools.test.ts
 * reads the source; this runs the cuts.
 *
 * Detected beats had the same mistake one step earlier: they were seconds of the
 * analysed file, drawn and cut as if they were seconds of the timeline.
 *
 *   pnpm exec tsx --test test/auto-edit-cuts.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { TimelineBeatMarker } from "@actioneditor/core";

const quiet = console.log;

async function load() {
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { getSilenceCutBridge } = await import("../packages/actioneditor-editor/bridges/silence-cut-bridge");
	const { getBeatSyncBridge, placeBeatsOnClip } = await import(
		"../packages/actioneditor-editor/bridges/beat-sync-bridge"
	);
	return { useProjectStore, getSilenceCutBridge, getBeatSyncBridge, placeBeatsOnClip };
}

type Spec = { id: string; start: number; duration: number; inPoint?: number };

/** One video track holding `clips`, cut from a 60 s source. */
async function project(clips: Spec[]) {
	const { useProjectStore } = await load();
	const p = useProjectStore.getState().project;
	const clip = (s: Spec) => ({
		id: s.id,
		trackId: "v1",
		mediaId: "m1",
		type: "video",
		startTime: s.start,
		duration: s.duration,
		inPoint: s.inPoint ?? 0,
		outPoint: (s.inPoint ?? 0) + s.duration,
		transform: {
			position: { x: 0, y: 0 },
			scale: { x: 1, y: 1 },
			rotation: 0,
			opacity: 1,
			anchor: { x: 0.5, y: 0.5 },
		},
		effects: [],
		audioEffects: [],
		keyframes: [],
		volume: 1,
	});
	useProjectStore.setState({
		project: {
			...p,
			timeline: {
				...p.timeline,
				tracks: [
					{
						id: "v1",
						type: "video",
						name: "V1",
						clips: clips.map(clip),
						locked: false,
						hidden: false,
						muted: false,
						solo: false,
						transitions: [],
					},
				],
				duration: Math.max(...clips.map((c) => c.start + c.duration)),
			},
			mediaLibrary: {
				items: [
					{ id: "m1", name: "m.mp4", type: "video", metadata: { duration: 60, width: 1920, height: 1080 } },
				],
				folders: [],
			},
		} as never,
	});
}

/** [start, duration, inPoint] of every clip on the track, in order. */
async function rows(): Promise<Array<[number, number, number]>> {
	const { useProjectStore } = await load();
	return useProjectStore
		.getState()
		.project.timeline.tracks[0].clips.map((c) => [c.startTime, c.duration, c.inPoint] as [number, number, number])
		.sort((a, b) => a[0] - b[0]);
}

test("silence is cut out of a clip that starts at 10 s", async () => {
	console.log = () => {};
	try {
		const { getSilenceCutBridge } = await load();
		await project([
			{ id: "a", start: 0, duration: 10 },
			{ id: "b", start: 10, duration: 20 },
		]);
		// Regions are seconds into the clip, as analyzeClip reports them.
		const res = await getSilenceCutBridge().cutSilence("b", [
			{ start: 3, end: 5, duration: 2 },
			{ start: 12, end: 14, duration: 2 },
		]);
		assert.deepEqual(res, { success: true });
		// Before the fix the first split, at "3", was refused: nothing was removed.
		assert.deepEqual(await rows(), [
			[0, 10, 0],
			[10, 3, 0],
			[13, 7, 5],
			[20, 6, 14],
		]);
	} finally {
		console.log = quiet;
	}
});

test("a trimmed clip keeps its source in step when silence is cut", async () => {
	console.log = () => {};
	try {
		const { getSilenceCutBridge } = await load();
		await project([{ id: "b", start: 10, duration: 20, inPoint: 4 }]);
		const res = await getSilenceCutBridge().cutSilence("b", [{ start: 3, end: 5, duration: 2 }]);
		assert.deepEqual(res, { success: true });
		// Source 4..7 kept, 7..9 removed, 9..24 closes up behind it.
		assert.deepEqual(await rows(), [
			[10, 3, 4],
			[13, 15, 9],
		]);
	} finally {
		console.log = quiet;
	}
});

test("split on beats cuts a clip at 10 s at the beats' timeline seconds", async () => {
	console.log = () => {};
	try {
		const { getBeatSyncBridge } = await load();
		await project([{ id: "b", start: 10, duration: 20 }]);
		const beat = (time: number, index: number): TimelineBeatMarker => ({ time, strength: 1, index, isDownbeat: true });
		const bridge = getBeatSyncBridge();
		bridge.setBeatMarkers([beat(10, 0), beat(14, 1), beat(18, 2), beat(22, 3)], {
			bpm: 60,
			confidence: 1,
			analyzedAt: Date.now(),
		});
		const out = await bridge.splitTrackOnBeats("v1", 1);
		assert.equal(out.splitCount, 3);
		assert.deepEqual(await rows(), [
			[10, 4, 0],
			[14, 4, 4],
			[18, 4, 8],
			[22, 8, 12],
		]);
	} finally {
		console.log = quiet;
	}
});

test("detected beats are placed where the analysed clip plays them", async () => {
	const { placeBeatsOnClip } = await load();
	const beats = [0, 1, 2, 3, 4, 5, 6].map((time, index) => ({ time, strength: 1, index, isDownbeat: index % 4 === 0 }));
	// A song trimmed to start 2 s in, placed at 10 s for 2 s.
	assert.deepEqual(
		placeBeatsOnClip(beats, { startTime: 10, duration: 2, inPoint: 2 }).map((b) => b.time),
		[10, 11, 12],
	);
	// At double speed the same source seconds come twice as fast.
	assert.deepEqual(
		placeBeatsOnClip(beats, { startTime: 10, duration: 2, inPoint: 2, speed: 2 }).map((b) => b.time),
		[10, 10.5, 11, 11.5, 12],
	);
	assert.equal(placeBeatsOnClip(beats, null), beats, "no clip: the markers are left as they are");

	// And the analysis itself goes through it, for the panel and editor_auto_edit.
	console.log = () => {};
	try {
		const { getBeatSyncBridge } = await load();
		await project([{ id: "music", start: 10, duration: 3, inPoint: 1 }]);
		const bridge = getBeatSyncBridge();
		const inside = bridge as unknown as { engine: unknown };
		const real = inside.engine;
		inside.engine = {
			analyzeFromBlob: async () => ({
				bpm: 60,
				confidence: 0.9,
				beats: beats.map((b) => ({ time: b.time, strength: 1, index: b.index })),
				downbeats: [0, 4],
			}),
		};
		await bridge.analyzeAudioFromBlob(new Blob([]), "music");
		inside.engine = real;
		assert.deepEqual(
			bridge.getState().beatMarkers.map((m) => m.time),
			[10, 11, 12, 13],
			"the beats at source 1..4 s land at 10..13 s, not at 0..6 s",
		);
	} finally {
		console.log = quiet;
	}
});

test("the marker list hands an AI app the beats the beat pass found, in timeline seconds", async () => {
	console.log = () => {};
	try {
		await project([{ id: "song", start: 10, duration: 4 }]);
		(await load()).getBeatSyncBridge().clearBeatMarkers();
		const { editorAddMarker, editorAutoEdit } = await import("../packages/actioneditor-editor/services/mcp-editor-ops");
		const list = async () => (await editorAddMarker({ op: "list" })) as { markers: unknown[]; beats?: unknown };
		assert.equal((await list()).beats, undefined, "none before a beat pass");
		await editorAutoEdit({ op: "analyzeBeats", clipId: "song", bpm: 90 });
		await editorAddMarker({ time: 11, label: "Chorus" });
		const after = await list();
		assert.equal(after.markers.length, 1, "a person's own markers stay apart");
		assert.deepEqual(after.beats, {
			bpm: 90,
			confidence: 1,
			times: [10, 10.667, 11.333, 12, 12.667, 13.333],
			downbeats: [10, 12.667],
		});
	} finally {
		console.log = quiet;
	}
});
