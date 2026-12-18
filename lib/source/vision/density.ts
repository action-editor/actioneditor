/**
 * How densely the vision passes sample a file, with no limit on the total:
 * one every 4 s at the coarsest, finer on a shorter file (300 samples) down
 * to one a second. Sentence windows and the caption floor share it. Index
 * stills are denser (indexStrideSec) and index OCR has its own rule.
 * workers/ai-image-video/src/vision-density.mjs is the box's copy;
 * test/clip-timeline.test.ts holds the two in lockstep.
 */

export const VISION_COARSEST_SEC = 4;
export const VISION_FINEST_SEC = 1;
export const VISION_TARGET_SAMPLES = 300;

/** Seconds between samples for a file this long. */
export function visionStrideSec(durationSec: number): number {
	const d = Number(durationSec);
	const even = Number.isFinite(d) && d > 0 ? d / VISION_TARGET_SAMPLES : 0;
	return Math.min(VISION_COARSEST_SEC, Math.max(VISION_FINEST_SEC, even));
}

/**
 * Index stills (objects, faces, appearance): one a second while that stays
 * under 1,800 stills (30 minutes), then evenly wider, and never more than
 * 2 s apart however long the file is.
 */
export const INDEX_COARSEST_SEC = 2;
export const INDEX_FINEST_SEC = 1;
export const INDEX_TARGET_SAMPLES = 1800;

/** Seconds between index stills for a file this long. */
export function indexStrideSec(durationSec: number): number {
	const d = Number(durationSec);
	const even = Number.isFinite(d) && d > 0 ? d / INDEX_TARGET_SAMPLES : 0;
	return Math.min(INDEX_COARSEST_SEC, Math.max(INDEX_FINEST_SEC, even));
}
