/**
 * Bake-side half of the transparency-through-an-opaque-codec trick.
 *
 * `MediaRecorder` is the only encoder that can consume a canvas stream in the
 * browser, and it writes opaque WebM. So the presenter bakes record a canvas
 * twice as tall as the presenter: colour on top, alpha as grey below. The core
 * `alpha-matte` module owns the layout and the unpacking; this owns the recording
 * surface, because it needs the DOM.
 */

import {
	ALPHA_MATTE_PACKING,
	packAlphaMatte,
	packedMatteSize,
} from "@actioneditor/core";

export { ALPHA_MATTE_PACKING };

export interface MattePacker {
	/** The canvas to record. Twice the presenter's height. */
	readonly canvas: HTMLCanvasElement;
	/**
	 * Read the presenter's current frame and write it into the recording canvas.
	 * Call once per frame, after drawing the presenter.
	 */
	pack(source: CanvasImageSource): void;
	dispose(): void;
}

/**
 * Build a recording surface that carries `width`x`height` frames with their
 * alpha. Returns null when a 2D context cannot be had, so the caller can fall
 * back to the opaque-card bake rather than record nothing.
 */
export function createMattePacker(
	width: number,
	height: number,
): MattePacker | null {
	if (typeof document === "undefined") return null;

	// The presenter is drawn here first, so its straight (un-premultiplied) colour
	// can be read back with getImageData. Reading it out of the packed canvas
	// instead would mean reading colour that has already been flattened.
	const scratch = document.createElement("canvas");
	scratch.width = width;
	scratch.height = height;
	const scratchCtx = scratch.getContext("2d", { willReadFrequently: true });

	const packedSize = packedMatteSize(width, height);
	const canvas = document.createElement("canvas");
	canvas.width = packedSize.width;
	canvas.height = packedSize.height;
	const ctx = canvas.getContext("2d");
	if (!scratchCtx || !ctx) return null;

	const packedFrame = new ImageData(packedSize.width, packedSize.height);

	return {
		canvas,
		pack(source: CanvasImageSource) {
			scratchCtx.clearRect(0, 0, width, height);
			scratchCtx.drawImage(source, 0, 0, width, height);
			const frame = scratchCtx.getImageData(0, 0, width, height);
			packedFrame.data.set(packAlphaMatte(frame.data, width, height));
			ctx.putImageData(packedFrame, 0, 0);
		},
		dispose() {
			scratch.width = 0;
			scratch.height = 0;
			canvas.width = 0;
			canvas.height = 0;
		},
	};
}
