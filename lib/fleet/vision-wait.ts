/** Clip ideas parked until the vision box finishes a scene timeline. */

/**
 * Set on a span timeline: the scene lines a clip-ideas run asks for before it
 * scores clips it already picked. Scoring works without them (they only
 * refine the score), so a run waits for one at most SPAN_TIMELINE_WAIT_MAX_MS.
 * A speechless file's timeline is the whole plan and carries no mark.
 */
export const SPAN_TIMELINE_ARG = "__spanTimeline";

/**
 * How long a run stays parked on a span timeline. A tab-run timeline took
 * 9–10 min for 13–21 stills and a run waited on three in a row (jobs
 * 5991a97c, f0fa2ee4, 2026-11-09: 25–29 min, 21 of them in timelines).
 */
export const SPAN_TIMELINE_WAIT_MAX_MS = 6 * 60_000;

/** Set on a run that stopped waiting: the timeline it gave up on. */
export const VISION_GAVE_UP_ARG = "__visionGaveUp";

/** How many times this run has parked on a scene timeline. */
export const VISION_WAITS_ARG = "__visionWaits";

export function visionWaitJobId(args: Record<string, unknown> | null | undefined): string | null {
	const id = args?.__visionWait;
	return typeof id === "string" && id ? id : null;
}

/** Times the run parked on a timeline so far (the release route counts them). */
export function priorVisionWaits(args: Record<string, unknown> | null | undefined): number {
	const n = Number(args?.[VISION_WAITS_ARG]);
	if (Number.isFinite(n) && n > 0) return Math.floor(n);
	// Rows parked before the count existed: a wait marker means one wait.
	return visionWaitJobId(args) || typeof args?.[VISION_GAVE_UP_ARG] === "string" ? 1 : 0;
}

/**
 * True when a run parked on an optional (span) timeline has waited long
 * enough: it goes back to the language box and scores with what it has.
 */
export function spanTimelineWaitExpired(
	args: Record<string, unknown> | null | undefined,
	optional: boolean,
	now = Date.now(),
): boolean {
	if (!optional || !visionWaitJobId(args)) return false;
	const since = Number(args?.__requeuedAt);
	if (!Number.isFinite(since) || since <= 0) return false;
	return now - since >= SPAN_TIMELINE_WAIT_MAX_MS;
}

/** The parked run's args once it stops waiting: no wait marker, a note of what it gave up. */
export function visionGaveUpArgs(args: Record<string, unknown>): Record<string, unknown> {
	const { __visionWait: wait, ...rest } = args;
	return typeof wait === "string" && wait ? { ...rest, [VISION_GAVE_UP_ARG]: wait } : rest;
}

/**
 * A parked clip job stays off the language box while the scene timeline is
 * still pending or running. A finished or missing timeline lets the clip job
 * through so it can plan, or fail with the vision error; so does an optional
 * span timeline past its wait (spanTimelineWaitExpired).
 */
export function clipJobReadyAfterVision(
	args: Record<string, unknown> | null | undefined,
	visionStatus: string | null,
	opts: { optional?: boolean; now?: number } = {},
): boolean {
	if (!visionWaitJobId(args)) return true;
	if (visionStatus == null) return true;
	if (visionStatus === "done" || visionStatus === "error") return true;
	return spanTimelineWaitExpired(args, opts.optional === true, opts.now);
}
