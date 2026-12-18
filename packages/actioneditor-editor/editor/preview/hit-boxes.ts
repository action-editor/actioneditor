/**
 * The size a title or graphic takes on the canvas, for the preview's selection
 * box and its click test. Both read these, so a click lands on what the box
 * would be drawn around.
 */

/** Shapes, SVGs and stickers render at this many canvas pixels and are scaled from there. */
export const GRAPHIC_BASE_PX = 200;

/**
 * Lottie and clip-kind clips (and a 3D scene's viewport) are drawn as a share
 * of the frame instead: scale 1 is the whole canvas (viewportRect).
 */
export function isFrameSizedGraphic(clip: { type?: string } | null | undefined): boolean {
	return clip?.type === "lottie" || clip?.type === "plugin";
}

/** A click target is never smaller than this share of the canvas's shorter edge. */
const MIN_HIT_SHARE = 0.03;

export interface HitBox {
	/** Centre and size as fractions of the canvas. */
	cx: number;
	cy: number;
	width: number;
	height: number;
}

type Placed = { position: { x: number; y: number }; scale: { x: number; y: number } };

/** A title's size in canvas pixels before its scale, estimated from its text and font. */
export function estimateTextSize(
	text: string,
	style: { fontSize: number; lineHeight: number; paragraphSpacing?: number },
): { width: number; height: number } {
	const lines = text.split("\n");
	return {
		width: style.fontSize * Math.max(...lines.map((l) => l.length)) * 0.6,
		height: lines.length * style.fontSize * style.lineHeight + (lines.length - 1) * (style.paragraphSpacing ?? 0),
	};
}

function hitBox(base: { width: number; height: number }, t: Placed, canvas: { width: number; height: number }): HitBox {
	const floor = MIN_HIT_SHARE * Math.min(canvas.width, canvas.height);
	return {
		cx: t.position.x,
		cy: t.position.y,
		width: Math.max(floor, base.width * Math.abs(t.scale.x)) / canvas.width,
		height: Math.max(floor, base.height * Math.abs(t.scale.y)) / canvas.height,
	};
}

/**
 * Where a graphic is, from its transform (position in canvas fractions). A
 * frame-sized one (Lottie, a clip kind) spans its scale of the canvas.
 */
export function graphicHitBox(t: Placed, canvas: { width: number; height: number }, frameSized = false): HitBox {
	return hitBox(frameSized ? canvas : { width: GRAPHIC_BASE_PX, height: GRAPHIC_BASE_PX }, t, canvas);
}

/** Where a title is, from its text, font and transform. */
export function textHitBox(
	text: string,
	style: { fontSize: number; lineHeight: number },
	t: Placed,
	canvas: { width: number; height: number },
): HitBox {
	return hitBox(estimateTextSize(text, style), t, canvas);
}

export function pointInHitBox(box: HitBox, x: number, y: number): boolean {
	return Math.abs(x - box.cx) <= box.width / 2 && Math.abs(y - box.cy) <= box.height / 2;
}
