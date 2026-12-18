/**
 * A box in a corner of the canvas, for a logo or watermark placed by zone.
 *
 * ShotStack's `topRight` and `bottomLeft` anchors put an asset in the corner,
 * but this app's reader matches `left` and `right` in lowercase only, so a clip
 * authored that way loaded at the top or bottom centre. A zone (`openreelZone`
 * on the clip, `fitBox` on the transform) places the picture without knowing
 * its size: the engine fits it into the box, whatever its aspect.
 */

export type Corner = "topLeft" | "topRight" | "bottomLeft" | "bottomRight";

export interface CornerZone {
	x: number;
	y: number;
	w: number;
	h: number;
}

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;

/**
 * @param side  The box's side as a fraction of the canvas's shorter edge, so the
 *              box is square in pixels on any ratio.
 * @param inset The gap from each canvas edge, as a fraction of that axis.
 */
export function cornerZone(
	corner: Corner,
	canvas: { width: number; height: number },
	side: number,
	inset: number,
): CornerZone {
	const width = canvas.width || 1080;
	const height = canvas.height || 1920;
	const px = side * Math.min(width, height);
	const w = px / width;
	const h = px / height;
	const x = corner.endsWith("Right") ? 1 - inset - w : inset;
	const y = corner.startsWith("bottom") ? 1 - inset - h : inset;
	return { x: round4(x), y: round4(y), w: round4(w), h: round4(h) };
}
