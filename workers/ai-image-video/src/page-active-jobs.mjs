/**
 * How many relay jobs a page is running, read with a time limit.
 *
 * The read runs in the page. A page whose main thread is busy (Whisper
 * decoding a chunk, a stuck script, a page left on an old build) answers late
 * or never, and the drain tick that asked waited with it: on 2026-12-23 the
 * owner's CPU Space sat two minutes and more "open after editor-sessions" at
 * this read while its page transcribed, starting none of the jobs it was handed.
 *
 * A page that does not answer in time counts as busy (one job): the callers use
 * the count to avoid closing, switching or restarting under a running job.
 */

/** How long one page may take to answer. */
export const ACTIVE_READ_TIMEOUT_MS = 5_000;

/** Thrown, then counted as busy, when a page does not answer in time. */
export class ActiveReadTimeout extends Error {
	constructor(ms) {
		super(`page did not answer the active-job read in ${ms} ms`);
		this.name = "ActiveReadTimeout";
	}
}

async function inTime(read, timeoutMs) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new ActiveReadTimeout(timeoutMs)), timeoutMs);
	});
	// A late answer after the timeout is dropped, never an unhandled rejection.
	read.catch(() => {});
	try {
		return await Promise.race([read, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * `{ count, timedOut }`. A thrown read (a closed or crashed page) is the caller's
 * to handle, as before.
 */
export async function readActiveJobs(page, timeoutMs = ACTIVE_READ_TIMEOUT_MS) {
	try {
		const count = await inTime(page.evaluate(() => window.__workerActiveJobs || 0), timeoutMs);
		return { count: Number(count) || 0, timedOut: false };
	} catch (e) {
		if (e instanceof ActiveReadTimeout) return { count: 1, timedOut: true };
		throw e;
	}
}

/**
 * The pipeline whose planner the page holds: the one of its address, or one it has opened itself since
 * for a run (app/(embeds)/worker/worker-planner-host.tsx). Null with none, or no answer in time.
 */
export async function readOpenPipeline(page, timeoutMs = ACTIVE_READ_TIMEOUT_MS) {
	try {
		const id = await inTime(page.evaluate(() => window.__workerPipelineId || null), timeoutMs);
		return typeof id === "string" && id ? id : null;
	} catch {
		return null;
	}
}

/**
 * What `fn(arg)` answers in the page, or `otherwise`: no answer in time, or none at all. For questions a page
 * may leave open without anything being lost.
 */
export async function askPage(page, fn, arg, otherwise, timeoutMs = ACTIVE_READ_TIMEOUT_MS) {
	try {
		return await inTime(page.evaluate(fn, arg), timeoutMs);
	} catch {
		return otherwise;
	}
}

/**
 * Missed watchdog pings a page may have in a row before it is recycled. The
 * ping runs on the page's main thread, which Whisper holds for minutes at a
 * time on a CPU machine: on 2026-12-23 the owner's free CPU Space recycled its
 * page mid-transcription three times, each one failing the job a chunk or two
 * in. A page whose last answered read showed a running job has its own proof of
 * life (the job's Web Worker heartbeat, which the site's stall rule watches), so
 * it gets the long allowance; any other page keeps the short one.
 */
export function missedPingLimit(lastActiveCount, idleLimit, busyLimit, opts = {}) {
	if (Number(lastActiveCount) > 0 || opts.alwaysLong) return Math.max(idleLimit, busyLimit);
	return idleLimit;
}
