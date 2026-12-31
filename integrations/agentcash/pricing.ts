import { creditsFromSeconds } from "@/integrations/shotstack";

/** Production ShotStack agent price: $0.10 per minute (same minute math as ledger credits). */
export const SHOTSTACK_V1_USD_PER_MINUTE = 0.1;
/** Cap for a single paid ShotStack render challenge. */
export const SHOTSTACK_V1_MAX_PRICE_USD = "10.000";

/** Free stage renders allowed per wallet per rolling window. */
export const STAGE_RENDER_RATE_LIMIT = 20;
export const STAGE_RENDER_RATE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Free stage frame extracts per wallet per rolling window. */
export const STAGE_FRAME_RATE_LIMIT = 60;
export const STAGE_FRAME_RATE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Max frames per frames request. */
export const SHOTSTACK_FRAME_MAX_COUNT = 60;
/** Cap for a paid frames batch (60 × $0.002). */
export const SHOTSTACK_FRAME_MAX_PRICE_USD = "0.120";

/** Format USDC amounts to 3 decimal places ($0.001). */
export function usd3(amount: number): string {
	if (!(amount > 0)) return "0.001";
	return amount.toFixed(3);
}

/** An amount in micros (millionths of a dollar, USDC's smallest step) as the decimal text a price is given in: "0.02". */
export function usdcFromMicros(micros: number): string {
	const text = (micros / 1_000_000).toFixed(6);
	return text.replace(/\.?0+$/, "");
}

/**
 * USDC price string for a production ShotStack render from duration_seconds.
 * Uses the same rounding as `creditsFromSeconds` (minutes to 2 decimals),
 * then emits 3 decimal-dollar places.
 */
export function shotstackV1PriceUsd(durationSeconds: number): string {
	const minutes = creditsFromSeconds(durationSeconds);
	const usd = minutes * SHOTSTACK_V1_USD_PER_MINUTE;
	return usd3(usd);
}

/**
 * Production frame extract price: each frame bills like 1s of video ($0.002),
 * times N (per-frame round-up, not creditsFromSeconds(N) across the batch).
 */
export function shotstackFramePriceUsd(frameCount: number): string {
	const n = Math.max(0, Math.floor(frameCount));
	if (n <= 0) return usd3(0);
	const unit = Number(shotstackV1PriceUsd(1));
	return usd3(n * unit);
}

export type ExpandFrameTimesInput = {
	times?: number[];
	every_second?: boolean;
	durationSeconds: number;
	maxCount?: number;
};

/**
 * Merge explicit timestamps with optional 1fps grid.
 * Dedupes, sorts, clamps to [0, duration), caps at maxCount.
 */
export function expandFrameTimes(input: ExpandFrameTimesInput): number[] {
	const maxCount = input.maxCount ?? SHOTSTACK_FRAME_MAX_COUNT;
	const duration = Math.max(0, input.durationSeconds);
	const set = new Set<number>();

	if (input.times?.length) {
		for (const raw of input.times) {
			if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
			if (raw < 0) continue;
			const t = raw >= duration && duration > 0 ? Math.max(0, duration - 0.001) : raw;
			set.add(Math.round(t * 1000) / 1000);
		}
	}

	if (input.every_second && duration > 0) {
		const last = Math.max(0, Math.floor(duration - 0.001));
		for (let s = 0; s <= last; s++) {
			set.add(s);
		}
	}

	const sorted = [...set].sort((a, b) => a - b);
	if (sorted.length > maxCount) {
		return sorted.slice(0, maxCount);
	}
	return sorted;
}
