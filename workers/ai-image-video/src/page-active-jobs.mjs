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

/**
 * `{ count, timedOut }`. A thrown read (a closed or crashed page) is the caller's
 * to handle, as before.
 */
export async function readActiveJobs(page, timeoutMs = ACTIVE_READ_TIMEOUT_MS) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new ActiveReadTimeout(timeoutMs)), timeoutMs);
	});
	const read = page.evaluate(() => window.__workerActiveJobs || 0);
	// A late answer after the timeout is dropped, never an unhandled rejection.
	read.catch(() => {});
	try {
		const count = await Promise.race([read, timeout]);
		return { count: Number(count) || 0, timedOut: false };
	} catch (e) {
		if (e instanceof ActiveReadTimeout) return { count: 1, timedOut: true };
		throw e;
	} finally {
		clearTimeout(timer);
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
	if (Number(lastActiveCount) > 0) return Math.max(idleLimit, busyLimit);
	// Not known to be idle: see pageKnownIdle.
	if (opts.unknownIsBusy && !opts.knownIdle) return Math.max(idleLimit, busyLimit);
	return idleLimit;
}

/** How long a page must keep answering "no jobs" before it is known to be idle. */
export const IDLE_CONFIRM_MS = 60_000;

/**
 * Notes one answered read on the page's entry: the count, and since when the
 * page has answered "no jobs" without a break.
 */
export function noteActiveAnswer(entry, count, now = Date.now()) {
	entry.lastActiveCount = count;
	if (count > 0) {
		entry.idleSince = null;
		entry.idleAnsweredAt = null;
		return;
	}
	entry.idleSince ??= now;
	entry.idleAnsweredAt = now;
}

/**
 * Whether a page that stopped answering was idle when it did. A page opened
 * for a waiting job takes the job and loads Whisper within seconds, and on a
 * CPU machine it answers nothing from then on: its last answered read, if it
 * answered one at all, said "no jobs". On 2026-12-24 the owner's CPU Space
 * closed such a page twice in a row a minute into a transcription. So "no
 * jobs" counts only once the page has kept saying it for IDLE_CONFIRM_MS.
 */
export function pageKnownIdle(entry) {
	if (entry.idleSince == null || entry.idleAnsweredAt == null) return false;
	return entry.idleAnsweredAt - entry.idleSince >= IDLE_CONFIRM_MS;
}
