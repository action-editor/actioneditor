/**
 * The collage drawn by sharp (libvips, a native module): Node only.
 * Reached through composeCollageJpeg (lib/ai-content/collage-compose.ts),
 * which imports this file only when sharp is the engine, so a server that
 * cannot load a native module never asks for it.
 */

import { COLLAGE_FILL, COLLAGE_JPEG_QUALITY, type CollageLayout } from "@/lib/ai-content/collage-compose";

export async function composeCollageSharp(stills: Uint8Array[], layout: CollageLayout): Promise<Uint8Array> {
	const sharpMod = await import("sharp");
	const sharp = sharpMod.default;
	const composites: Array<{ input: Buffer; left: number; top: number }> = [];
	for (let i = 0; i < stills.length; i++) {
		const fitted = await sharp(stills[i])
			.resize(layout.cellW, layout.cellH, { fit: "contain", background: COLLAGE_FILL })
			.jpeg()
			.toBuffer();
		composites.push({ input: fitted, left: layout.cells[i].left, top: layout.cells[i].top });
	}
	const jpeg = await sharp({
		create: { width: layout.size, height: layout.size, channels: 3, background: COLLAGE_FILL },
	})
		.composite(composites)
		.jpeg({ quality: COLLAGE_JPEG_QUALITY })
		.toBuffer();
	return new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
}
