/**
 * A paused post.
 *
 * HighLevel publishes a scheduled post on its own, so pausing one takes it
 * off the calendar (status back to approved, no time, the HighLevel post
 * cancelled) and notes on `social_meta.paused` when it was due. A paused post
 * waits until the person resumes it: nothing that hands out posting times
 * (approving, Fit into posting times, queue_auto_schedule, an Auto post wake)
 * may place it. Resuming puts it back at its time when that is still ahead.
 */

export interface QueuePause {
	/** When it was due, or null when it had no time. */
	at: string | null;
	pausedAt: string;
}

function asRecord(v: unknown): Record<string, unknown> {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** The pause note on a queue item's social_meta, or null. */
export function queuePauseOf(socialMeta: unknown): QueuePause | null {
	const raw = asRecord(socialMeta).paused;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	const at = typeof r.at === "string" && Number.isFinite(Date.parse(r.at)) ? new Date(r.at).toISOString() : null;
	const pausedAt =
		typeof r.pausedAt === "string" && Number.isFinite(Date.parse(r.pausedAt))
			? new Date(r.pausedAt).toISOString()
			: new Date(0).toISOString();
	return { at, pausedAt };
}

/** True for an approved post with no time that carries a pause note. */
export function isQueueItemPaused(item: {
	status?: unknown;
	scheduled_for?: unknown;
	social_meta?: unknown;
}): boolean {
	if (item.status !== undefined && item.status !== "approved") return false;
	if (item.scheduled_for) return false;
	return queuePauseOf(item.social_meta) !== null;
}

/** social_meta with the pause note set. */
export function withQueuePause(socialMeta: unknown, at: string | null, now = new Date()): Record<string, unknown> {
	return { ...asRecord(socialMeta), paused: { at, pausedAt: now.toISOString() } };
}

/** social_meta with the pause note removed (the same object when there is none). */
export function withoutQueuePause(socialMeta: unknown): Record<string, unknown> {
	const meta = asRecord(socialMeta);
	if (!("paused" in meta)) return meta;
	const { paused: _paused, ...rest } = meta;
	return rest;
}

/** The time a paused post goes back to on resume, when it is still far enough ahead. */
export function resumeTimeOf(pause: QueuePause | null, now = new Date(), minLeadMs = 5 * 60_000): string | null {
	if (!pause?.at) return null;
	return Date.parse(pause.at) > now.getTime() + minLeadMs ? pause.at : null;
}
