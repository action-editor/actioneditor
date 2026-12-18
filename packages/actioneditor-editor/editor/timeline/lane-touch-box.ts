/**
 * Box selection on the lanes by a finger.
 *
 * A mouse drags a box from any empty spot on the lanes. A finger's drag there
 * scrolls the lanes, which it must keep doing, so a finger draws a box only
 * after it has been held still for LONG_PRESS_MS on an empty spot. From then
 * on the finger sizes the box and nothing scrolls, until it comes up.
 *
 * Touch events, not pointer events: once the browser starts a scroll it takes
 * the pointer away (pointercancel), and only a touchmove that is not passive
 * can keep a held finger from scrolling.
 *
 * `test/editor-interaction-fixes.test.ts` drives this with a stand-in element.
 */

import { type ClientPoint, LONG_PRESS_MS, TOUCH_PAN_SLOP_PX } from "./forward-scroll";

export interface LaneBoxHandlers {
	/** May a hold that starts on `target` draw a box (an empty spot, not a clip)? */
	canStart: (target: EventTarget | null) => boolean;
	/** The hold time passed with the finger still: the box starts here. */
	onStart: (point: ClientPoint) => void;
	onMove: (point: ClientPoint) => void;
	/** The finger came up, or the browser took the touch away. */
	onEnd: () => void;
}

type TouchLike = { identifier: number; clientX: number; clientY: number };
type TouchEventLike = {
	touches: ArrayLike<TouchLike>;
	changedTouches: ArrayLike<TouchLike>;
	target: EventTarget | null;
	cancelable?: boolean;
	preventDefault: () => void;
};

/** Wire the hold-then-drag box to `lanes`. Returns the cleanup. */
export function holdToBoxSelect(lanes: HTMLElement, handlers: LaneBoxHandlers): () => void {
	let press: {
		id: number;
		startX: number;
		startY: number;
		x: number;
		y: number;
		drawing: boolean;
		timer: ReturnType<typeof setTimeout> | null;
	} | null = null;
	let swallowClick = false;

	const stopTimer = () => {
		if (press?.timer != null) {
			clearTimeout(press.timer);
			press.timer = null;
		}
	};
	const find = (list: ArrayLike<TouchLike>, id: number): TouchLike | null => {
		for (let i = 0; i < list.length; i++) if (list[i].identifier === id) return list[i];
		return null;
	};
	const finish = () => {
		const drawing = press?.drawing ?? false;
		stopTimer();
		press = null;
		if (!drawing) return;
		handlers.onEnd();
		swallowClick = true;
		setTimeout(() => {
			swallowClick = false;
		}, 0);
	};

	const onTouchStart = (event: Event) => {
		const e = event as unknown as TouchEventLike;
		// A second finger ends a hold: that is a pinch or a two-finger scroll.
		if (e.touches.length !== 1) {
			finish();
			return;
		}
		if (!handlers.canStart(e.target)) return;
		const t = e.touches[0];
		const mine: NonNullable<typeof press> = {
			id: t.identifier,
			startX: t.clientX,
			startY: t.clientY,
			x: t.clientX,
			y: t.clientY,
			drawing: false,
			timer: null,
		};
		press = mine;
		mine.timer = setTimeout(() => {
			mine.timer = null;
			if (press !== mine) return;
			mine.drawing = true;
			handlers.onStart({ x: mine.x, y: mine.y });
		}, LONG_PRESS_MS);
	};
	const onTouchMove = (event: Event) => {
		const e = event as unknown as TouchEventLike;
		if (!press) return;
		const t = find(e.touches, press.id);
		if (!t) return;
		if (press.drawing) {
			if (e.cancelable !== false) e.preventDefault();
			press.x = t.clientX;
			press.y = t.clientY;
			handlers.onMove({ x: t.clientX, y: t.clientY });
			return;
		}
		// Moved before the hold time: an ordinary scroll, left to the browser.
		if (Math.hypot(t.clientX - press.startX, t.clientY - press.startY) >= TOUCH_PAN_SLOP_PX) {
			stopTimer();
			press = null;
		}
	};
	const onTouchEnd = (event: Event) => {
		const e = event as unknown as TouchEventLike;
		if (!press || !find(e.changedTouches, press.id)) return;
		finish();
	};
	// A long press also asks for the browser's menu; not while a box is drawn.
	const onContextMenu = (e: Event) => {
		if (press?.drawing) e.preventDefault();
	};
	const onClickCapture = (e: Event) => {
		if (!swallowClick) return;
		swallowClick = false;
		e.preventDefault();
		e.stopPropagation();
	};

	lanes.addEventListener("touchstart", onTouchStart, { passive: true });
	lanes.addEventListener("touchmove", onTouchMove, { passive: false });
	lanes.addEventListener("touchend", onTouchEnd);
	lanes.addEventListener("touchcancel", onTouchEnd);
	lanes.addEventListener("contextmenu", onContextMenu);
	lanes.addEventListener("click", onClickCapture, true);
	return () => {
		stopTimer();
		press = null;
		lanes.removeEventListener("touchstart", onTouchStart);
		lanes.removeEventListener("touchmove", onTouchMove);
		lanes.removeEventListener("touchend", onTouchEnd);
		lanes.removeEventListener("touchcancel", onTouchEnd);
		lanes.removeEventListener("contextmenu", onContextMenu);
		lanes.removeEventListener("click", onClickCapture, true);
	};
}
