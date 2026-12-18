/**
 * Which timeline rows can hold a media clip (a picture, a video or a sound
 * file), and where one goes when it is dropped or added on a row that cannot.
 *
 * Rows are typed. Titles live in the title engine, shapes, SVGs and stickers
 * in the graphics engine, 3D in the scene engine, and captions are subtitles,
 * so nothing that saves those rows reads their `clips`. A drop on a lane, a
 * drag from the library and editor_add_media with a trackId all put the clip
 * on the row they were pointed at without asking whether it could hold one: an
 * image dropped on a text row was drawn there, then saved as a title with no
 * text and came back reading "Text" (template 09a052b4, 2026-11-19). On a
 * graphics row it was saved as a grey rectangle, and on a captions row not at
 * all.
 *
 * Pure: the timeline's drop handlers (editor/timeline/media-drop.ts) and the
 * MCP's editor_add_media plan with it, the template converter decides with it
 * what a clip on the wrong row is saved as.
 */

import { TRACK_TYPES, trackTypeDef } from "@/packages/actioneditor-core/src/types/track-types";

export type MediaKind = "video" | "audio" | "image";

/** What the drop rules need to know about a file once it is imported. */
export interface MediaFacts {
	kind: MediaKind;
	/** An audio file, or a video whose decode found sound (mediaItemHasSound). */
	hasSound: boolean;
}

/**
 * Rows whose `clips` never hold media: their clips live in an engine (titles,
 * graphics, 3D) or are subtitles (captions). A media clip found in one is
 * misplaced, and the converter saves it on a row of its own kind.
 */
export const NON_MEDIA_TRACK_TYPES: ReadonlySet<string> = new Set(
	TRACK_TYPES.filter((def) => def.storage !== "track-clips").map((def) => def.id),
);

/**
 * Whether a row of this type takes a media clip of this kind, as the row's own
 * "+" menu offers it (TrackAddButton, timelineLibraryAccept): footage on a
 * video row, stills on an image row, and on an audio row an audio file or a
 * video with sound, of which the row plays the sound. A presenter, 3D,
 * background, title, graphics or captions row takes no file.
 */
export function trackCanHoldMedia(trackType: string, media: MediaFacts): boolean {
	const def = trackTypeDef(trackType);
	if (!def) return false;
	const holds: readonly MediaKind[] = def.holdsMedia;
	return holds.includes(media.kind) || (def.takesVideoSound && media.kind === "video" && media.hasSound);
}

/** What a row holds, for "<row> holds … only" when a drop goes elsewhere. */
export function whatTrackHolds(trackType: string): string {
	return trackTypeDef(trackType)?.holdsNoun ?? `${trackType} clips`;
}

/** The word for a file of this kind in a message. */
export function mediaKindNoun(kind: MediaKind): string {
	return kind === "image" ? "image" : kind === "video" ? "video" : "sound";
}

/** A row as the planner reads it (the store's Track fits). */
export interface DropTrack {
	id: string;
	type: string;
	name: string;
	locked?: boolean;
	hidden?: boolean;
	muted?: boolean;
	clips: ReadonlyArray<{ startTime: number; duration: number }>;
}

export type MediaDropPlan =
	/** The row pointed at takes it: added there, as before. */
	| { action: "here"; trackId: string }
	/** The nearest row of the file's own kind, free over the clip's span. */
	| { action: "existing"; trackId: string; reason: string }
	/** A new row of the file's own kind, at `insertAt` (undefined: appended). */
	| { action: "new"; trackType: MediaKind; insertAt: number | undefined; reason: string };

/** Two clips closer than this (s) do not overlap: back to back is free. */
const TOUCH_SEC = 0.001;

/** Whether no clip on the row overlaps [start, start + duration). */
export function trackFreeOver(
	track: Pick<DropTrack, "clips">,
	start: number,
	duration: number,
): boolean {
	const end = start + Math.max(duration, 0);
	return track.clips.every(
		(clip) => clip.startTime + clip.duration <= start + TOUCH_SEC || clip.startTime >= end - TOUCH_SEC,
	);
}

