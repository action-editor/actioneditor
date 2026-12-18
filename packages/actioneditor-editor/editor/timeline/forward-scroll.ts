/**
 * Scrolling over the track-name column moves the lanes.
 *
 * The column is not a scroll box of its own: it is clipped and follows the
 * lanes' scrollTop with a transform. So a wheel, a trackpad swipe or a finger
 * drag over it scrolled nothing at all. The column now hands each of those to
 * the lanes, which scroll the column with them (Timeline.tsx).
 *
 * The arithmetic (wheelScrollDelta, scrollBoxBy) is pure:
 * `test/editor-interaction-fixes.test.ts` runs it without a DOM, and drives
 * the touch handling below with a stand-in column.
 */

/** A line of a line-mode wheel (Firefox on some mice), in pixels. */
export const WHEEL_LINE_PX = 16;

/** How far a finger moves before a touch on the column is a pan, not a tap. */
export const TOUCH_PAN_SLOP_PX = 6;

/** How long a finger holds still on a track header to pick the track up. */
export const LONG_PRESS_MS = 450;

/** A point on screen, in client pixels. */
export interface ClientPoint {
	x: number;
	y: number;
}

/**
 * A finger held still on part of the column picks it up (track-touch-reorder.ts
 * uses this to move a track). Until it has been held for LONG_PRESS_MS the
 * touch is an ordinary one: moving past the slop pans, a tap stays a tap.
 */
export interface ColumnHold {
	/** What a hold that starts on `target` would pick up, or null for none. */
	holdTarget: (target: EventTarget | null) => HTMLElement | null;
	/** The hold time passed with the finger still: `el` is picked up. */
	onLift: (el: HTMLElement, point: ClientPoint) => void;
	/** The finger moved while holding it. Nothing pans. */
	onLiftMove: (point: ClientPoint) => void;
	/**
	 * The finger came up. `moved`: it travelled past the slop after the
	 * pick-up, so this is a drop; otherwise it was a long press.
	 */
	onLiftEnd: (point: ClientPoint, moved: boolean) => void;
	/** The browser took the pointer away: put it back. */
	onLiftCancel: () => void;
}

/**
 * A wheel event's scroll in pixels, sideways and down. A mouse wheel turned
 * with Shift held scrolls sideways: Windows and Linux report that as deltaY,
 * where macOS already moves it to deltaX.
 */
export function wheelScrollDelta(
	e: { deltaX: number; deltaY: number; deltaMode: number; shiftKey: boolean },
	page: { width: number; height: number },
): { left: number; top: number } {
	const scale = (pageSize: number) =>
		e.deltaMode === 1 ? WHEEL_LINE_PX : e.deltaMode === 2 ? pageSize : 1;
	let left = e.deltaX * scale(page.width);
	let top = e.deltaY * scale(page.height);
	if (e.shiftKey && left === 0) {
		left = top;
		top = 0;
	}
	return { left, top };
}

/**
 * Scroll a box by a delta. True when it moved, so the event can be kept from
 * scrolling anything else; at an edge it is left to the page.
 */
export function scrollBoxBy(
	box: { scrollLeft: number; scrollTop: number },
	left: number,
	top: number,
): boolean {
	const beforeLeft = box.scrollLeft;
	const beforeTop = box.scrollTop;
	if (left) box.scrollLeft = beforeLeft + left;
	if (top) box.scrollTop = beforeTop + top;
	return box.scrollLeft !== beforeLeft || box.scrollTop !== beforeTop;
}

/**
 * Hand wheel and touch scrolling over `column` to `lanes`. Returns the cleanup.
 *
 * Wheel: a native listener, because React's onWheel is passive and could not
 * keep the page from scrolling too. Ctrl or Cmd with the wheel is zoom, and is
 * left alone.
 *
 * Touch: the column is `touch-action: none` (nothing native to scroll there),
 * and a finger that moves past the slop pans the lanes. A tap stays a tap, so
 * the header's buttons still work; the click after a pan is swallowed.
 *
 * Hold (optional): a finger that stays within the slop for LONG_PRESS_MS on
 * something `hold.holdTarget` accepts picks it up. From then on the finger
 * moves it instead of panning, until it comes up; the click after is
 * swallowed too.
 */
