/** Column/row size helpers for the local sheet grid. */

export const DEFAULT_COL_W = 96;
export const DEFAULT_ROW_H = 28;
export const HEADER_W = 48;

export function colWidth(
	widths: Record<number, number> | undefined,
	col: number,
): number {
	const w = widths?.[col];
	return typeof w === "number" && w > 24 ? w : DEFAULT_COL_W;
}

export function rowHeight(
	heights: Record<number, number> | undefined,
	row: number,
): number {
	const h = heights?.[row];
	return typeof h === "number" && h > 16 ? h : DEFAULT_ROW_H;
}

/** Prefix sums: offsets[i] = pixel start of item i; offsets[count] = total. */
export function buildOffsets(
	count: number,
	sizeAt: (index: number) => number,
): number[] {
	const offsets = new Array(count + 1);
	offsets[0] = 0;
	for (let i = 0; i < count; i++) {
		offsets[i + 1] = offsets[i]! + sizeAt(i);
	}
	return offsets;
}

/** Largest index with offsets[index] <= scroll (clamped). */
export function indexAtOffset(offsets: number[], scroll: number): number {
	if (offsets.length <= 1) return 0;
	let lo = 0;
	let hi = offsets.length - 2;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (offsets[mid]! <= scroll) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

export function visibleRangeForOffsets(
	offsets: number[],
	scroll: number,
	viewSize: number,
	overscan = 3,
): { start: number; end: number } {
	const count = Math.max(0, offsets.length - 1);
	if (count === 0) return { start: 0, end: -1 };
	const start = Math.max(0, indexAtOffset(offsets, scroll) - overscan);
	const endPx = scroll + Math.max(0, viewSize);
	let end = start;
	while (end < count - 1 && offsets[end]! < endPx) end++;
	end = Math.min(count - 1, end + overscan);
	return { start, end };
}

/**
 * Body rows to mount while scrolling. When freezeFirstRow is on, row 0 is
 * rendered separately as a pinned band, so it is excluded here.
 */
export function scrollingBodyRows(
	range: { start: number; end: number },
	freezeFirstRow: boolean,
): number[] {
	const out: number[] = [];
	const min = freezeFirstRow ? 1 : 0;
	for (let r = Math.max(min, range.start); r <= range.end; r++) {
		if (r >= min) out.push(r);
	}
	return out;
}
