/**
 * linking/spans.ts: how two stretches of time overlap.
 *
 * Every "are these the same moment" rule in the app is one of these three
 * numbers compared with a threshold; the threshold stays with the caller.
 * Times are in whatever unit the caller uses, as long as both spans agree.
 * No server imports.
 */

export interface Span {
	t0: number;
	t1: number;
}

/** How long the two spans run together; 0 when they do not meet. */
export function sharedLength(a: Span, b: Span): number {
	return Math.max(0, Math.min(a.t1, b.t1) - Math.max(a.t0, b.t0));
}

/** The shared time as a share of the shorter span: 1 when one lies inside the other. */
export function shareOfShorter(a: Span, b: Span): number {
	const shared = sharedLength(a, b);
	const shorter = Math.min(a.t1 - a.t0, b.t1 - b.t0);
	return shared > 0 && shorter > 0 ? shared / shorter : 0;
}

/** The shared time as a share of the longer span, so a long span does not match each short one inside it. */
export function shareOfLonger(a: Span, b: Span): number {
	const shared = sharedLength(a, b);
	const longer = Math.max(a.t1 - a.t0, b.t1 - b.t0);
	return longer > 0 ? shared / longer : 0;
}

/**
 * Spans that follow each other closely, as groups. `sorted` must be in start
 * order. A span joins the open group while it starts within `gap` of the
 * group's end (the latest end of anything in it); `touching` decides whether
 * starting exactly `gap` after still joins.
 */
export function clusterByGap<T extends Span>(
	sorted: readonly T[],
	gap: number,
	opts: { touching?: boolean } = {},
): T[][] {
	const groups: T[][] = [];
	let open: T[] | null = null;
	let end = 0;
	for (const item of sorted) {
		const joins = open !== null && (opts.touching ? item.t0 <= end + gap : item.t0 - end < gap);
		if (open && joins) {
			open.push(item);
			end = Math.max(end, item.t1);
			continue;
		}
		open = [item];
		end = item.t1;
		groups.push(open);
	}
	return groups;
}

/** `items` without the ones starting within `within` of the start of something in `taken`. */
export function notNear<T extends { t0: number }>(
	items: readonly T[],
	taken: readonly { t0: number }[],
	within = 1,
): T[] {
	return items.filter((item) => !taken.some((t) => Math.abs(t.t0 - item.t0) <= within));
}
