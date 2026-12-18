/**
 * Where a text clip is saved, and where the editor holds it.
 *
 * A saved position is the centre of the clip's box, relative to the canvas centre
 * (-0.5..0.5). The live position is what the text renderer draws from: the canvas
 * fraction (0..1) of the aligned edge, so left-aligned text in a box holds the
 * box's left edge and right-aligned text its right edge.
 *
 * These two are inverses and must stay that way. Loading applied the half-width
 * shift and saving did not undo it, so left-aligned text moved left by half its
 * box on every open and save, with no edit, until it left the frame.
 */

type Point = { x: number; y: number };

export type TextClipBox = {
	textAlign?: string;
	maxWidth?: number;
	canvasWidth: number;
};

/** From the box's centre to its aligned edge, as a fraction of canvas width. */
function alignedEdgeShift({ textAlign, maxWidth, canvasWidth }: TextClipBox): number {
	if (!maxWidth || !canvasWidth) return 0;
	if (textAlign === "left") return -maxWidth / (2 * canvasWidth);
	if (textAlign === "right") return maxWidth / (2 * canvasWidth);
	return 0;
}

export function textClipSavedToLive(saved: Partial<Point> | undefined, box: TextClipBox): Point {
	return {
		x: (saved?.x || 0) + 0.5 + alignedEdgeShift(box),
		y: (saved?.y || 0) + 0.5,
	};
}

export function textClipLiveToSaved(live: Point, box: TextClipBox): Point {
	return {
		x: live.x - 0.5 - alignedEdgeShift(box),
		y: live.y - 0.5,
	};
}
