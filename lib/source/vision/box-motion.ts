/**
 * Saved boxes come from a still every few seconds. These functions carry a box
 * from one still to the next so it slides with the picture, and follow one
 * subject across stills for a reframe. Pure and client-safe.
 */

import type { DetailBox } from "./details-shape";

type Located = { tSec: number; box?: DetailBox | null; label?: string };
type Boxed<T> = T & { box: DetailBox };

export type Still<T> = { t: number; rows: Array<Boxed<T>> };

export type PathPoint = { t: number; box: DetailBox };

/** Rows with a box, one entry per time, in order. */
export function groupStills<T extends Located>(rows: readonly T[]): Array<Still<T>> {
	const byTime = new Map<number, Array<Boxed<T>>>();
	for (const row of rows) {
		if (!row.box) continue;
		const held = byTime.get(row.tSec);
		if (held) held.push(row as Boxed<T>);
		else byTime.set(row.tSec, [row as Boxed<T>]);
	}
	return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(([t, list]) => ({ t, rows: list }));
}

function centerGap(a: DetailBox, b: DetailBox): number {
	return Math.hypot(a.x + a.width / 2 - (b.x + b.width / 2), a.y + a.height / 2 - (b.y + b.height / 2));
}

/**
 * Whether two boxes on neighbouring stills can be one subject: close for their
 * size and not much bigger or smaller. A cut fails this, so a box does not fly
 * across the picture to something else.
 */
export function sameSubject(a: DetailBox, b: DetailBox): boolean {
	const reach = Math.max(a.width, a.height, b.width, b.height);
	if (centerGap(a, b) > reach) return false;
	const within = (x: number, y: number) => x > 0 && y > 0 && Math.max(x, y) / Math.min(x, y) <= 2;
	return within(a.width, b.width) && within(a.height, b.height);
}

/** Pairs of indexes, the closest first, each row used once. */
export function matchBoxes<T extends Located>(
	from: ReadonlyArray<Boxed<T>>,
	to: ReadonlyArray<Boxed<T>>,
): Array<[number, number]> {
	const pairs: Array<{ i: number; j: number; gap: number }> = [];
	from.forEach((a, i) => {
		to.forEach((b, j) => {
			if (a.label === b.label && sameSubject(a.box, b.box)) pairs.push({ i, j, gap: centerGap(a.box, b.box) });
		});
	});
	pairs.sort((a, b) => a.gap - b.gap);
	const usedFrom = new Set<number>();
	const usedTo = new Set<number>();
	const out: Array<[number, number]> = [];
	for (const { i, j } of pairs) {
		if (usedFrom.has(i) || usedTo.has(j)) continue;
		usedFrom.add(i);
		usedTo.add(j);
		out.push([i, j]);
	}
	return out;
}

export function lerpBox(a: DetailBox, b: DetailBox, u: number): DetailBox {
	return {
		x: a.x + (b.x - a.x) * u,
		y: a.y + (b.y - a.y) * u,
		width: a.width + (b.width - a.width) * u,
		height: a.height + (b.height - a.height) * u,
	};
}

/**
 * The boxes at a time. Between two neighbouring stills a matched box slides and
 * an unmatched one holds until halfway. Stills further apart than a missed one
 * (a row only exists where something was found) do not slide: the nearer still
 * shows, within half a step.
 */
export function boxesAtTime<T extends Located>(stills: ReadonlyArray<Still<T>>, t: number, stepSec: number): Array<Boxed<T>> {
	let after = stills.findIndex((still) => still.t > t);
	if (after < 0) after = stills.length;
	const prev = stills[after - 1];
	const next = stills[after];
	if (prev && next && next.t - prev.t <= stepSec * 1.5) {
		const u = (t - prev.t) / (next.t - prev.t);
		const pairs = matchBoxes(prev.rows, next.rows);
		const fromMatched = new Set(pairs.map(([i]) => i));
		const toMatched = new Set(pairs.map(([, j]) => j));
		return [
			...pairs.map(([i, j]) => ({ ...prev.rows[i], box: lerpBox(prev.rows[i].box, next.rows[j].box, u) })),
			...(u < 0.5 ? prev.rows.filter((_, i) => !fromMatched.has(i)) : next.rows.filter((_, j) => !toMatched.has(j))),
		];
	}
	const within = Math.max(stepSec / 2, 0.5) + 0.01;
	const nearest = !prev ? next : !next ? prev : t - prev.t <= next.t - t ? prev : next;
	return nearest && Math.abs(nearest.t - t) <= within ? nearest.rows : [];
}

/**
 * The closest box that can be the same subject. However long the subject has
 * been gone, only a box near where it was and about its size takes it back, so
 * a layout change does not hand the path to someone else.
 */
function nearestSubject<T extends Located>(from: PathPoint, still: Still<T>): DetailBox | null {
	let best: DetailBox | null = null;
	for (const row of still.rows) {
		if (!sameSubject(from.box, row.box)) continue;
		if (!best || centerGap(from.box, row.box) < centerGap(from.box, best)) best = row.box;
	}
	return best;
}

/** Carries a subject's path out over any stills beyond its two ends. */
export function extendPath<T extends Located>(path: readonly PathPoint[], stills: ReadonlyArray<Still<T>>): PathPoint[] {
	if (path.length === 0) return [];
	const out = [...path];
	for (const still of stills) {
		const last = out[out.length - 1];
		if (still.t <= last.t) continue;
		const box = nearestSubject(last, still);
		if (box) out.push({ t: still.t, box });
	}
	for (let i = stills.length - 1; i >= 0; i--) {
		const first = out[0];
		if (stills[i].t >= first.t) continue;
		const box = nearestSubject(first, stills[i]);
		if (box) out.unshift({ t: stills[i].t, box });
	}
	return out;
}

/** Where a path is at a time; it holds at its ends. */
export function boxOnPath(path: readonly PathPoint[], t: number): DetailBox | null {
	if (path.length === 0) return null;
	if (t <= path[0].t) return path[0].box;
	for (let i = 1; i < path.length; i++) {
		if (t <= path[i].t) {
			const a = path[i - 1];
			const b = path[i];
			return lerpBox(a.box, b.box, (t - a.t) / (b.t - a.t));
		}
	}
	return path[path.length - 1].box;
}
