/**
 * extend-trim.ts — dragging a prepared upscale back into its long parent.
 *
 * Export prepare cuts the window a clip uses out of a long source and upscales
 * just that, so a two-minute clip off an hour-long interview ends up sitting on
 * a two-minute file. The footage either side of it still exists, but not in
 * this file — so a drag that reaches past the child's edge has nothing to show.
 *
 * Rather than wall the user out of the other fifty-eight minutes, we stop the
 * drag at the edge and offer to cut a wider window. That is a GPU job, so it is
 * never automatic: {@link planClipExtendTrim} reports what a drag would need,
 * and {@link runClipExtendTrim} does it once the user says yes.
 */

import {
	buildExtendTrimNeed,
	readClipSpeed,
	type SourceUpscaleNeed,
} from "@actioneditor/core";
import { getEditorHost } from "@/packages/editor-host";
import { useProjectStore } from "../stores/project-store";

/** The blob-upload hook the editor host installs; Real-ESRGAN reads by URL. */
type UploadBlob = (
	blob: Blob,
	filename: string,
	contentType: string,
) => Promise<string>;

function hostUploadBlob(): UploadBlob | undefined {
	return (window as unknown as Record<string, unknown>)
		.__mediaEditorUploadBlob as UploadBlob | undefined;
}

export interface ExtendTrimPlanned {
	need: SourceUpscaleNeed;
	/** Source seconds the clip can use right now, before any rebuild. */
	availableSec: number;
	/** Source seconds it would have after the rebuild. */
	extendedSec: number;
	parentName: string;
}

/**
 * What would a trim to `[inPoint, outPoint]` need? Null when it needs nothing —
 * no lineage, or the window is already covered, which is the common case.
 */
export function planClipExtendTrim(
	clipId: string,
	inPoint: number,
	outPoint: number,
): ExtendTrimPlanned | null {
	const { project } = useProjectStore.getState();
	const clip = project.timeline.tracks
		.flatMap((t) => t.clips)
		.find((c) => c.id === clipId);
	if (!clip) return null;
	const media = project.mediaLibrary.items.find((m) => m.id === clip.mediaId);
	if (!media) return null;

	const need = buildExtendTrimNeed(
		clip,
		media,
		project.mediaLibrary.items,
		inPoint,
		outPoint,
	);
	if (!need) return null;

	const lineage = media.sourceLineage;
	return {
		need,
		availableSec: lineage
			? lineage.windowEndSec - lineage.windowStartSec
			: media.metadata?.duration || 0,
		extendedSec: need.windowDurationSec,
		parentName: need.parentName,
	};
}

export interface ExtendTrimRun {
	ok: boolean;
	reason?: string;
	childMediaId?: string;
	durationSec?: number;
}

/**
 * Cut and upscale the wider window, re-point the clip at it, and grow the clip
 * to match. The clip keeps its start time — it gets longer, it does not move.
 */
export async function runClipExtendTrim(
	planned: ExtendTrimPlanned,
	options: { uploadBlob?: UploadBlob; signal?: AbortSignal } = {},
): Promise<ExtendTrimRun> {
	// The upscaler reads the source from a hosted URL on our servers. A guest's
	// upload is a `blob:` URL for this tab (uploadMediaBlob), which no server
	// can read, so this is refused before anything is cut or sent.
	if (!getEditorHost().compute.cloud) {
		return {
			ok: false,
			reason:
				"Rebuilding a wider window sharpens it on our servers, which needs a free account. Keep the trim inside this clip's footage; the person can sign up from the account button.",
		};
	}
	const uploadBlob = options.uploadBlob ?? hostUploadBlob();
	if (!uploadBlob) {
		return {
			ok: false,
			reason:
				"This editor has no upload path, so the upscaler cannot read the source.",
		};
	}

	const { rematerializeForTrim } = await import("./export-source-prepare");

	let prepared: Awaited<ReturnType<typeof rematerializeForTrim>>;
	try {
		prepared = await rematerializeForTrim(planned.need, {
			uploadBlob,
			getProject: () => useProjectStore.getState().project,
			addMediaItem: useProjectStore.getState().addMediaItem,
			setMediaSourceLineage: useProjectStore.getState().setMediaSourceLineage,
			retargetClipMedia: useProjectStore.getState().retargetClipMedia,
			...(options.signal ? { signal: options.signal } : {}),
		});
	} catch (e) {
		return { ok: false, reason: e instanceof Error ? e.message : String(e) };
	}

	const childId = prepared.childMediaId;
	const child = useProjectStore
		.getState()
		.project.mediaLibrary.items.find((m) => m.id === childId);
	const durationSec = child?.metadata?.duration || planned.extendedSec;

	// `retargetClipMedia` holds `duration` steady, which is right when prepare is
	// only swapping in sharper pixels. Here the point of the rebuild is that the
	// clip gets longer, so the timeline length has to follow the new window —
	// through the clip's speed, since `duration` is timeline seconds and the
	// window is source seconds.
	useProjectStore.setState((state) => ({
		project: {
			...state.project,
			timeline: {
				...state.project.timeline,
				tracks: state.project.timeline.tracks.map((track) => ({
					...track,
					clips: track.clips.map((c) => {
						if (!planned.need.clipIds.includes(c.id)) return c;
						const { speed } = readClipSpeed(c);
						return { ...c, duration: durationSec / (speed || 1) };
					}),
				})),
			},
			modifiedAt: Date.now(),
		},
	}));

	return { ok: true, childMediaId: childId, durationSec };
}
