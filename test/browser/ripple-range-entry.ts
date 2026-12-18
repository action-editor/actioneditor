/**
 * Browser bundle entry for "Ripple Delete All Tracks": the clip menu item, the
 * alt+shift+delete shortcut and editor_edit_clip op rippleDeleteRange all run
 * the store's `rippleDeleteRange` through services/ripple-range.ts.
 *
 * The planner is proven in Node (test/ripple-range.test.ts). What needs the real
 * store is the rest: the track edit applied through the action executor, the
 * title, caption, marker and speed edits on the clip stack, the background
 * re-stretched, and one Ctrl+Z putting every bit of it back.
 */
import { type Clip, getSpeedEngine, type Track } from "@actioneditor/core";
import {
	rippleDeleteClipsAllTracks,
	rippleDeleteRangeAndFollow,
} from "../../packages/actioneditor-editor/services/ripple-range";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { useTimelineStore } from "../../packages/actioneditor-editor/stores/timeline-store";

const transform = {
	position: { x: 0, y: 0 },
	scale: { x: 1, y: 1 },
	rotation: 0,
	anchor: { x: 0.5, y: 0.5 },
	opacity: 1,
};

function clip(
	id: string,
	trackId: string,
	startTime: number,
	duration: number,
	extra: Partial<Clip> = {},
): Clip {
	return {
		id,
		mediaId: `media-${id}`,
		trackId,
		startTime,
		duration,
		inPoint: 0,
		outPoint: duration,
		effects: [],
		audioEffects: [],
		transform,
		volume: 1,
		keyframes: [],
		...extra,
	} as Clip;
}

function track(id: string, type: Track["type"], clips: Clip[], extra: Partial<Track> = {}): Track {
	return {
		id,
		type,
		name: id,
		clips,
		transitions: [],
		locked: false,
		hidden: false,
		muted: false,
		solo: false,
		...extra,
	} as Track;
}

/**
 * A finished 30 s timeline: a reversed shot with a pan across the range, music
 * with a volume fall and fades, slides, two titles, a backdrop, captions and
 * markers. Returns the ids of the two titles.
 */
async function setup(options: { lockMusic?: boolean } = {}): Promise<{
	gone: string;
	later: string;
}> {
	useProjectStore.getState().createNewProject("ripple test");
	const base = useProjectStore.getState().project;
	useProjectStore.setState({
		project: {
			...base,
			timeline: {
				...base.timeline,
				tracks: [
					track(
						"v",
						"video",
						[
							clip("a", "v", 0, 10),
							clip("b", "v", 10, 20, {
								inPoint: 5,
								outPoint: 25,
								keyframes: [
									{ id: "x0", time: 0, property: "position.x", value: 0, easing: "linear" },
									{ id: "x1", time: 20, property: "position.x", value: 200, easing: "linear" },
								],
							}),
						],
						{
							transitions: [
								{
									id: "t-ab",
									clipAId: "a",
									clipBId: "b",
									type: "crossfade",
									duration: 1,
									params: {},
								} as unknown as Track["transitions"][number],
							],
						},
					),
					track(
						"music",
						"audio",
						[
							clip("m", "music", 0, 30, {
								automation: {
									volume: [
										{ time: 0, value: 1 },
										{ time: 30, value: 0 },
									],
								},
								fade: { fadeIn: 1, fadeOut: 2 },
							}),
						],
						{ locked: options.lockMusic === true },
					),
					track("img", "image", [clip("still", "img", 12, 6), clip("card", "img", 22, 2)]),
					track("txt", "text", []),
					track("bg", "background", [clip("backdrop", "bg", 0, 30)]),
				],
				subtitles: [
					{ id: "s1", text: "before", startTime: 2, endTime: 4 },
					{ id: "s2", text: "inside", startTime: 12.5, endTime: 13.5 },
					{ id: "s3", text: "after", startTime: 20, endTime: 22 },
				],
				markers: [
					{ id: "mk1", time: 5, label: "intro", color: "#f00" },
					{ id: "mk2", time: 25, label: "outro", color: "#0f0" },
				],
				duration: 30,
			},
		},
	});
	const store = useProjectStore.getState();
	const gone = store.createTextClip("txt", 13, "gone", 1);
	const later = store.createTextClip("txt", 20, "later", 4);
	if (!gone || !later) throw new Error("could not create the titles");
	// Reversed in the speed engine only, as the speed panel leaves it: the
	// engine plays it from the end of its source span.
	getSpeedEngine().replaceSpeedData("b", {
		clipId: "b",
		baseSpeed: 1,
		reverse: true,
		keyframes: [],
		pitchCorrection: true,
		freezeFrames: [],
		originalDuration: 20,
	});
	useTimelineStore.getState().setPlayheadPosition(20);
	// Undo picks between its two stacks by timestamp; keep the setup's own
	// entries (the titles) in an earlier millisecond than the edit.
	await new Promise((resolve) => setTimeout(resolve, 20));
	return { gone: gone.id, later: later.id };
}

/** Everything a ripple changes, as plain data. */
function snapshot() {
	const { project } = useProjectStore.getState();
	const speed = getSpeedEngine();
	const titles = useEngineStore.getState().getTitleEngine()?.getAllTextClips() ?? [];
	return {
		tracks: structuredClone(project.timeline.tracks),
		subtitles: structuredClone(project.timeline.subtitles),
		markers: structuredClone(project.timeline.markers),
		duration: project.timeline.duration,
		titles: titles
			.map((t) => ({
				id: t.id,
				trackId: t.trackId,
				startTime: t.startTime,
				duration: t.duration,
				text: t.text,
				keyframes: structuredClone(t.keyframes ?? []),
			}))
			.sort((x, y) => x.id.localeCompare(y.id)),
		speed: Object.fromEntries(
			speed
				.getClipIds()
				.sort()
				.map((id) => [id, structuredClone(speed.getClipSpeedData(id))]),
		),
	};
}

function playhead(): number {
	return useTimelineStore.getState().playheadPosition;
}

function historyDepth(): { actions: number; clips: number } {
	const s = useProjectStore.getState();
	return { actions: s.actionHistory.getUndoStackSize(), clips: s.clipUndoStack.length };
}

declare global {
	interface Window {
		__rippleTest: {
			setup: typeof setup;
			snapshot: typeof snapshot;
			playhead: typeof playhead;
			historyDepth: typeof historyDepth;
			ripple: typeof rippleDeleteRangeAndFollow;
			rippleClips: typeof rippleDeleteClipsAllTracks;
			undo: () => Promise<unknown>;
			redo: () => Promise<unknown>;
		};
	}
}

window.__rippleTest = {
	setup,
	snapshot,
	playhead,
	historyDepth,
	ripple: rippleDeleteRangeAndFollow,
	rippleClips: rippleDeleteClipsAllTracks,
	undo: () => useProjectStore.getState().undo(),
	redo: () => useProjectStore.getState().redo(),
};
