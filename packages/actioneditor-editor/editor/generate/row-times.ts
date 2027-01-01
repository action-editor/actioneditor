/**
 * row-times.ts — from a project with a table row on it back to the template's own times.
 *
 * A row's footage is longer or shorter than the template's, and the rest lies
 * around it (`lib/clip/timing.ts`). What nobody touched goes back to where the
 * template has it. What was moved, cut or made meanwhile was put beside the
 * row's footage, and is read the other way round here: as far into the
 * template's, or as long after it.
 */

import { type ResolvedClipTime, type Stretch, startWith, stretchAt } from "@/lib/clip/timing";

/** Seconds of a file. */
export interface FileRange {
	from: number;
	to: number;
}

/** A clip as it is with the row on the canvas. */
export interface RowClip extends ResolvedClipTime {
	id: string;
	/** What the template has, and what the row's layout made of it. A clip made since has none. */
	was?: { authored: ResolvedClipTime; shown: ResolvedClipTime };
	/**
	 * For one with the row's file in it, and for a part or a copy of one: what it
	 * plays of that file, what the row had it play, and what the template's clip
	 * plays of a file this long.
	 */
	file?: { now: FileRange; shown: FileRange; authored: FileRange; length: number };
	/** It has the template's length and file again, whatever was cut off it. */
	whole?: boolean;
	/** As long as its file: the rest lies around it. */
	footage?: boolean;
}

export interface TemplateClip extends ResolvedClipTime {
	file?: FileRange;
}

const sameSecond = (a: number, b: number) => Math.abs(a - b) < 1e-3;

/** A second of something the row has `shown` long as a second of the template's, `own` long. */
function ownSecond(at: number, shown: number, own: number): number {
	if (at > shown) return own + at - shown;
	// A cut later than the template's goes on for is at its end.
	if (shown >= own) return Math.min(at, own);
	// As much is left after a cut near the end as the row had after it.
	return at < shown / 2 ? at : own - (shown - at);
}

/** How long a clip is in the template, and what it plays there. Null when that has nothing of it. */
function ownPart({ length, was, file, whole }: RowClip): Omit<TemplateClip, "start"> | null {
	if (was && whole) return { length: was.authored.length, file: file?.authored };
	if (!file) return { length: was ? ownSecond(length, was.shown.length, was.authored.length) : length };
	const { now, shown, authored } = file;
	const second = (at: number) => authored.from + ownSecond(at - shown.from, shown.to - shown.from, authored.to - authored.from);
	const from = sameSecond(now.from, shown.from) ? authored.from : Math.max(0, second(now.from));
	const to = sameSecond(now.to, shown.to) ? authored.to : Math.min(Math.max(file.length, authored.to), second(now.to));
	if (from === authored.from && to === authored.to && was && sameSecond(length, was.shown.length)) return { length: was.authored.length, file: authored };
	if (to - from < 1e-3) return null;
	// At the speed it has now.
	const played = now.to - now.from;
	return { length: played > 0 ? ((to - from) * length) / played : to - from, file: { from, to } };
}

/** Every clip as the template has it without the row; null for a part of the row's footage the template's is over before. */
export function templateTimes(clips: readonly RowClip[]): Map<string, TemplateClip | null> {
	const stays = ({ start, was }: RowClip) => !!was && sameSecond(start, was.shown.start);
	const stretches: Stretch[] = [];
	const back = new Map<string, TemplateClip | null>();
	// What was put where the footage starts starts with it.
	for (const c of [...clips].sort((a, b) => a.start - b.start || Number(stays(b)) - Number(stays(a)))) {
		const { start, was } = c;
		const end = start + c.length;
		const part = ownPart(c);
		const own = was && (stays(c) || !part) ? was.authored.start : Math.max(0, startWith(stretchAt(stretches, start, end), start));
		const clip = part ? { start: own, ...part } : was ? { ...was.authored, file: c.file?.authored } : null;
		back.set(c.id, clip);
		if (c.footage) stretches.push({ from: start, to: end, newFrom: own, newTo: own + (clip?.length ?? 0) });
	}
	return back;
}
