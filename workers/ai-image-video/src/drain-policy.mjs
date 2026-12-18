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
