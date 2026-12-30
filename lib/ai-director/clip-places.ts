/**
 * "Delete the first and the third clip", "mute the last two clips": which ones
 * those are, counted here and told to the browser's Director under the
 * timeline. A small model does not count in JSON. Of three clips on one track
 * Qwen 3.5 4B took the second for "the last clip"; of four pictures from the
 * library, which get a track each with the newest on top, it took the fourth for
 * the first (2026-12-30). The tracks in the order they play, or a number on
 * every clip, only moved its mistakes to other requests.
 *
 * For "every clip except the first" it deleted all four, so the others are named
 * too, and `onTheOthers` holds a step to them. For "the fifth clip" of four it
 * deleted the first: that one is `missing`, and the person is asked instead.
 *
 * Pure. place-words.ts reads the message, agent-loop.ts puts the line under the
 * timeline.
 */

import { type Kind, readPlaces } from "./place-words";
import type { TimelineState } from "./timeline-since";

/** Ids of one kind in the order they play. A logo or a cutaway, over another clip for most of its length, is not one of the row. */
function inOrder(kind: Kind, { tracks = [], textClips = [] }: TimelineState): string[] {
	const byStart = (a: { start?: number }, b: { start?: number }) => (a.start ?? 0) - (b.start ?? 0);
	if (kind === "title") {
		const titles = [...textClips].sort(byStart);
		// Two at once are in no order.
		return titles.some((title, i) => i > 0 && (title.start ?? 0) - (titles[i - 1].start ?? 0) < 0.01) ? [] : titles.map(({ id }) => id);
	}
	const types = { clip: ["video", "image"], video: ["video"], picture: ["image"] }[kind];
	const row: Array<{ id: string; start: number; duration: number }> = [];
	// From the lowest track up.
	for (const track of tracks.filter((t) => types.includes(t.type ?? "") && !t.hidden).reverse()) {
		const below = [...row];
		for (const { id, start = 0, duration = 0 } of track.clips ?? []) {
			const together = (other: { start: number; duration: number }) => Math.min(start + duration, other.start + other.duration) - Math.max(start, other.start);
			if (!below.some((other) => together(other) > Math.min(duration, other.duration) / 2)) row.push({ id, start, duration });
		}
	}
	return row.sort(byStart).map(({ id }) => id);
}

const IN_WORDS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const inWords = (place: number): string => (place === -1 ? "last" : place < 0 ? `${inWords(-place)} to last` : (IN_WORDS[place - 1] ?? `${place}th`));

/** More than this do not fit in the answer that has to name them. */
const MOST_OTHERS = 20;

export interface ClipsByPlace {
	/** For the model, under the timeline. Empty when the message names no place. */
	line: string;
	/** A place the timeline does not have: "the fifth clip" of four. */
	missing?: { kind: Kind; count: number; later: boolean };
	/** "Every clip except the first": the others, the ones that stay out of it, and any the message has something else for. By kind. */
	rest?: Array<{ others: string[]; kept: string[]; besides: string[] }>;
}

/**
 * The clips a message names by their place, on the timeline it was written for.
 * One that was not there yet is looked for on the timeline as it is `now`: the
 * same message may have made it.
 */
export function clipsByPlace(message: string, asked: TimelineState, now: TimelineState = asked): ClipsByPlace {
	const { named, others } = readPlaces(message);
	const lines: string[] = [];
	const found = new Map<Kind, { ids: string[]; kept: string[] }>();
	let missing: ClipsByPlace["missing"];
	for (const { kind, places, numbered, later = false, kept } of named) {
		const [then, here] = [inOrder(kind, asked), inOrder(kind, now)];
		if (!then.length && !here.length) continue;
		const at = places.map((place) => (place > 0 ? place - 1 : place));
		const ids = at.map((i) => then.at(i) ?? here.at(i));
		const there = ids.filter((id) => id !== undefined);
		lines.push(...ids.flatMap((id, i) => (id ? [`the ${inWords(places[i])} ${kind} is ${id}`] : [])));
		const before = found.get(kind) ?? { ids: [], kept: [] };
		found.set(kind, { ids: [...before.ids, ...there], kept: [...before.kept, ...(kept ? there : [])] });
		if (there.length === places.length || numbered) continue;
		if (!later) lines.push(here.length === 1 ? `there is only 1 ${kind}` : `there are only ${here.length} ${kind}s`);
		missing ??= { kind, count: here.length, later };
	}
	const rest: NonNullable<ClipsByPlace["rest"]> = [];
	for (const [kind, { ids, kept }] of found) {
		// "Keep the first video and delete the other clips". "The other titles" are none of the clips.
		const alike = others !== undefined && others !== "any" && (others === "title") === (kind === "title");
		if (!ids.length || !(kept.length || alike || others === "any")) continue;
		const called = alike ? others : kind;
		const left = inOrder(called, asked).filter((id) => !ids.includes(id));
		if (!left.length) continue;
		rest.push({ others: left, kept, besides: ids.filter((id) => !kept.includes(id)) });
		if (left.length <= MOST_OTHERS) lines.push(left.length === 1 ? `the other ${called} is ${left[0]}` : `the other ${called}s are ${left.join(" and ")}`);
	}
	return {
		line: lines.length ? `Counted in the order they play: ${[...new Set(lines)].join(", ")}.\n` : "",
		...(missing ? { missing } : {}),
		...(rest.length ? { rest } : {}),
	};
}

/**
 * An editor_edit_clip step on "the others" is for all of them, and for none that
 * is kept. For "keep the first clip and delete the others" the model left one of
 * three out; for "leave only the first clip" it deleted the first.
 */
export function onTheOthers(args: Record<string, unknown>, rest: ClipsByPlace["rest"] = []): Record<string, unknown> {
	const op = String(args.op);
	// The operations that take several clips at once.
	if (!/^(delete|rippleDelete|setVolume|setPan)$/.test(op)) return args;
	const { clipId, clipIds, ...given } = args;
	let ids = [clipId, clipIds].flat().filter((id): id is string => typeof id === "string");
	const meant = rest.filter(({ others, kept, besides }) => {
		// "Delete the first clip, the others are fine": one too many must not become all.
		if (ids.some((id) => besides.includes(id))) return false;
		return ids.some((id) => others.includes(id) || (/delete/i.test(op) && kept.includes(id)));
	});
	for (const { others, kept } of meant) ids = [...others, ...ids.filter((id) => ![...others, ...kept].includes(id))];
	return meant.length ? { ...given, clipIds: ids } : args;
}
