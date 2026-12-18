/** Shared windowing math for the virtualized sheet grid. */

export function visibleWindow(
	scroll: number,
	viewSize: number,
	itemSize: number,
	count: number,
	overscan = 5,
): { start: number; end: number; length: number } {
	if (count <= 0 || itemSize <= 0) return { start: 0, end: -1, length: 0 };
	const start = Math.max(0, Math.floor(scroll / itemSize) - overscan);
	const end = Math.min(
		count - 1,
		Math.ceil((scroll + Math.max(0, viewSize)) / itemSize) + overscan,
	);
	return { start, end, length: Math.max(0, end - start + 1) };
}
