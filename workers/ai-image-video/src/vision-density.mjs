/**
 * How densely the vision passes sample a file, with no limit on the total
 * (lib/source-vision/density.ts is the app's copy): one every 4 s at the
 * coarsest, finer on a shorter file (300 samples) down to one a second.
 * Index stills are denser: indexStrideSec.
 */

export const VISION_COARSEST_SEC = 4;
export const VISION_FINEST_SEC = 1;
export const VISION_TARGET_SAMPLES = 300;

/** Seconds between samples for a file this long. */
export function visionStrideSec(durationSec) {
	const d = Number(durationSec);
	const even = Number.isFinite(d) && d > 0 ? d / VISION_TARGET_SAMPLES : 0;
	return Math.min(VISION_COARSEST_SEC, Math.max(VISION_FINEST_SEC, even));
}

/** Index stills: one a second up to 1,800 stills (30 minutes), then evenly wider, never more than 2 s apart. */
export const INDEX_COARSEST_SEC = 2;
export const INDEX_FINEST_SEC = 1;
export const INDEX_TARGET_SAMPLES = 1800;

/** Seconds between index stills for a file this long. */
export function indexStrideSec(durationSec) {
	const d = Number(durationSec);
	const even = Number.isFinite(d) && d > 0 ? d / INDEX_TARGET_SAMPLES : 0;
	return Math.min(INDEX_COARSEST_SEC, Math.max(INDEX_FINEST_SEC, even));
}

/** Seconds between OCR frames: one a second while that stays under an hour's worth at 2 s (1800 frames), else every 2 s. */
export function ocrStepSec(durationSec) {
	const d = Number(durationSec);
	return Number.isFinite(d) && d / 2 >= 1800 ? 2 : 1;
}
