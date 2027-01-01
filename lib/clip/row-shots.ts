/**
 * The AI shots of a table row, where the template has one clip.
 *
 * A Generate run (lib/bulk-generate/merge-ai-place.ts) and the editor's preview
 * of a row (editor/generate/row-preview.ts) lay them one behind the other: the
 * first in the clip a column of the table fills, the others in clips named after
 * it. A row's own template is saved with them, so both have to know them again.
 */
import type { AiSceneExt } from "@/lib/editor/extensions";

/** A clip on a track, as both of them can tell it. */
export interface ClipOnTrack {
	id?: unknown;
	start: number;
	length: number;
	/** What it plays, and from which second of it. */
	file?: unknown;
	from: number;
	/** A column of the table fills it. */
	bound: boolean;
}

/** What the shots after a scene's first go by, which has the template clip's own id. */
export const laterShotId = (clipId: string, n: number): string => `${clipId}-hop-${n}`;
const LATER_SHOT = /-hop-\d+(-\d+)?$/;

/** Whether later shots of a scene are among these clips. They were laid out as they came: a template that has them is not laid out again around its first. */
export const hasLaterShots = (clips: Iterable<object>): boolean => [...clips].some((clip) => "id" in clip && typeof clip.id === "string" && LATER_SHOT.test(clip.id));

/**
 * Which clips of a track are the later shots of the scene that begins in the clip `clipId`, by their places in it: those
 * by that name, and what was cut off one and still lies at it. A copy is a clip of its own wherever it is put, and so is
 * whatever a column of the table fills.
 */
export function laterShotsOn(track: readonly ClipOnTrack[], clipId: string): Set<number> {
	const shots = new Set<number>();
	const named = (id: unknown) => typeof id === "string" && id.startsWith(laterShotId(clipId, 0).slice(0, -1));
	for (const [i, clip] of track.entries()) if (!clip.bound && named(clip.id)) shots.add(i);
	for (const [i, clip] of [...track.entries()].sort(([, a], [, b]) => a.start - b.start)) {
		const cutOff = (shot: ClipOnTrack) => shot.file === clip.file && clip.from > shot.from && Math.abs(shot.start + shot.length - clip.start) < 1e-3;
		if (!clip.bound && clip.file && [...shots].some((at) => at !== i && cutOff(track[at]))) shots.add(i);
	}
	return shots;
}

/**
 * Whether a template was saved with these shots of a row. Then they are there as somebody left them since, cut, louder,
 * replaced or gone, and are not put in once more. The scene's record says so (`rowShots`) or, without one, the files its
 * clips play. A single file says nothing: a new template of a row's own has the row's first before it is laid out for it.
 */
export function savedWithShots(urls: readonly string[], tracks: ReadonlyArray<readonly ClipOnTrack[]>, scenes: Record<string, AiSceneExt> = {}): boolean {
	const these = (had: readonly unknown[] | undefined) => had?.length === urls.length && had.every((url, i) => url === urls[i]);
	if (urls.length === 0) return false;
	if (Object.values(scenes).some(({ rowShots }) => these(rowShots))) return true;
	const filesFrom = (track: readonly ClipOnTrack[], first: ClipOnTrack) => {
		const later = [...laterShotsOn(track, String(first.id))].map((at) => track[at]);
		return [...new Set([first, ...later].sort((a, b) => a.start - b.start).map(({ file }) => file))];
	};
	return urls.length > 1 && tracks.some((track) => track.some((first) => first.bound && these(filesFrom(track, first))));
}
