/**
 * Bulk Generate backdrop resolution.
 *
 * Turns the pipeline's chosen background preset into a hosted PNG that
 * `combineTemplatesForRow` can reference as a full-canvas track.
 *
 * The raster is per output size, not per row: a 200-row run at two aspect
 * ratios needs two images, not four hundred. Results are memoised for the
 * lifetime of the page so re-running a pipeline re-uses the same upload.
 *
 * Browser-only — rasterising needs a canvas and uploading needs the session
 * cookie. `combine.ts` stays isomorphic by taking the finished `src`.
 */

import { uploadToAppStorage } from "@/lib/storage/app-upload";
import {
	BACKGROUND_PRESETS,
	generateBackgroundBlob,
} from "@/packages/actioneditor-editor/services/background-generator";
import type { BulkBackgroundSettings } from "./types";

const cache = new Map<string, Promise<string>>();

export function findBackgroundPreset(presetId: string | undefined | null) {
	if (!presetId) return undefined;
	return BACKGROUND_PRESETS.find((preset) => preset.id === presetId);
}

/**
 * Rasterise `presetId` at `width`x`height`, upload it, and return the hosted
 * URL. Returns null when the preset id is unknown or the upload fails — a
 * missing backdrop should not sink an otherwise good generate run.
 */
export async function resolveBackgroundSrc(
	settings: BulkBackgroundSettings | undefined,
	width: number,
	height: number,
): Promise<string | null> {
	if (!settings?.enabled) return null;
	const preset = findBackgroundPreset(settings.presetId);
	if (!preset) return null;

	const key = `${preset.id}@${width}x${height}`;
	const existing = cache.get(key);
	if (existing) return existing.catch(() => null);

	const pending = (async () => {
		const blob = await generateBackgroundBlob(preset, width, height);
		const { url } = await uploadToAppStorage({
			blob,
			filename: `background-${preset.id}-${width}x${height}.png`,
			contentType: "image/png",
		});
		return url;
	})();

	cache.set(key, pending);
	try {
		return await pending;
	} catch (err) {
		cache.delete(key);
		console.warn("[background-apply] Failed to prepare backdrop:", err);
		return null;
	}
}
