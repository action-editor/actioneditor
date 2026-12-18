/**
 * A library item put on a timeline row by a drop on its lane: a file from this
 * computer (TrackLane, after importLocalFile) or a tile dragged from the
 * library (Timeline's handleDropMedia). Both used to add the clip to the lane
 * whatever the lane was, so an image dropped on a text row sat there and was
 * saved as a title reading "Text". Placed now by lib/media/drop-plan.ts: on the
 * lane when it can hold the file, else on the nearest row of the file's kind
 * that is free over the clip, else on a new row of that kind next to the drop.
 */

import { type MediaKind, planMediaDrop } from "@/lib/media/drop-plan";
import { useProjectStore } from "../../stores/project-store";
import { mediaItemHasSound } from "../library-file-kind";

export interface MediaDropResult {
	ok: boolean;
	/** The row the clip went on. */
	trackId?: string;
	trackName?: string;
	/** Set when that is not the row it was dropped on: why not, in a few words. */
	movedBecause?: string;
	/** True when the row was made for it. */
	newRow?: boolean;
	error?: string;
}

/** The kinds a row can be asked to hold; a 3D model goes into the 3D scene. */
function mediaKindOf(type: string): MediaKind | null {
	return type === "video" || type === "audio" || type === "image" ? type : null;
}

/**
 * Add `mediaId` at `startTime` for a drop on `laneTrackId`. One undo step even
 * when it makes a row. The clip length the planner checks is the one clip/add
 * gives (the file's duration, or 5 s for a still).
 */
export async function placeMediaOnLane(
	laneTrackId: string,
	mediaId: string,
	startTime: number,
): Promise<MediaDropResult> {
	const state = useProjectStore.getState();
	const item = state.getMediaItem(mediaId);
	if (!item) return { ok: false, error: "Media item not found" };
	const kind = mediaKindOf(item.type);
	const lane = state.project.timeline.tracks.find((t) => t.id === laneTrackId);
	if (item.type === "model") {
		// An object in the 3D scene at the drop's time (timeline/timeline-drops.ts).
		const object = await state.addObject3DClipFromMedia(mediaId, item.name, startTime);
		if (!object) return { ok: false, error: `Could not add ${item.name}` };
		const row = useProjectStore.getState().project.timeline.tracks.find((t) => t.id === object.trackId);
		return { ok: true, trackId: object.trackId, trackName: row?.name, newRow: true };
	}
	if (!kind) {
		const res = await state.addClip(laneTrackId, mediaId, startTime);
		return res.success
			? { ok: true, trackId: laneTrackId, trackName: lane?.name }
			: { ok: false, error: res.error?.message };
	}
	const duration = droppedClipLength(item);
	const plan = planMediaDrop({
		tracks: state.project.timeline.tracks,
		laneTrackId,
		media: { kind, hasSound: mediaItemHasSound(item) },
		start: startTime,
		duration,
	});

	if (plan.action !== "new") {
		const res = await useProjectStore.getState().addClip(plan.trackId, mediaId, startTime);
		if (!res.success) return { ok: false, error: res.error?.message };
		const row = useProjectStore.getState().project.timeline.tracks.find((t) => t.id === plan.trackId);
		return {
			ok: true,
			trackId: plan.trackId,
			trackName: row?.name,
			...(plan.action === "existing" ? { movedBecause: plan.reason } : {}),
		};
	}

	const history = useProjectStore.getState().actionHistory;
	history.beginGroup(`Add ${item.name}`);
	try {
		const before = new Set(useProjectStore.getState().project.timeline.tracks.map((t) => t.id));
		const added = await useProjectStore.getState().addTrack(plan.trackType, plan.insertAt);
		if (!added.success) return { ok: false, error: added.error?.message };
		const row = useProjectStore.getState().project.timeline.tracks.find((t) => !before.has(t.id));
		if (!row) return { ok: false, error: "The new row could not be found" };
		const res = await useProjectStore.getState().addClip(row.id, mediaId, startTime);
		if (!res.success) return { ok: false, error: res.error?.message };
		return { ok: true, trackId: row.id, trackName: row.name, movedBecause: plan.reason, newRow: true };
	} finally {
		history.endGroup();
	}
}

/** The length clip/add gives a dropped file: its own, or 5 s for a still. */
export function droppedClipLength(item: { metadata?: { duration?: number } }): number {
	const seconds = item.metadata?.duration ?? 0;
	return seconds > 0 ? seconds : 5;
}

/** The toast's message for a placed file: its name, and where and why when it moved. */
export function placedMessage(fileName: string, placed: MediaDropResult): string {
	return placed.movedBecause ? `${fileName}: ${placed.movedBecause}.` : fileName;
}
