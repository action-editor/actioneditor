/**
 * How a press on a timeline clip becomes a drag, for a mouse, a pen or a
 * finger.
 *
 * The clips listened for mouse events only. A phone (or a desktop browser
 * emulating one) sends no mousemove while a finger drags: the browser scrolls
 * the lanes instead, so a clip could be tapped but never moved, and a clip
 * added at the start of the timeline stayed there. The clips now follow
 * pointer events, which a mouse, a pen and a finger all send.
 *
 * A finger needs a rule a mouse does not: the same swipe either scrolls the
 * timeline or moves a clip. A swipe that starts on a clip that is not selected
 * scrolls, and a tap selects it; a selected clip is `touch-action: none`, so a
 * finger on it drags it (and its trim handles trim it). A mouse and a pen drag
 * any clip, as before.
 *
 * Pure: `test/editor-interaction-fixes.test.ts` runs it without a DOM.
 */

/** Movement before a press is a drag: a mouse is steadier than a finger. */
export const MOUSE_DRAG_THRESHOLD_PX = 5;
export const TOUCH_DRAG_THRESHOLD_PX = 8;

export function dragThreshold(pointerType: string): number {
	return pointerType === "touch"
		? TOUCH_DRAG_THRESHOLD_PX
		: MOUSE_DRAG_THRESHOLD_PX;
}

/**
 * Whether this press may drag or trim the clip. A mouse needs its main button;
 * a finger needs the clip already selected, or the browser scrolls the lanes
 * under it and cancels the press part way.
 */
export function pressCanDrag(
	e: { button: number; pointerType: string },
	clip: { selected: boolean; locked?: boolean },
): boolean {
	if (clip.locked) return false;
	if (e.button !== 0) return false;
	if (e.pointerType === "touch") return clip.selected;
	return true;
}

/** The clip's CSS touch-action: a selected clip belongs to the finger. */
export function clipTouchAction(selected: boolean): "none" | "auto" {
	return selected ? "none" : "auto";
}

/** True when the press has moved far enough to be a drag. */
export function passedDragThreshold(
	start: { x: number; y: number },
	now: { x: number; y: number },
	pointerType: string,
): boolean {
	return Math.hypot(now.x - start.x, now.y - start.y) >= dragThreshold(pointerType);
}
