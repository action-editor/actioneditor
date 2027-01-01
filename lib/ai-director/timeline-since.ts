/**
 * The open project between two steps of one message (the tab Director's loop,
 * agent-loop.ts), in the terms of that message.
 *
 * A message means the timeline its writer saw. "Delete the second clip" was
 * done after one step, but the timeline then had a new second clip, and four
 * of six models tried in the browser went on until the track was empty. So
 * what a step deleted stays in its old place, marked, and what was added or
 * moved is marked too.
 */

interface Row {
	id: string;
	kind?: string;
	start?: number;
	duration?: number;
	text?: string;
	/** Its file, of a clip on a track for sound (agent-loop.ts). */
	name?: string;
}

interface Track extends Row {
	type?: string;
	hidden?: boolean;
	/** In the order of their times. The tracks themselves come from the top layer down. */
	clips?: Row[];
}

/** What `editor_state` answers, as far as this file reads it. */
export interface TimelineState {
	name?: string;
	width?: number;
	height?: number;
	duration?: number;
	tracks?: Track[];
	textClips?: Row[];
}

/** More rows than this changed at once ("remove the captions") are not marked: they would push the rest out of the prompt. */
const MOST_MARKED = 12;

const rowsOf = (state: TimelineState): Row[] => [
	...(state.tracks ?? []).flatMap((track) => [track, ...(track.clips ?? [])]),
	...(state.textClips ?? []),
];

/** Whether both are the same project: one opened by a step in between is what the message's words mean from there on. */
export function sameProject(asked: TimelineState, now: TimelineState): boolean {
	const tracks = new Set((now.tracks ?? []).map((track) => track.id));
	return asked.name === now.name && (!asked.tracks?.length || asked.tracks.some((track) => tracks.has(track.id)));
}

/**
 * A step's arguments without the clips an earlier step deleted: that part is
 * done. Null when nothing else was named. `clipId` and `clipIds` say the same
 * thing (editor_edit_clip); any other argument that names a deleted clip, such
 * as the second one of a transition, leaves no step to take.
 */
export function withoutGone(args: Record<string, unknown>, gone: ReadonlySet<string>): Record<string, unknown> | null {
	const isGone = (value: unknown) => typeof value === "string" && gone.has(value);
	const { clipId, clipIds, ...rest } = args;
	if (Object.values(rest).some(isGone)) return null;
	const listed = Array.isArray(clipIds) ? clipIds.filter((id) => !isGone(id)) : isGone(clipIds) ? [] : clipIds;
	const out = { ...args, clipId, clipIds: listed };
	if (clipId === undefined || isGone(clipId)) delete out.clipId;
	if (listed === undefined || (Array.isArray(listed) && listed.length === 0)) delete out.clipIds;
	const named = isGone(clipId) || isGone(clipIds) || (Array.isArray(clipIds) && clipIds.some(isGone));
	return named && out.clipId === undefined && out.clipIds === undefined ? null : out;
}

/** `now`, told against the timeline the message was written for, and the ids that are gone since. */
export function timelineSince(asked: TimelineState, now: TimelineState): { state: TimelineState; gone: ReadonlySet<string> } {
	const was = new Map(rowsOf(asked).map((row) => [row.id, row]));
	const here = new Set(rowsOf(now).map((row) => row.id));
	const gone = new Set([...was.keys()].filter((id) => !here.has(id)));

	const marked = <R extends Row>(before: readonly R[], after: readonly R[]): R[] => {
		const markAdded = after.filter((row) => !was.has(row.id)).length <= MOST_MARKED;
		const rows = after.map((row) => {
			if (!was.has(row.id)) return markAdded ? { ...row, status: "already added" } : row;
			const start = was.get(row.id)?.start ?? 0;
			const moved = Math.abs((row.start ?? 0) - start) > 0.01;
			return moved ? { ...row, status: `already moved from ${Number(start.toFixed(2))} s` } : row;
		});
		if (before.filter((row) => gone.has(row.id)).length > MOST_MARKED) return rows;
		before.forEach((row, i) => {
			if (!gone.has(row.id)) return;
			// Behind the nearest row before it that is still listed.
			let at = 0;
			for (let j = i - 1; j >= 0 && at === 0; j--) at = rows.findIndex((r) => r.id === before[j].id) + 1;
			rows.splice(at, 0, { ...row, status: "already deleted" });
		});
		return rows;
	};

	const state: TimelineState = { ...now };
	if (now.tracks) {
		state.tracks = marked(asked.tracks ?? [], now.tracks).map((track) => {
			const before = asked.tracks?.find((t) => t.id === track.id);
			return here.has(track.id) && track.clips ? { ...track, clips: marked(before?.clips ?? [], track.clips) } : track;
		});
	}
	if (now.textClips) state.textClips = marked(asked.textClips ?? [], now.textClips);
	return { state, gone };
}
