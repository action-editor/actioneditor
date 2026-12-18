/**
 * The collage of stills as one square JPEG: where each still goes, and the
 * two engines that draw it.
 *
 * - "sharp" (lib/ai-content/collage-sharp.ts): the native library, on Node.
 * - "wasm" (lib/ai-content/collage-wasm.ts): Photon in WebAssembly, on
 *   Cloudflare Workers, which load no native module.
 *
 * Both draw the same picture: a `size` x `size` grey square, each still scaled
 * to fit inside its cell (never cropped, never stretched) and centred there.
 * The pixels differ slightly (two resamplers, two JPEG encoders); the size and
 * the layout do not. Each engine is imported only when it is the one used, so
 * a Workers bundle never loads sharp.
 */

import { type AiContentTileLayout, collageGrid } from "@/lib/ai-content/stills";
import { isWorkersRuntime } from "@/lib/build/runtime";

export const COLLAGE_GUTTER = 8;
export const COLLAGE_FILL = { r: 216, g: 216, b: 216 };
export const COLLAGE_JPEG_QUALITY = 92;

export type CollageEngine = "sharp" | "wasm";

/** A cell of the collage, in pixels from its top-left corner. */
export interface CollageCell {
	left: number;
	top: number;
}

export interface CollageLayout {
	size: number;
	cellW: number;
	cellH: number;
	cells: CollageCell[];
}

/** Where `count` stills go in a `size` x `size` collage. */
export function collageLayout(count: number, tileLayout: AiContentTileLayout, size: number): CollageLayout {
	const { cols, rows } = collageGrid(count, tileLayout);
	const cellW = Math.max(1, Math.floor((size - COLLAGE_GUTTER * (cols + 1)) / cols));
	const cellH = Math.max(1, Math.floor((size - COLLAGE_GUTTER * (rows + 1)) / rows));
	const cells: CollageCell[] = [];
	for (let i = 0; i < count; i++) {
		const c = i % cols;
		const r = Math.floor(i / cols);
		cells.push({ left: COLLAGE_GUTTER + c * (cellW + COLLAGE_GUTTER), top: COLLAGE_GUTTER + r * (cellH + COLLAGE_GUTTER) });
	}
	return { size, cellW, cellH, cells };
}

/**
 * The size a `width` x `height` picture has when it fits inside a cell whole,
 * and where it sits when centred there.
 */
export function containInCell(
	width: number,
	height: number,
	cellW: number,
	cellH: number,
): { width: number; height: number; left: number; top: number } {
	const scale = Math.min(cellW / width, cellH / height);
	const w = Math.min(cellW, Math.max(1, Math.round(width * scale)));
	const h = Math.min(cellH, Math.max(1, Math.round(height * scale)));
	return { width: w, height: h, left: Math.floor((cellW - w) / 2), top: Math.floor((cellH - h) / 2) };
}

/** The engine this server can run: WebAssembly on Workers, sharp anywhere else. */
export function defaultCollageEngine(): CollageEngine {
	return isWorkersRuntime() ? "wasm" : "sharp";
}

/**
 * The collage of `stills` (the bytes of each picture, in order) as JPEG bytes.
 * `engine` is for tests; a server picks its own.
 */
export async function composeCollageJpeg(
	stills: Uint8Array[],
	tileLayout: AiContentTileLayout,
	size = 1024,
	engine: CollageEngine = defaultCollageEngine(),
): Promise<Uint8Array> {
	if (stills.length === 0) throw new Error("No stills to collage");
	const layout = collageLayout(stills.length, tileLayout, size);
	if (engine === "wasm") {
		const { composeCollageWasm } = await import("@/lib/ai-content/collage-wasm");
		return composeCollageWasm(stills, layout);
	}
	const { composeCollageSharp } = await import("@/lib/ai-content/collage-sharp");
	return composeCollageSharp(stills, layout);
}
