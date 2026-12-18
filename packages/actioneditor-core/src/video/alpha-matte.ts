/**
 * Carrying transparency through a codec that has none.
 *
 * A presenter overlay is generated transparent — a WebGL avatar on a cleared
 * buffer, or a matted PNG body — but the only encoder available in the browser
 * for a canvas stream is `MediaRecorder`, and it writes opaque WebM. The alpha
 * was therefore thrown away at bake time, and the editor compensated by painting
 * the presenter onto a solid colour card. That card is visible in the export as a
 * rectangle behind the presenter, which is the bug: the presenter is supposed to
 * sit *over* the footage.
 *
 * So the alpha travels as pixels instead of as an alpha channel. Each baked frame
 * is stacked: the top half is the colour, the bottom half is the alpha repeated
 * across R, G and B. Any codec can carry that, because it is just an opaque image
 * twice as tall. Whatever decodes it splits it back apart.
 *
 * The colour half stores *straight* (un-premultiplied) colour, taken from
 * `getImageData`, rather than the presenter composited over black. Compositing
 * over black and dividing back out loses precision exactly where it shows —
 * the soft edge of a hairline — so the division is avoided entirely.
 */

/**
 * Marker recorded on media that carries its transparency this way. Absent for
 * ordinary footage, which must keep decoding down the normal path.
 */
export const ALPHA_MATTE_PACKING = "vertical-matte";

export type AlphaPacking = typeof ALPHA_MATTE_PACKING;

/** The encoded size needed to carry a `width`x`height` frame with its alpha. */
export function packedMatteSize(
	width: number,
	height: number,
): { width: number; height: number } {
	return { width, height: height * 2 };
}

/** The presenter size carried by an encoded frame of this size. */
export function unpackedMatteSize(
	packedWidth: number,
	packedHeight: number,
): { width: number; height: number } {
	return { width: packedWidth, height: Math.floor(packedHeight / 2) };
}

/**
 * Stack a straight-alpha RGBA frame into colour-over-matte.
 *
 * @param rgba - Straight (un-premultiplied) RGBA, `width * height * 4` bytes, as
 *   `getImageData` returns.
 * @returns Opaque RGBA of `width` x `height * 2`.
 */
export function packAlphaMatte(
	rgba: Uint8ClampedArray,
	width: number,
	height: number,
): Uint8ClampedArray {
	const pixels = width * height;
	if (rgba.length < pixels * 4) {
		throw new Error(
			`packAlphaMatte: expected ${pixels * 4} bytes for ${width}x${height}, got ${rgba.length}`,
		);
	}
	const out = new Uint8ClampedArray(pixels * 8);
	const matteStart = pixels * 4;
	for (let i = 0; i < pixels; i++) {
		const s = i * 4;
		const d = s;
		out[d] = rgba[s];
		out[d + 1] = rgba[s + 1];
		out[d + 2] = rgba[s + 2];
		// Both halves are opaque: an encoder that drops alpha must not be able to
		// drop anything that matters.
		out[d + 3] = 255;

		const alpha = rgba[s + 3];
		const m = matteStart + s;
		out[m] = alpha;
		out[m + 1] = alpha;
		out[m + 2] = alpha;
		out[m + 3] = 255;
	}
	return out;
}

/**
 * Split colour-over-matte back into one straight-alpha RGBA frame.
 *
 * @param packed - Decoded RGBA of `width` x `height * 2`.
 * @returns Straight RGBA, `width * height * 4` bytes.
 */
export function unpackAlphaMatte(
	packed: Uint8ClampedArray,
	width: number,
	height: number,
): Uint8ClampedArray {
	const pixels = width * height;
	if (packed.length < pixels * 8) {
		throw new Error(
			`unpackAlphaMatte: expected ${pixels * 8} bytes for a packed ${width}x${height} frame, got ${packed.length}`,
		);
	}
	const out = new Uint8ClampedArray(pixels * 4);
	const matteStart = pixels * 4;
	for (let i = 0; i < pixels; i++) {
		const s = i * 4;
		out[s] = packed[s];
		out[s + 1] = packed[s + 1];
		out[s + 2] = packed[s + 2];
		// Green carries the same value as red and blue, and survives 4:2:0 chroma
		// subsampling best of the three, so the matte is read from it.
		out[s + 3] = packed[matteStart + s + 1];
	}
	return out;
}

/**
 * True when a decoded frame's shape is consistent with the packing.
 *
 * Guards the case where media is flagged as packed but the file behind it is not
 * — an old bake, a hand-edited project — so the decoder can fall back to drawing
 * it opaque rather than slicing a normal frame in half.
 */
export function looksPacked(
	packedWidth: number,
	packedHeight: number,
	expected?: { width: number; height: number },
): boolean {
	if (packedWidth <= 0 || packedHeight <= 0) return false;
	if (packedHeight % 2 !== 0) return false;
	if (!expected) return true;
	return packedWidth === expected.width && packedHeight === expected.height * 2;
}
