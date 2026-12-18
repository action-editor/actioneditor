/**
 * clip-keyframes.ts bound to the editor's stores and engines: the getters it
 * looks a clip up with and the store actions it writes with.
 */

import { type Keyframe, sceneEngine } from "@actioneditor/core";
import { useEngineStore } from "../stores/engine-store";
import { useProjectStore } from "../stores/project-store";
import {
	findKeyframeClip,
	type KeyframeClip,
	type KeyframeClipSources,
	writeClipKeyframes,
} from "./clip-keyframes";

export function storeKeyframeSources(): KeyframeClipSources {
	const project = useProjectStore.getState();
	const engines = useEngineStore.getState();
	const titles = engines.getTitleEngine();
	const graphics = engines.getGraphicsEngine();
	return {
		getMediaClip: (id) => project.getClip(id),
		getTextClip: (id) => titles?.getTextClip(id),
		getShapeClip: (id) => graphics?.getShapeClip(id),
		getSVGClip: (id) => graphics?.getSVGClip(id),
		getStickerClip: (id) => graphics?.getStickerClip(id),
		getLottieClip: (id) => graphics?.getLottieClip(id),
		getPluginClip: (id) => graphics?.getPluginClip(id),
		getSceneClip: (id) => sceneEngine.getSceneClip(id),
		getObjectClip: (id) => sceneEngine.getObjectClip(id),
	};
}

/** The clip with this id, on the timeline or in any engine, or null. */
export function findEditorKeyframeClip(id: string): KeyframeClip | null {
	return findKeyframeClip(id, storeKeyframeSources());
}

/** Write a clip's keyframes with the store action for where it lives. */
export function writeEditorClipKeyframes(
	clip: Pick<KeyframeClip, "id" | "kind">,
	keyframes: Keyframe[],
): boolean {
	return writeClipKeyframes(clip, keyframes, useProjectStore.getState());
}
