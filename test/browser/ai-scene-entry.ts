/**
 * Browser bundle entry for the timeline `+` → AI Scene / AI Image flow.
 *
 * The store mutations behind the `+` menu cannot run in Node — `addClip` goes
 * through the action executor on a `structuredClone`d project, and the media
 * placeholder path touches browser-only APIs — so the only way to prove a click
 * actually puts a block on the timeline is to run the real store in a real page.
 */
import {
	createAiImage,
	createAiScene,
	addAiSceneHop,
} from "../../packages/actioneditor-editor/services/ai-scene-actions";
import { readAiRecipes } from "../../packages/actioneditor-editor/editor/ai-scene-ext";
import { stripDeadPlaceholders } from "../../packages/actioneditor-editor/services/media-hygiene";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";

export interface LaneProbe {
	readonly trackId: string;
	readonly trackType: string;
	readonly clips: ReadonlyArray<{
		readonly id: string;
		readonly mediaId: string;
		readonly startTime: number;
		readonly duration: number;
	}>;
}

/** Every track and clip currently on the timeline, as the lanes would draw them. */
function lanes(): LaneProbe[] {
	return useProjectStore.getState().project.timeline.tracks.map((track) => ({
		trackId: track.id,
		trackType: track.type,
		clips: (track.clips ?? []).map((clip) => ({
			id: clip.id,
			mediaId: clip.mediaId,
			startTime: clip.startTime,
			duration: clip.duration,
		})),
	}));
}

/** A fresh project with one empty track of each kind the `+` menu can target. */
async function freshProject(): Promise<{ video: string; image: string }> {
	const store = useProjectStore.getState();
	store.createNewProject("plus-button test");
	await useProjectStore.getState().addTrack("video");
	await useProjectStore.getState().addTrack("image");
	const tracks = useProjectStore.getState().project.timeline.tracks;
	const video = tracks.find((t) => t.type === "video");
	const image = tracks.find((t) => t.type === "image");
	if (!video || !image) throw new Error("could not create the test tracks");
	return { video: video.id, image: image.id };
}

/** The lanes as they would come back from a save/reload round trip. */
function lanesAfterSave(): LaneProbe[] {
	const saved = stripDeadPlaceholders(useProjectStore.getState().project);
	return saved.timeline.tracks.map((track) => ({
		trackId: track.id,
		trackType: track.type,
		clips: (track.clips ?? []).map((clip) => ({
			id: clip.id,
			mediaId: clip.mediaId,
			startTime: clip.startTime,
			duration: clip.duration,
		})),
	}));
}

declare global {
	interface Window {
		__aiSceneTest: {
			freshProject: typeof freshProject;
			lanes: typeof lanes;
			lanesAfterSave: typeof lanesAfterSave;
			createAiScene: typeof createAiScene;
			createAiImage: typeof createAiImage;
			addAiSceneHop: typeof addAiSceneHop;
			readAiRecipes: typeof readAiRecipes;
		};
	}
}

window.__aiSceneTest = {
	freshProject,
	lanes,
	lanesAfterSave,
	createAiScene,
	createAiImage,
	addAiSceneHop,
	readAiRecipes,
};
