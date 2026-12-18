/**
 * The signed-in page's side of watching jobs on a person's own AI accounts (HeyGen, Higgsfield):
 * the event a page fires when it starts one, and how long the watcher waits between asks.
 * Pure and client-safe; the watcher is app/(workspace)/workspace/external-jobs-watcher.tsx and
 * the route it asks is POST /api/providers/jobs/mine (lib/generators/external-job-http.ts).
 */

/** Fired on `window` when this page starts a job on an AI account, so the watcher starts asking. */
export const EXTERNAL_JOB_STARTED_EVENT = "ae:external-job-started";

/** Fired on `window` when an ask finished or ended at least one job (`detail.settled`). */
export const EXTERNAL_JOBS_SETTLED_EVENT = "ae:external-jobs-settled";

/** Tell this page's watcher that a job was just started. Safe outside a browser. */
export function announceExternalJobStarted(): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(new Event(EXTERNAL_JOB_STARTED_EVENT));
}

/** The wait before the first ask after a start: the vendor has had no time to finish yet. */
export const EXTERNAL_WATCH_FIRST_MS = 10_000;

/**
 * The wait before the next ask: what the server said (`nextCheckMs`), or null to stop when it
 * said nothing is running. A failed ask waits 10 s, doubling with each failure in a row, to a
 * minute, so a server that is down is not hammered.
 */
export function externalWatchDelayMs(answer: { nextCheckMs: number | null } | null, failures: number): number | null {
	if (!answer) return Math.min(60_000, EXTERNAL_WATCH_FIRST_MS * 2 ** Math.max(0, failures - 1));
	if (answer.nextCheckMs == null) return null;
	return Math.min(60_000, Math.max(5_000, answer.nextCheckMs));
}
