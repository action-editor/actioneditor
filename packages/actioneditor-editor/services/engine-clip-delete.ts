/**
 * Delete a title, SVG, shape, sticker or Lottie clip by id.
 *
 * Those clips are held by their engines, not on `timeline.tracks`, so
 * `removeClip` (the clip/remove action) cannot find them: it fails with
 * INVALID_PARAMS and the clip stays. The Delete key went through it and did
 * nothing to a selected title, SVG or shape. The store's delete for each kind
 * removes the clip, takes its saved-template record with it (so the delete
 * survives a save and reopen) and records the undo step.
 */

import { useEngineStore } from "../stores/engine-store";
import { useProjectStore } from "../stores/project-store";

function isLottieClip(clipId: string): boolean {
	try {
		return !!useEngineStore.getState().getGraphicsEngine()?.getLottieClip(clipId);
	} catch {
		// Engines not up: no Lottie clip by that id.
		return false;
	}
}

/** A clip drawn by a clip kind. */
function isPluginClip(clipId: string): boolean {
	try {
		return !!useEngineStore.getState().getGraphicsEngine()?.getPluginClip(clipId);
	} catch {
		return false;
	}
}

/**
 * Delete `clipId` through its kind's store delete when an engine holds it, and
 * say so. False when no engine does (a clip on a track, or no clip at all); the
 * caller then removes it as a track clip.
 */
export function deleteEngineClip(clipId: string): boolean {
	const s = useProjectStore.getState();
	if (s.getTextClip(clipId)) s.deleteTextClip(clipId);
	else if (s.getSVGClip(clipId)) s.deleteSVGClip(clipId);
	else if (s.getShapeClip(clipId)) s.deleteShapeClip(clipId);
	else if (s.getStickerClip(clipId)) s.deleteStickerClip(clipId);
	else if (isLottieClip(clipId)) s.deleteLottieClip(clipId);
	else if (isPluginClip(clipId)) s.deletePluginClip(clipId);
	else return false;
	return true;
}
