/**
 * Preview-side unpacking of an alpha-packed frame.
 *
 * The export has its own copy of this inside the video engine, sized to its own
 * decode surface; both defer to `alpha-matte` in core for the layout so there is
 * one definition of what "packed" means. See that module for why any of this
 * exists.
 */

import {
	looksPacked,
	unpackAlphaMatte,
	unpackedMatteSize,
} from "@actioneditor/core";

let scratch: OffscreenCanvas | HTMLCanvasElement | null = null;
let scratchCtx:
	| OffscreenCanvasRenderingContext2D
	| CanvasRenderingContext2D
	| null = null;

function ensureScratch(width: number, height: number) {
	if (!scratch || scratch.width !== width || scratch.height !== height) {
		scratch =
			typeof OffscreenCanvas !== "undefined"
				? new OffscreenCanvas(width, height)
				: document.createElement("canvas");
		scratch.width = width;
		scratch.height = height;
		scratchCtx = scratch.getContext("2d", {
			willReadFrequently: true,
		}) as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
	}
	return scratchCtx;
}

/**
 * Split a decoded colour-over-matte frame into one transparent frame.
 *
 * Returns null when the source is not shaped like a packed frame, so the caller
 * can fall back to drawing it opaque — a visible presenter on a rectangle beats
 * no presenter at all.
 */
export async function unpackAlphaMatteFrame(
	source: HTMLVideoElement | ImageBitmap,
): Promise<ImageBitmap | null> {
	const packedWidth =
		source instanceof HTMLVideoElement ? source.videoWidth : source.width;
	const packedHeight =
		source instanceof HTMLVideoElement ? source.videoHeight : source.height;
	if (!looksPacked(packedWidth, packedHeight)) return null;

	const { width, height } = unpackedMatteSize(packedWidth, packedHeight);
	const ctx = ensureScratch(packedWidth, packedHeight);
	if (!ctx) return null;

	// Unscaled and unsmoothed: any resampling bleeds the matte into the colour
	// across the seam between the two halves.
	ctx.imageSmoothingEnabled = false;
	ctx.clearRect(0, 0, packedWidth, packedHeight);
	ctx.drawImage(source, 0, 0);
	const packed = ctx.getImageData(0, 0, packedWidth, packedHeight);
	const straight = new ImageData(width, height);
	straight.data.set(unpackAlphaMatte(packed.data, width, height));
	return createImageBitmap(straight);
}
