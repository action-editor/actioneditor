/**
 * The collage drawn in WebAssembly (Photon, @cf-wasm/photon): the engine for
 * Cloudflare Workers, where sharp's native module cannot load. It also runs
 * on Node, which is how test/collage-compose.test.ts checks it against sharp.
 *
 * Photon decodes JPEG, PNG, WebP and GIF (a still's formats; sharp also reads
 * AVIF, TIFF and SVG, which fail here with "Could not read still"), resamples
 * with Lanczos3 as sharp does by default, and encodes the JPEG. The layout
 * (the grey square, each still fitted in its cell and centred) is done here on
 * the raw pixels, so it is the same arithmetic on every runtime.
 *
 * A picture is held decoded (4 bytes a pixel) while it is fitted, one at a
 * time; the collage itself is `size * size * 4` bytes.
 */

import {
	COLLAGE_FILL,
	COLLAGE_JPEG_QUALITY,
	type CollageLayout,
	containInCell,
} from "@/lib/ai-content/collage-compose";

export async function composeCollageWasm(stills: Uint8Array[], layout: CollageLayout): Promise<Uint8Array> {
	// The package picks its build by runtime: the .wasm file as a module on
	// Workers, the same bytes inlined on Node.
	const { PhotonImage, SamplingFilter, resize } = await import("@cf-wasm/photon");
	const { size, cellW, cellH } = layout;
	const canvas = new Uint8Array(size * size * 4);
	for (let p = 0; p < canvas.length; p += 4) {
		canvas[p] = COLLAGE_FILL.r;
		canvas[p + 1] = COLLAGE_FILL.g;
		canvas[p + 2] = COLLAGE_FILL.b;
		canvas[p + 3] = 255;
	}
	for (let i = 0; i < stills.length; i++) {
		let source: InstanceType<typeof PhotonImage>;
		try {
			source = PhotonImage.new_from_byteslice(stills[i]);
		} catch (err) {
			throw new Error(`Could not read still ${i + 1}`, { cause: err });
		}
		let pixels: Uint8Array;
		let fit: ReturnType<typeof containInCell>;
		try {
			fit = containInCell(source.get_width(), source.get_height(), cellW, cellH);
			const fitted = resize(source, fit.width, fit.height, SamplingFilter.Lanczos3);
			try {
				pixels = fitted.get_raw_pixels();
			} finally {
				fitted.free();
			}
		} finally {
			source.free();
		}
		const left = layout.cells[i].left + fit.left;
		const top = layout.cells[i].top + fit.top;
		for (let y = 0; y < fit.height; y++) {
			let from = y * fit.width * 4;
			let to = ((top + y) * size + left) * 4;
			for (let x = 0; x < fit.width; x++, from += 4, to += 4) {
				// A JPEG has no transparency: sharp writes a see-through pixel
				// as its colour over black, and so does this.
				const alpha = pixels[from + 3];
				if (alpha === 255) {
					canvas[to] = pixels[from];
					canvas[to + 1] = pixels[from + 1];
					canvas[to + 2] = pixels[from + 2];
				} else {
					canvas[to] = Math.round((pixels[from] * alpha) / 255);
					canvas[to + 1] = Math.round((pixels[from + 1] * alpha) / 255);
					canvas[to + 2] = Math.round((pixels[from + 2] * alpha) / 255);
				}
			}
		}
	}
	const picture = new PhotonImage(canvas, size, size);
	try {
		return picture.get_bytes_jpeg(COLLAGE_JPEG_QUALITY);
	} finally {
		picture.free();
	}
}
