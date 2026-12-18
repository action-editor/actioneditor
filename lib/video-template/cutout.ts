/**
 * video-template/cutout.ts — One-time, best-quality in-browser background removal
 * for uploaded character images (Feature 4b).
 *
 * Thin wrapper over the shared capability-aware {@link matteImageToPng} service
 * (Feature F), which both this cutout and the editor's video background removal
 * use. Runs ONCE per generation (not per frame); the resulting alpha PNG is
 * returned for caching/upload.
 */

import { type MattingMethod, matteImageToPng } from "../media/matting-service";

export interface CutoutResult {
	blob: Blob;
	width: number;
	height: number;
	/** Object URL for immediate use (caller may revoke). */
	url: string;
	/** Which matting backend ran — "heuristic" means reduced accuracy. */
	method: MattingMethod;
}

export interface RemoveBackgroundOptions {
	/** Prefer ML matting (mid/high tier). When false, go straight to heuristic. */
	allowMl?: boolean;
}

/**
 * Produce a transparent (alpha) PNG cutout of the subject. Always resolves to a
 * result (falls back through the quality ladder); returns null only when even
 * the heuristic fails.
 */
export async function removeBackgroundToPng(
	source: Blob | string,
	opts: RemoveBackgroundOptions = {},
): Promise<CutoutResult | null> {
	const matte = await matteImageToPng(source, { allowMl: opts.allowMl });
	if (!matte) return null;
	return {
		blob: matte.blob,
		width: matte.width,
		height: matte.height,
		url: URL.createObjectURL(matte.blob),
		method: matte.method,
	};
}
