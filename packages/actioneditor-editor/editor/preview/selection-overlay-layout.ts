/**
 * Where the preview's selection controls go, for a box of a given size on
 * screen.
 *
 * The controls were drawn at one size for every box: corner handles centred on
 * the corners, edge tabs centred on the edges, a 32px move badge in the middle
 * and the aspect lock 32px above, its label free to wrap to the box's width. A
 * title's box is small on screen: "New title" at 76px on a 1080x1920 frame
 * shown 150px wide is about 57 by 13 pixels, so the handles, the badge and the
 * lock (wrapped to two lines and grown down over the box) covered the text
 * they selected.
 *
 * A box with a side under COMPACT_BOX_PX keeps its outline and its four corner
 * handles, set wholly outside the box, and no move badge. Its edge handles are
 * slim bars, also outside the box, in the band the corners sit in and between
 * them, so one side can still be stretched on its own. An edge gets its bar
 * only when the space between its two corners is long enough to grab; a short
 * side keeps its corners alone. A box 57 by 13 gets bars above and below (to
 * stretch its height) but none at its sides, where 13 pixels between the
 * corners is too short to hold one. The box itself moves the clip at every
 * size (SelectionOverlay.tsx), so a small box loses no way to move it.
 *
 * A larger box keeps its handles and badge as before. At any size the lock
 * goes above the box, or below it when the frame cuts off the space above, and
 * is left off when neither fits: it never sits on the box or on a handle.
 *
 * Under a finger (`coarse`) every handle takes a press TOUCH_REACH_PX further
 * out, away from the box: what is drawn does not change, and no handle reaches
 * further onto the box than it did. Handles never overlap one another, under a
 * mouse or a finger.
 *
 * Pure: `test/editor-interaction-fixes.test.ts` runs it without a DOM.
 */

import type { HandlePosition } from "./types";

/** Under this many pixels on either side, a box is drawn compact. */
export const COMPACT_BOX_PX = 64;
/** The move badge is drawn only on a box this big on both sides. */
export const MOVE_BADGE_MIN_BOX_PX = 96;
/** The lock button's height on screen. */
export const LOCK_BUTTON_HEIGHT_PX = 22;
/** Space between the lock and the corner handles. */
export const LOCK_GAP_PX = 6;
/** Where the lock sat over a box of any size: its top 32px above the box. */
export const LOCK_ABOVE_PX = 32;
/** How much further out a handle takes a press under a finger. */
export const TOUCH_REACH_PX = 8;
/** A compact box's edge bar: how thick it is drawn. */
export const EDGE_BAR_PX = 6;
/** Space kept between an edge handle and the corner handles beside it. */
export const EDGE_GAP_PX = 2;
/** The shortest edge handle worth placing: under a mouse, under a finger. */
export const EDGE_MIN_PX = 12;
export const EDGE_MIN_TOUCH_PX = 24;

/** A rectangle in pixels from the box's top-left corner. */
export interface HandleRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

export interface PlacedHandle {
	handle: HandlePosition;
	/** Where the handle takes a press. */
	hit: HandleRect;
	/** What is drawn, inside `hit`. */
	mark: HandleRect;
	/** A square (corners, a larger box's edge tabs) or a compact box's slim bar. */
	shape: "square" | "bar";
}

export interface SelectionOverlayLayout {
	/** The box is small on screen: nothing is drawn on it but its outline. */
	compact: boolean;
	/**
	 * Where each corner handle's outer edges sit, in pixels from the box's
	 * edges (negative is outside): half the handle (centred on the corner), or
	 * the whole handle (outside it).
	 */
	cornerOffset: number;
	/** At least one edge handle is placed. */
	showEdgeHandles: boolean;
	showMoveBadge: boolean;
	/** The lock button's top, in pixels from the box's top; null leaves it off. */
	lockTop: number | null;
	/** Corners first (nw, ne, sw, se), then whichever edges fit (n, s, w, e). */
	handles: PlacedHandle[];
}

const rect = (
	left: number,
	top: number,
	width: number,
	height: number,
): HandleRect => ({ left, top, width, height });

