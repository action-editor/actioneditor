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
 * too, `onTheOthers` holds a step to them, and `whatStayed` puts the result in
 * words. For "the fifth clip" of four it deleted the first: that one is
 * `missing`, and the person is asked instead.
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

/** The clips a message sets against the ones it names. */
interface Rest {
	others: string[];
	/** The ones that stay out of it. */
	kept: string[];
	/** Any it names for something else: "mute the last clip and delete the others". */
	besides: string[];
	/** What a delete of the others leaves, in words. Empty when the message keeps none. */
	deleted: string;
}

export interface ClipsByPlace {
	/** For the model, under the timeline. Empty when the message names no place. */
	line: string;
	/** A place the timeline does not have: "the fifth clip" of four. */
	missing?: { kind: Kind; count: number; later: boolean };
	/** "Every clip except the first", by kind. */
	rest?: Rest[];
}

/**
 * The clips a message names by their place, on the timeline it was written for.
 * One that was not there yet is looked for on the timeline as it is `now`: the
 * same message may have made it.
 */
export function clipsByPlace(message: string, asked: TimelineState, now: TimelineState = asked): ClipsByPlace {
	const { named, others } = readPlaces(message);
	const lines: string[] = [];
	const found = new Map<Kind, { ids: string[]; kept: string[]; keptAs: string[] }>();
	let missing: ClipsByPlace["missing"];
	for (const { kind, places, numbered, later = false, kept } of named) {
		const [then, here] = [inOrder(kind, asked), inOrder(kind, now)];
		if (!then.length && !here.length) continue;
		const at = places.map((place) => (place > 0 ? place - 1 : place));
		const ids = at.map((i) => then.at(i) ?? here.at(i));
		const there = ids.filter((id) => id !== undefined);
		const names = ids.flatMap((id, i) => (id ? [`the ${inWords(places[i])} ${kind}`] : []));
		lines.push(...names.map((name, i) => `${name} is ${there[i]}`));
		const before = found.get(kind) ?? { ids: [], kept: [], keptAs: [] };
		found.set(kind, { ids: [...before.ids, ...there], kept: [...before.kept, ...(kept ? there : [])], keptAs: [...before.keptAs, ...(kept ? names : [])] });
		if (there.length === places.length || numbered) continue;
		if (!later) lines.push(here.length === 1 ? `there is only 1 ${kind}` : `there are only ${here.length} ${kind}s`);
		missing ??= { kind, count: here.length, later };
	}
	const rest: Rest[] = [];
	for (const [kind, { ids, kept, keptAs }] of found) {
		// "Keep the first video and delete the other clips". "The other titles" are none of the clips.
		const alike = others !== undefined && others !== "any" && (others === "title") === (kind === "title");
		if (!ids.length || !(kept.length || alike || others === "any")) continue;
		const called = alike ? others : kind;
		const left = inOrder(called, asked).filter((id) => !ids.includes(id));
		if (!left.length) continue;
		const deleted = left.length === 1 ? `the other ${called} is deleted` : `the ${left.length} other ${called}s are deleted`;
		rest.push({
			others: left,
			kept,
			besides: ids.filter((id) => !kept.includes(id)),
			deleted: kept.length ? `So ${keptAs.join(" and ")} ${kept.length > 1 ? "are" : "is"} still there, and ${deleted}.` : "",
		});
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
export function onTheOthers(args: Record<string, unknown>, rest: readonly Rest[] = []): Record<string, unknown> {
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

/**
 * For the model that tells the person what was done. "Leave only the first
 * clip" reads to Qwen 3.5 4B as "remove it": with the four others deleted it
 * said that the first was gone (live, 2026-12-30). With this line it did not.
 */
export function whatStayed(steps: ReadonlyArray<{ tool: string; ok: boolean; args: Record<string, unknown> }>, rest: readonly Rest[] = []): string {
	const deleted = steps.filter(({ tool, ok, args }) => ok && tool === "editor_edit_clip" && /delete$/i.test(String(args.op))).flatMap(({ args }) => [args.clipId, args.clipIds].flat());
	return rest
		.flatMap(({ others, deleted: said }) => (said && others.every((id) => deleted.includes(id)) ? [said] : []))
		.join("\n");
}
