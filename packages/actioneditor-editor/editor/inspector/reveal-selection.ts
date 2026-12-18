/**
 * Where the Inspector scrolls when a clip is selected.
 *
 * The project's own sections (Media Library, Motion graphics, Record, Cloud
 * Sources, My Library) sit above everything about the selection, so with a
 * full library a selected clip's sections start below the panel's fold: a
 * selected audio clip's "Turn into AI voiceover" button sat under the panel's
 * bottom edge. Nothing covers the Inspector (the timeline is a lower layer and
 * every panel clips its own content), but a click aimed at that button's spot
 * on the page landed on the timeline under it, on whatever clip was there.
 *
 * Selecting a clip now scrolls the Inspector itself, and nothing else, until
 * the selection's first block is at its top; only when that block is out of
 * sight below, so a person already reading the clip's sections is not moved.
 *
 * Pure: `test/editor-interaction-fixes.test.ts` runs it without a DOM.
 */

/** Space kept above the block once it is scrolled to. */
export const REVEAL_TOP_GAP_PX = 12;

/** How much of the block must show at the bottom to count as in sight. */
export const REVEAL_MIN_VISIBLE_PX = 64;

/**
 * The scrollTop that brings the block into sight, or null to stay put.
 * `blockTop` is the block's top within the panel's scrolled content.
 */
export function revealSelectionScrollTop(input: {
	blockTop: number;
	scrollTop: number;
	clientHeight: number;
	scrollHeight: number;
}): number | null {
	const { blockTop, scrollTop, clientHeight, scrollHeight } = input;
	const visibleBottom = scrollTop + clientHeight;
	if (blockTop + REVEAL_MIN_VISIBLE_PX <= visibleBottom) return null;
	const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
	const target = Math.min(maxScrollTop, Math.max(0, blockTop - REVEAL_TOP_GAP_PX));
	return target > scrollTop ? target : null;
}
