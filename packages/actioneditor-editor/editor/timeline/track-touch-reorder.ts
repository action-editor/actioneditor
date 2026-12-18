/**
 * Moving a track with a finger, in the track-name column.
 *
 * A mouse moves a track by dragging its header (HTML5 drag and drop), which a
 * finger cannot start; on the column a finger pans the lanes instead
 * (forward-scroll.ts). A finger now holds a track's header still for
 * LONG_PRESS_MS to pick the track up, drags it over another track and lets go
 * to move it there, as a drop on that header does. A hold let go without
 * moving opens the header's Rename / Delete menu, which a long press opened
 * before. A swipe still scrolls, and a tap still presses the header's
 * buttons: neither holds still long enough.
 *
 * `slotIndexAt` and the hold's bookkeeping are pure enough for
 * `test/editor-interaction-fixes.test.ts` to run without a DOM.
 */

import type { ClientPoint, ColumnHold } from "./forward-scroll";

/** Parts of a header a hold never picks the track up from: they take taps. */
const TAKES_TAPS = "button, input, textarea, select, a, [role='button']";

/**
 * The header a hold that starts on `target` picks up: the header box itself
 * or its name and icon, never one of its buttons or the rename field. Only a
 * header the mouse could drag too, so not while its name is being edited.
 */
export function trackHeaderHoldTarget(
	target: EventTarget | null,
): HTMLElement | null {
	const el = target as Element | null;
	if (!el || typeof el.closest !== "function") return null;
	if (el.closest(TAKES_TAPS)) return null;
	const header = el.closest<HTMLElement>("[data-track-header]");
	return header?.draggable ? header : null;
}

/**
 * Which of `slots` (listed top to bottom) `y` is over. Above the first it is
 * the first, below the last the last; -1 when there are none.
 */
export function slotIndexAt(
	slots: ReadonlyArray<{ top: number; bottom: number }>,
	y: number,
): number {
	for (let i = 0; i < slots.length; i++) {
		if (y < slots[i].bottom) return i;
	}
	return slots.length - 1;
}

/**
 * The hold that moves tracks in the names column. Each track's part of the
 * column (its header and any keyframe rows under it) carries
 * `data-track-slot={trackId}`; its header carries `data-track-header`.
 */
export function trackReorderHold(
	column: HTMLElement,
	on: {
		/** A track was picked up. */
		onPick: (trackId: string) => void;
		/** The finger is over this track's part of the column. */
		onOver: (trackId: string) => void;
		/** Let go over another track: move `trackId` to where `overId` is. */
		onDrop: (trackId: string, overId: string) => void;
		/** The pick-up is over, whatever came of it. */
		onEnd: () => void;
	},
): ColumnHold {
	let picked: { trackId: string; header: HTMLElement; at: ClientPoint } | null =
		null;
	const slotAt = (y: number): string | null => {
		const slots = Array.from(
			column.querySelectorAll<HTMLElement>("[data-track-slot]"),
		);
		const i = slotIndexAt(
			slots.map((slot) => slot.getBoundingClientRect()),
			y,
		);
		return i < 0 ? null : (slots[i].dataset.trackSlot ?? null);
	};
	return {
		holdTarget: trackHeaderHoldTarget,
		onLift: (header, point) => {
			const trackId = header.dataset.trackHeader;
			if (!trackId) return;
			picked = { trackId, header, at: point };
			on.onPick(trackId);
		},
		onLiftMove: (point) => {
			if (!picked) return;
			const over = slotAt(point.y);
			if (over) on.onOver(over);
		},
		onLiftEnd: (point, moved) => {
			const done = picked;
			picked = null;
			if (!done) return;
			on.onEnd();
			if (moved) {
				const over = slotAt(point.y);
				if (over && over !== done.trackId) on.onDrop(done.trackId, over);
				return;
			}
			// Let go where it was picked up: the header's menu, at that point.
			// The header's context menu (Radix) opens on contextmenu; the
			// header lets this one through, since no finger is down by then.
			setTimeout(() => {
				done.header.dispatchEvent(
					new MouseEvent("contextmenu", {
						bubbles: true,
						cancelable: true,
						clientX: done.at.x,
						clientY: done.at.y,
						button: 2,
					}),
				);
			}, 0);
		},
		onLiftCancel: () => {
			if (!picked) return;
			picked = null;
			on.onEnd();
		},
	};
}
