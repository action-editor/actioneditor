/**
 * A small timeline for browser tests that need clips on the page: two video
 * tracks and one audio track with named media, then one clip of each kind
 * that lives in an engine instead of on its track (a title, a shape, a 3D
 * scene).
 *
 *   Video 1:  intro 0–4    middle 5–9    ending 10–12
 *   Video 2:     broll 1–3     cutaway 6–8
 *   Music:    music 0–12
 *   Titles:         title 2–5 ("Spring sale")
 *   Graphics:         a rectangle 3–6
 *   3D:           scene 1–7 ("Showroom")
 */
import { type Clip, sceneEngine, type Track } from "@actioneditor/core";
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

function clip(id: string, trackId: string, startTime: number, duration: number): Clip {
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
	} as Clip;
}

function track(id: string, name: string, type: Track["type"], clips: Clip[]): Track {
	return { id, type, name, clips, transitions: [], locked: false, hidden: false, muted: false, solo: false } as Track;
}

export function seedTimeline(): void {
	useProjectStore.getState().createNewProject("timeline fixture");
	const base = useProjectStore.getState().project;
	const tracks = [
		track("v1", "Video 1", "video", [clip("intro", "v1", 0, 4), clip("middle", "v1", 5, 4), clip("ending", "v1", 10, 2)]),
		track("v2", "Video 2", "video", [clip("broll", "v2", 1, 2), clip("cutaway", "v2", 6, 2)]),
		track("a1", "Music", "audio", [clip("music", "a1", 0, 12)]),
		track("t1", "Titles", "text", []),
		track("g1", "Graphics", "graphics", []),
		track("s1", "3D", "scene3d", []),
	];
	const items = tracks.flatMap((t) =>
		t.clips.map((c) => ({
			id: c.mediaId,
			name: `${c.id}.${t.type === "audio" ? "mp3" : "mp4"}`,
			type: t.type === "audio" ? "audio" : "video",
			metadata: { duration: c.duration },
		})),
	);
	useProjectStore.setState({
		project: {
			...base,
			mediaLibrary: { ...base.mediaLibrary, items: items as never },
			timeline: { ...base.timeline, tracks, duration: 12 },
		},
	});
	// After the project is in place, so nothing that loads a project clears them.
	const engines = useEngineStore.getState();
	engines.getTitleEngine()?.createTextClip({ id: "title", trackId: "t1", startTime: 2, duration: 3, text: "Spring sale" });
	engines.getGraphicsEngine()?.createRectangle("g1", 3, 3, 200, 100);
	sceneEngine.createSceneClip({ id: "scene", trackId: "s1", startTime: 1, duration: 6, name: "Showroom" });
	// The timeline re-reads the engines when the project changes.
	useProjectStore.setState((state) => ({ project: { ...state.project, modifiedAt: Date.now() } }));
}

/**
 * Markers and keyframes on top of {@link seedTimeline}, with Video 1 opened so
 * its keyframe rows are drawn:
 *
 *   Markers:    Intro 0:02    Hook 0:06    Outro 0:11
 *   middle:     opacity at 0:05 and 0:07, scale at 0:06
 */
export function seedMarkersAndKeyframes(): void {
	const keyframes = [
		{ id: "kf-o1", time: 0, property: "opacity", value: 0, easing: "linear" },
		{ id: "kf-o2", time: 2, property: "opacity", value: 1, easing: "linear" },
		{ id: "kf-s1", time: 1, property: "scale.x", value: 1, easing: "linear" },
	];
	useProjectStore.setState((state) => ({
		project: {
			...state.project,
			modifiedAt: Date.now(),
			timeline: {
				...state.project.timeline,
				markers: [
					{ id: "m-intro", time: 2, label: "Intro", color: "#3b82f6" },
					{ id: "m-hook", time: 6, label: "Hook", color: "#3b82f6" },
					{ id: "m-outro", time: 11, label: "Outro", color: "#3b82f6" },
				],
				tracks: state.project.timeline.tracks.map((t) => ({
					...t,
					clips: t.clips.map((c) => (c.id === "middle" ? { ...c, keyframes: keyframes as never } : c)),
				})),
			},
		},
	}));
	if (!useTimelineStore.getState().expandedTracks.has("v1")) useTimelineStore.getState().toggleTrackExpanded("v1");
}

/** A captions track under the others, with two captions; the second has word timings. */
export function seedCaptions(): void {
	useProjectStore.setState((state) => ({
		project: {
			...state.project,
			modifiedAt: Date.now(),
			timeline: {
				...state.project.timeline,
				tracks: [...state.project.timeline.tracks, track("c1", "Captions", "captions", [])],
				subtitles: [
					{ id: "cap-hello", text: "Hello there", startTime: 1, endTime: 3 },
					{
						id: "cap-sale",
						text: "The sale starts now",
						startTime: 4,
						endTime: 6,
						words: [
							{ text: "The", startTime: 4, endTime: 4.5 },
							{ text: "sale", startTime: 4.5, endTime: 6 },
						],
					},
				] as never,
			},
		},
	}));
}