export function selectionOverlayLayout(input: {
	/** The box, in pixels from the top of the frame that clips the controls. */
	box: { y: number; width: number; height: number };
	/** The height of that frame: a control past its edges would be cut off. */
	frameHeight: number;
	/** The corner handles' size in pixels. */
	handlePx: number;
	/** A larger box's edge tab length, and the longest a compact box's bar is drawn. */
	tabPx?: number;
	/** The pointer is a finger: handles take a press further out. */
	coarse?: boolean;
}): SelectionOverlayLayout {
	const { box, frameHeight, handlePx: c } = input;
	const tab = input.tabPx ?? Math.round(c * 1.5);
	const reach = input.coarse ? TOUCH_REACH_PX : 0;
	const W = box.width;
	const H = box.height;
	const shortSide = Math.min(W, H);
	const compact = shortSide < COMPACT_BOX_PX;
	// How far the drawn corner handles reach past the box's edges, and how far
	// they take a press.
	const overhang = compact ? c : c / 2;
	const reachOut = overhang + reach;

	const handles: PlacedHandle[] = [];
	const corner = (handle: HandlePosition, x: number, y: number) => {
		// `x`, `y`: the drawn square's top-left. The press area grows away from
		// the box: left for a west corner, up for a north one.
		const west = handle === "nw" || handle === "sw";
		const north = handle === "nw" || handle === "ne";
		handles.push({
			handle,
			mark: rect(x, y, c, c),
			hit: rect(west ? x - reach : x, north ? y - reach : y, c + reach, c + reach),
			shape: "square",
		});
	};

	if (compact) {
		corner("nw", -c, -c);
		corner("ne", W, -c);
		corner("sw", -c, H);
		corner("se", W, H);

		// Slim bars in the corners' band, between the corners, when that space
		// is long enough to grab.
		const edgeMin = input.coarse ? EDGE_MIN_TOUCH_PX : EDGE_MIN_PX;
		const across = W - 2 * EDGE_GAP_PX;
		if (across >= edgeMin) {
			const length = Math.min(tab, across);
			const barLeft = (W - length) / 2;
			const barTop = -c / 2 - EDGE_BAR_PX / 2;
			handles.push({
				handle: "n",
				hit: rect(EDGE_GAP_PX, -reachOut, across, reachOut),
				mark: rect(barLeft, barTop, length, EDGE_BAR_PX),
				shape: "bar",
			});
			handles.push({
				handle: "s",
				hit: rect(EDGE_GAP_PX, H, across, reachOut),
				mark: rect(barLeft, H + c / 2 - EDGE_BAR_PX / 2, length, EDGE_BAR_PX),
				shape: "bar",
			});
		}
		const down = H - 2 * EDGE_GAP_PX;
		if (down >= edgeMin) {
			const length = Math.min(tab, down);
			const barTop = (H - length) / 2;
			handles.push({
				handle: "w",
				hit: rect(-reachOut, EDGE_GAP_PX, reachOut, down),
				mark: rect(-c / 2 - EDGE_BAR_PX / 2, barTop, EDGE_BAR_PX, length),
				shape: "bar",
			});
			handles.push({
				handle: "e",
				hit: rect(W, EDGE_GAP_PX, reachOut, down),
				mark: rect(W + c / 2 - EDGE_BAR_PX / 2, barTop, EDGE_BAR_PX, length),
				shape: "bar",
			});
		}
	} else {
		// As before: corners centred on the corners, tabs on the middle of each
		// edge. A finger's extra reach goes outward only.
		corner("nw", -c / 2, -c / 2);
		corner("ne", W - c / 2, -c / 2);
		corner("sw", -c / 2, H - c / 2);
		corner("se", W - c / 2, H - c / 2);
		const tabLeft = W / 2 - tab / 2;
		const tabTop = H / 2 - tab / 2;
		handles.push({
			handle: "n",
			mark: rect(tabLeft, -c / 2, tab, c),
			hit: rect(tabLeft, -c / 2 - reach, tab, c + reach),
			shape: "square",
		});
		handles.push({
			handle: "s",
			mark: rect(tabLeft, H - c / 2, tab, c),
			hit: rect(tabLeft, H - c / 2, tab, c + reach),
			shape: "square",
		});
		handles.push({
			handle: "w",
			mark: rect(-c / 2, tabTop, c, tab),
			hit: rect(-c / 2 - reach, tabTop, c + reach, tab),
			shape: "square",
		});
		handles.push({
			handle: "e",
			mark: rect(W - c / 2, tabTop, c, tab),
			hit: rect(W - c / 2, tabTop, c + reach, tab),
			shape: "square",
		});
	}

	// The lock, clear of the handles' press areas.
	const above = compact
		? -(reachOut + LOCK_GAP_PX + LOCK_BUTTON_HEIGHT_PX)
		: -(LOCK_ABOVE_PX + reach);
	const below = H + reachOut + LOCK_GAP_PX;
	let lockTop: number | null = null;
	if (box.y + above >= 0) lockTop = above;
	else if (box.y + below + LOCK_BUTTON_HEIGHT_PX <= frameHeight) lockTop = below;

	return {
		compact,
		cornerOffset: -overhang,
		showEdgeHandles: handles.some((h) => h.handle.length === 1),
		showMoveBadge: !compact && shortSide >= MOVE_BADGE_MIN_BOX_PX,
		lockTop,
		handles,
	};
}

/** Whether two rectangles share any area (touching edges do not count). */
export function rectsOverlap(a: HandleRect, b: HandleRect): boolean {
	return (
		a.left < b.left + b.width &&
		b.left < a.left + a.width &&
		a.top < b.top + b.height &&
		b.top < a.top + a.height
	);
}
