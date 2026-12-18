/** Recency windows. Nothing older than 90 days informs formatHint. */
export const WINDOW_7D_MS = 7 * 24 * 60 * 60 * 1000;
export const WINDOW_30D_MS = 30 * 24 * 60 * 60 * 1000;
export const WINDOW_90D_MS = 90 * 24 * 60 * 60 * 1000;

/** Floor so brand-new uploads don't get infinite velocity. */
export const VELOCITY_MIN_HOURS = 6;

export function hoursSincePublish(
	publishedAt: Date | string | number,
	now = Date.now(),
): number {
	const t =
		typeof publishedAt === "number"
			? publishedAt
			: publishedAt instanceof Date
				? publishedAt.getTime()
				: new Date(publishedAt).getTime();
	if (!Number.isFinite(t)) return VELOCITY_MIN_HOURS;
	return Math.max((now - t) / 3_600_000, VELOCITY_MIN_HOURS);
}

export function computeVelocity(
	views: number | null | undefined,
	publishedAt: Date | string | null | undefined,
	now = Date.now(),
): number {
	if (views == null || !Number.isFinite(views) || views < 0) return 0;
	if (!publishedAt) return 0;
	return views / hoursSincePublish(publishedAt, now);
}

export function commentsPerView(
	comments: number | null | undefined,
	views: number | null | undefined,
): number {
	if (!views || views <= 0) return 0;
	return (comments ?? 0) / views;
}

export function windowFlags(
	publishedAt: Date | string | null | undefined,
	now = Date.now(),
): { window_7d: boolean; window_30d: boolean; inHintWindow: boolean } {
	if (!publishedAt) {
		return { window_7d: false, window_30d: false, inHintWindow: false };
	}
	const t = publishedAt instanceof Date ? publishedAt.getTime() : new Date(publishedAt).getTime();
	if (!Number.isFinite(t)) {
		return { window_7d: false, window_30d: false, inHintWindow: false };
	}
	const age = now - t;
	return {
		window_7d: age <= WINDOW_7D_MS,
		window_30d: age <= WINDOW_30D_MS,
		inHintWindow: age <= WINDOW_90D_MS,
	};
}
