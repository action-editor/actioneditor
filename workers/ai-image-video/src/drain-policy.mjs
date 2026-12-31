/**
 * When to drop leftover worker Chrome so a Comfy job can take the GPU.
 *
 * Pipeline I2V/T2V does not open Chrome. A leftover /worker tab that still
 * reports sticky activeJobs otherwise blocks switchToComfy forever, and
 * occupancy from that Comfy job used to block worker_recycle on idle boxes.
 */

export function shouldRecycleLeftoverChromeForComfy(opts) {
	if (!opts.comfyJobCount) return false;
	if ((opts.chromeUserCount ?? 0) > 0) return false;
	if (!opts.poolSize) return false;
	if (opts.livestreamMode === "live") return false;
	return true;
}

/**
 * How long a box waits before its next /api/worker/pending poll. Every poll
 * runs the app's pending scan over mcp_jobs; a box that cannot take more
 * work gains nothing from asking every 15 s, and a fleet of them held API
 * connections during the 2026-11-07 pool exhaustion. Heartbeats keep their
 * own timer, so a busy box still looks alive.
 *
 * - idle: `baseMs`
 * - some slots taken: three times `baseMs`, capped at `busyMs`
 * - full: `busyMs`
 * A finished job asks for a poll soon instead (salad-job-loop wake), so a
 * freed slot does not wait out the long interval.
 */
export const BUSY_POLL_MS = 60_000;

export function nextPollMs({ active, capacity, baseMs, busyMs = BUSY_POLL_MS }) {
	const base = Math.max(0, Number(baseMs) || 0);
	const busy = Math.max(base, Number(busyMs) || 0);
	const n = Number(active) || 0;
	if (n <= 0) return base;
	if (n >= Math.max(1, Number(capacity) || 1)) return busy;
	return Math.min(busy, base * 3);
}

/**
 * Whether a box has nothing to do, so its ask may carry the wish to be left
 * alone (wake-cadence.mjs). An open page with no job does not count: it rests
 * with the box (context-pool.mjs rest), or asks for itself while an AI app is
 * editing in it. A page that was opened for an edit that was begun does count.
 */
export function boxIdle({ sessionPages, activeJobs, claimsHeld, writing, comfyBusy, livestreamMode, installing, downloading }) {
	if (sessionPages > 0 || activeJobs > 0 || claimsHeld > 0) return false;
	return !writing && !comfyBusy && livestreamMode === "off" && !installing && !downloading;
}

/** Whether a pending reply gives the box something to do: a page to open or to give up, a job, a download. */
export function handsOverWork(pending) {
	const lists = [pending?.users, pending?.backgroundUsers, pending?.comfyJobs, pending?.editorSessions, pending?.prefetchRequests];
	return pending?.yield === true || lists.some((list) => Array.isArray(list) && list.length > 0);
}

/** What a box's query tells the site, without the timing of its last tick (drain-timing.mjs), which every poll changes. */
export function boxReport(params) {
	const report = new URLSearchParams(params);
	for (const key of ["drainMs", "drainStep", "drainStepMs"]) report.delete(key);
	return report.toString();
}
