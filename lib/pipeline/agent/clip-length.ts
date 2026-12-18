/**
 * Generate min/max clip length. Same defaults as the Generate tab.
 */

export const DEFAULT_MIN_CLIP_LENGTH_SEC = 8;
export const DEFAULT_MAX_CLIP_LENGTH_SEC = 90;

export function clipLengthFromGenerationSettings(
	gen: Record<string, unknown> | undefined | null,
): { minDurationSec: number; maxDurationSec: number } {
	const r = gen && typeof gen === "object" ? gen : {};
	const nested =
		r.clipLength && typeof r.clipLength === "object"
			? (r.clipLength as { min?: unknown; max?: unknown })
			: undefined;
	const minRaw = r.minClipLength ?? nested?.min;
	const maxRaw = r.maxClipLength ?? nested?.max;
	const min = Number(minRaw);
	const max = Number(maxRaw);
	const minDurationSec =
		Number.isFinite(min) && min > 0 ? min : DEFAULT_MIN_CLIP_LENGTH_SEC;
	let maxDurationSec =
		Number.isFinite(max) && max > 0 ? max : DEFAULT_MAX_CLIP_LENGTH_SEC;
	if (maxDurationSec < minDurationSec) maxDurationSec = minDurationSec;
	return { minDurationSec, maxDurationSec };
}

export function clipFitsLengthBand(
	startSec: number,
	endSec: number,
	band: { minDurationSec: number; maxDurationSec: number },
): boolean {
	const dur = Math.max(0, endSec - startSec);
	return dur >= band.minDurationSec && dur <= band.maxDurationSec;
}
