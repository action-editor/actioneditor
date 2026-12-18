/**
 * Generate used to have two ratio lists: `reframe.targetRatios` (templates /
 * planner) and `exportRatios` (which of those actually rendered). That split
 * was confusing — the Aspect Ratios UI already says one video per selected
 * ratio — so `reframe.targetRatios` is now the only list.
 *
 * `exportRatios` stays as a write alias so existing MCP calls still work.
 */

/** True when a patch object itself carries the deprecated `exportRatios` key. */
export function patchIncludesExportRatios(
	patch: Record<string, unknown>,
): boolean {
	return Object.prototype.hasOwnProperty.call(patch, "exportRatios");
}

/**
 * If `incomingHasAlias` is true, copy `bulk.exportRatios` onto
 * `reframe.targetRatios` (and enable reframe) then drop the alias. Empty
 * `exportRatios` historically meant "all target ratios", so we only overwrite
 * when the list is non-empty.
 */
export function applyExportRatiosAliasToBulk(
	bulk: Record<string, unknown>,
	incomingHasAlias: boolean,
): Record<string, unknown> {
	if (!incomingHasAlias) return bulk;
	const raw = bulk.exportRatios;
	const ratios = Array.isArray(raw)
		? raw.map((x) => String(x).trim()).filter(Boolean)
		: [];
	const next = { ...bulk };
	delete next.exportRatios;
	if (ratios.length === 0) return next;
	const prevReframe =
		next.reframe && typeof next.reframe === "object"
			? (next.reframe as Record<string, unknown>)
			: {};
	next.reframe = { ...prevReframe, enabled: true, targetRatios: ratios };
	return next;
}
