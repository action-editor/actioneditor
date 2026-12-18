/**
 * trim-history.ts — a trim recorded as one undo step.
 *
 * Shared by the timeline's trim handles and editor_edit_clip's trims, so one
 * Ctrl+Z gives back everything a trim changed — start, length, in and out
 * points, and the fade-out that moved with the end — whichever of them made it.
 */

import type { Clip, Keyframe } from "@actioneditor/core";
import { isExitKeyframe } from "../editor/clip-fades";
import { useEngineStore } from "../stores/engine-store";

type ProjectStore = typeof import("../stores/project-store")["useProjectStore"];

/** What a trim is called in the history. */
export const TRIM_CLIP_LABEL = "Trim clip";

/**
 * Exit keyframes (a picture fade-out, a slide off) are timed from the clip's
 * start but belong to its end, and the trim handles move them with the end. A
 * trim that changed the duration from `oldDuration` does the same, inside the
 * caller's undo group: left in place, a lengthened clip faded out early and
 * stayed dark, a shortened one never faded. A sound fade is a length from the
 * end and follows it already.
 */
export function moveExitKeyframesWithEnd(
	store: ProjectStore,
	clipId: string,
	oldDuration: number | undefined,
): void {
	const clip = store.getState().getClip(clipId);
	if (!clip || oldDuration === undefined) return;
	const grew = clip.duration - oldDuration;
	const keyframes = clip.keyframes ?? [];
	if (Math.abs(grew) < 1e-6 || !keyframes.some(isExitKeyframe)) return;
	store.getState().updateClipKeyframes(
		clipId,
		keyframes.map((kf) =>
			isExitKeyframe(kf) ? { ...kf, time: Math.max(0, kf.time + grew) } : kf,
		),
	);
}

/** Put a clip back as given, recording nothing. */
function writeClipUnrecorded(store: ProjectStore, clip: Clip): void {
	store.setState((state) => ({
		project: {
			...state.project,
			timeline: {
				...state.project.timeline,
				tracks: state.project.timeline.tracks.map((track) => ({
					...track,
					clips: track.clips.map((c) => (c.id === clip.id ? clip : c)),
				})),
			},
			modifiedAt: Date.now(),
		},
	}));
}

/**
 * Record a trim handle drag on a video, image or audio clip as one undo step.
 *
 * The handles redraw the clip on every mouse move and record nothing while
 * they do: a step per move would take a Ctrl+Z per pixel. They used to record
 * nothing on the drop either, so Ctrl+Z skipped the trim and undid the edit
 * before it. On the drop this puts the clip back as the drag found it (`before`)
 * and makes the same change through the store, in a "Trim clip" group with the
 * fade-out moving with the end, as editor_edit_clip's trim does.
 *
 * The length goes through trimToPlayhead because its undo puts back all four
 * of start, length, in and out points. clip/trim's undo recomputes the length
 * from the in and out points, which is wrong for a clip at another speed or one
 * whose out point a left-edge drag has left behind.
 *
 * Returns false when the drag left the clip where it was.
 */
export async function recordHandleTrim(
	store: ProjectStore,
	before: Clip,
): Promise<boolean> {
	const s = () => store.getState();
	const after = s().getClip(before.id);
	if (!after) return false;
	const moved = after.startTime !== before.startTime;
	if (!moved && after.duration === before.duration) return false;

	writeClipUnrecorded(store, before);
	const history = s().actionHistory;
	history.beginGroup(TRIM_CLIP_LABEL);
	try {
		if (moved) await s().moveClip(before.id, after.startTime);
		await s().trimToPlayhead(
			before.id,
			after.startTime + after.duration,
			false,
		);
		moveExitKeyframesWithEnd(store, before.id, before.duration);
	} finally {
		history.endGroup();
	}
	return true;
}

/** What a trim changes on a title, shape, SVG or sticker clip. */
export interface EngineClipTiming {
	startTime: number;
	duration: number;
	keyframes: Keyframe[];
}

/** A title, shape, SVG or sticker clip's timing, from the engine that holds it. */
export function readEngineClipTiming(clipId: string): EngineClipTiming | null {
	const engines = useEngineStore.getState();
	const graphics = engines.getGraphicsEngine();
	const clip =
		engines.getTitleEngine()?.getTextClip(clipId) ??
		graphics?.getShapeClip(clipId) ??
		graphics?.getSVGClip(clipId) ??
		graphics?.getStickerClip(clipId) ??
		graphics?.getPluginClip(clipId) ??
		graphics?.getLottieClip(clipId);
	if (!clip) return null;
	return {
		startTime: clip.startTime,
		duration: clip.duration,
		keyframes: [...(clip.keyframes ?? [])],
	};
}

/**
 * Write a title, shape, SVG or sticker clip's timing straight into its engine,
 * recording nothing: what the trim handles do while the mouse moves.
 */
export function writeEngineClipTiming(
	clipId: string,
	timing: Partial<EngineClipTiming>,
): boolean {
	const engines = useEngineStore.getState();
	const titles = engines.getTitleEngine();
	if (titles?.getTextClip(clipId)) {
		return !!titles.updateTextClip(clipId, timing);
	}
	const graphics = engines.getGraphicsEngine();
	if (!graphics) return false;
	if (graphics.getShapeClip(clipId)) {
		return !!graphics.updateShapeClip(clipId, timing);
	}
	if (graphics.getSVGClip(clipId)) {
		return !!graphics.updateSVGClip(clipId, timing);
	}
	if (graphics.getStickerClip(clipId)) {
		return !!graphics.updateStickerClip(clipId, timing);
	}
	if (graphics.getPluginClip(clipId)) {
		return !!graphics.updatePluginClip(clipId, timing);
	}
	if (graphics.getLottieClip(clipId)) {
		return !!graphics.updateLottieClip(clipId, timing);
	}
	return false;
}

/**
 * {@link recordHandleTrim} for a title, shape, SVG or sticker clip, which its
 * engine holds rather than the timeline. The drop puts the clip back as the
 * drag found it and retimes it through the store, whose clip snapshot takes the
 * start, length and moved keyframes as one step.
 */
export function recordEngineHandleTrim(
	store: ProjectStore,
	clipId: string,
	before: EngineClipTiming,
): boolean {
	const after = readEngineClipTiming(clipId);
	if (!after) return false;
	if (after.startTime === before.startTime && after.duration === before.duration) {
		return false;
	}

	writeEngineClipTiming(clipId, before);
	const s = store.getState();
	s.actionHistory.beginGroup(TRIM_CLIP_LABEL);
	try {
		s.updateEngineClipTiming(clipId, {
			startTime: after.startTime,
			duration: after.duration,
		});
		if (s.getTextClip(clipId)) s.updateTextClipKeyframes(clipId, after.keyframes);
		else s.updateGraphicClipKeyframes(clipId, after.keyframes);
	} finally {
		// Closing the group lands the clip snapshot in it now, rather than on
		// its 600 ms timer.
		s.actionHistory.endGroup();
	}
	return true;
}