export function forwardScrollToLanes(
	column: HTMLElement,
	getLanes: () => HTMLElement | null,
	hold?: ColumnHold,
): () => void {
	const onWheel = (e: WheelEvent) => {
		if (e.ctrlKey || e.metaKey) return;
		const lanes = getLanes();
		if (!lanes) return;
		const { left, top } = wheelScrollDelta(e, {
			width: lanes.clientWidth,
			height: lanes.clientHeight,
		});
		if (scrollBoxBy(lanes, left, top)) e.preventDefault();
	};

	let pan: {
		id: number;
		x: number;
		y: number;
		startX: number;
		startY: number;
		moving: boolean;
		/** Picked up by a hold. */
		lifted: HTMLElement | null;
		/** Moved past the slop since the pick-up. */
		liftMoved: boolean;
		holdTimer: ReturnType<typeof setTimeout> | null;
	} | null = null;
	let swallowClick = false;
	// Global timers (window's in a page), so a test can drive them.
	const swallowNextClick = () => {
		swallowClick = true;
		setTimeout(() => {
			swallowClick = false;
		}, 0);
	};
	const stopHoldTimer = () => {
		if (pan?.holdTimer != null) {
			clearTimeout(pan.holdTimer);
			pan.holdTimer = null;
		}
	};
	const onPointerDown = (e: PointerEvent) => {
		if (e.pointerType !== "touch" || !e.isPrimary) return;
		stopHoldTimer();
		const press: NonNullable<typeof pan> = {
			id: e.pointerId,
			x: e.clientX,
			y: e.clientY,
			startX: e.clientX,
			startY: e.clientY,
			moving: false,
			lifted: null,
			liftMoved: false,
			holdTimer: null,
		};
		pan = press;
		const target = hold?.holdTarget(e.target) ?? null;
		if (hold && target) {
			press.holdTimer = setTimeout(() => {
				press.holdTimer = null;
				if (pan !== press || press.moving) return;
				press.lifted = target;
				hold.onLift(target, { x: press.x, y: press.y });
			}, LONG_PRESS_MS);
		}
	};
	const onPointerMove = (e: PointerEvent) => {
		if (!pan || e.pointerId !== pan.id) return;
		if (pan.lifted && hold) {
			if (
				!pan.liftMoved &&
				Math.hypot(e.clientX - pan.startX, e.clientY - pan.startY) >= TOUCH_PAN_SLOP_PX
			) {
				pan.liftMoved = true;
			}
			pan.x = e.clientX;
			pan.y = e.clientY;
			hold.onLiftMove({ x: e.clientX, y: e.clientY });
			return;
		}
		const dx = e.clientX - pan.x;
		const dy = e.clientY - pan.y;
		if (!pan.moving && Math.hypot(dx, dy) < TOUCH_PAN_SLOP_PX) return;
		pan.moving = true;
		stopHoldTimer();
		const lanes = getLanes();
		// The content follows the finger: a finger moving up scrolls down.
		if (lanes) scrollBoxBy(lanes, -dx, -dy);
		pan.x = e.clientX;
		pan.y = e.clientY;
	};
	const onPointerEnd = (e: PointerEvent) => {
		if (!pan || e.pointerId !== pan.id) return;
		stopHoldTimer();
		const { lifted, liftMoved, moving } = pan;
		pan = null;
		if (lifted && hold) {
			swallowNextClick();
			if (e.type === "pointercancel") hold.onLiftCancel();
			else hold.onLiftEnd({ x: e.clientX, y: e.clientY }, liftMoved);
			return;
		}
		if (moving) swallowNextClick();
	};
	const onClickCapture = (e: MouseEvent) => {
		if (!swallowClick) return;
		swallowClick = false;
		e.preventDefault();
		e.stopPropagation();
	};

	const previousTouchAction = column.style.touchAction;
	column.style.touchAction = "none";
	column.addEventListener("wheel", onWheel, { passive: false });
	column.addEventListener("pointerdown", onPointerDown);
	column.addEventListener("pointermove", onPointerMove);
	column.addEventListener("pointerup", onPointerEnd);
	column.addEventListener("pointercancel", onPointerEnd);
	column.addEventListener("click", onClickCapture, true);
	return () => {
		stopHoldTimer();
		column.style.touchAction = previousTouchAction;
		column.removeEventListener("wheel", onWheel);
		column.removeEventListener("pointerdown", onPointerDown);
		column.removeEventListener("pointermove", onPointerMove);
		column.removeEventListener("pointerup", onPointerEnd);
		column.removeEventListener("pointercancel", onPointerEnd);
		column.removeEventListener("click", onClickCapture, true);
	};
}
