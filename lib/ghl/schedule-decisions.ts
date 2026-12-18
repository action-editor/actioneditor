/**
 * Pure decisions for HighLevel Social Planner scheduling.
 *
 * HighLevel rejects `scheduleDate` when it is in the past or only a few
 * minutes ahead. Anything inside this buffer is published immediately
 * (no scheduleDate). A remote DELETE counts as cancelled only when HighLevel
 * confirms the post is gone (2xx) or was already gone (404).
 */

export const GHL_SCHEDULE_BUFFER_MS = 5 * 60 * 1000;

const QUEUE_SCHEDULE_STATUSES = new Set(["reviewing", "approved", "scheduled", "failed"]);

/** queue_schedule may move these clips onto the calendar. Other statuses stay put. */
export function canQueueSchedule(status: string | null | undefined): boolean {
	return !!status && QUEUE_SCHEDULE_STATUSES.has(status);
}

export function ghlDeleteCountsAsCancelled(status: number): boolean {
	return status === 404 || (status >= 200 && status < 300);
}

/**
 * True when `scheduledFor` is missing, unparseable, in the past, or not far
 * enough ahead for HighLevel to accept a `scheduleDate`.
 */
export function shouldPostImmediately(
	scheduledFor: string | null | undefined,
	now = Date.now(),
): boolean {
	if (!scheduledFor) return true;
	const t = new Date(scheduledFor).getTime();
	if (Number.isNaN(t)) return true;
	return t <= now + GHL_SCHEDULE_BUFFER_MS;
}