/**
 * Where a media file dropped (or added) on the row `laneTrackId` goes.
 *
 * - The row takes it (trackCanHoldMedia) and nothing on it overlaps the
 *   clip's span: there. A matching row that is busy there no longer takes it
 *   on top of what it holds (two clips on one row at once, one hiding the
 *   other); it is treated as below.
 * - Otherwise the nearest row of the file's own kind (a video goes to a video
 *   row, never onto an audio row, which would keep only its sound), counted in
 *   rows from the drop, the front one on a tie, if nothing on it overlaps the
 *   clip's span. A locked or hidden row is passed over, and a muted one for a
 *   sound, since the clip would not be seen or heard there.
 * - Otherwise a new row of that kind. A picture goes directly below the row
 *   it was dropped on, unless that is behind the frontmost picture row, where
 *   the footage would hide it: then directly in front of that row, as a drop on
 *   the empty timeline places it (contentRowInsertIndex). A sound is appended
 *   at the bottom, where the audio rows are.
 *
 * `duration` is the length the clip will get (the file's, or 5 s for a still).
 * `ownKindOnly`: only a row of the file's own kind takes it, for a caller that
 * asked for a kind (editor_add_media kind:"video" wants the picture, which an
 * audio row would not keep).
 */
export function planMediaDrop(input: {
	tracks: ReadonlyArray<DropTrack>;
	laneTrackId: string;
	media: MediaFacts;
	start: number;
	duration: number;
	ownKindOnly?: boolean;
}): MediaDropPlan {
	const { tracks, media } = input;
	const laneIndex = tracks.findIndex((t) => t.id === input.laneTrackId);
	const lane = laneIndex >= 0 ? tracks[laneIndex] : undefined;
	const laneHolds = Boolean(
		lane && (input.ownKindOnly ? lane.type === media.kind : trackCanHoldMedia(lane.type, media)),
	);
	if (lane && laneHolds && trackFreeOver(lane, input.start, input.duration)) {
		return { action: "here", trackId: lane.id };
	}
	const reason = lane
		? laneHolds
			? `${lane.name} has a clip there`
			: media.kind === "video" && lane.type === "audio" && !media.hasSound && !input.ownKindOnly
				? `${lane.name} holds sound only, and this video has none`
				: `${lane.name} holds ${whatTrackHolds(lane.type)} only`
		: `the row it was dropped on is gone`;
	const candidates = tracks
		.map((track, index) => ({ track, index }))
		.filter(
			({ track }) =>
				track.type === media.kind &&
				!track.locked &&
				!track.hidden &&
				!(track.type === "audio" && track.muted),
		)
		.sort((a, b) => {
			const from = laneIndex >= 0 ? laneIndex : 0;
			const d = Math.abs(a.index - from) - Math.abs(b.index - from);
			return d !== 0 ? d : a.index - b.index;
		});
	const nearest = candidates[0];
	if (nearest && trackFreeOver(nearest.track, input.start, input.duration)) {
		return { action: "existing", trackId: nearest.track.id, reason };
	}
	let insertAt: number | undefined;
	if (media.kind !== "audio") {
		const front = tracks.findIndex((t) => isPictureRow(t.type));
		const below = laneIndex >= 0 ? laneIndex + 1 : undefined;
		insertAt =
			below === undefined ? (front >= 0 ? front : undefined) : front >= 0 ? Math.min(below, front) : below;
	}
	return {
		action: "new",
		trackType: media.kind,
		insertAt,
		reason: nearest && nearest.track.id !== lane?.id ? `${reason}, and ${nearest.track.name} has a clip there` : reason,
	};
}

/**
 * Rows whose clips are pictures that can fill the frame: isPictureTrackType
 * in @actioneditor/core, read from the same table here so the converter, which
 * runs on the server too, does not load the editor core for one comparison.
 */
function isPictureRow(type: string): boolean {
	return trackTypeDef(type)?.picture === true;
}
