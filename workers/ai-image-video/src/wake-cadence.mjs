/**
 * The poll loop of a machine that the site can wake.
 *
 * A machine learns of new work from its own polls of /api/worker/pending.
 * One the site can reach is also told when a job is written: the site calls
 * `POST <controlUrl>/control/wake` (lib/fleet/job-offer.ts) and the machine
 * polls at once instead of waiting out its interval. createWakeableLoop is
 * that loop: the caller's poll, the caller's own interval between polls, and
 * `wake()` to pull the next poll forward. Used by controller.mjs and
 * workers/gpu-panel/gpu-panel.mjs. It imports nothing.
 */

export const WAKE_MIN_GAP_MS = 1_000;

/**
 * A poll loop that a wake can pull forward. `run()` is one poll; `delay()`
 * says how long to wait after it (it may be async). A wake during a poll runs
 * one more right after it; wakes are at least `minGapMs` apart.
 */
export function createWakeableLoop({
	run,
	delay,
	minGapMs = WAKE_MIN_GAP_MS,
	setTimeout: setT = setTimeout,
	clearTimeout: clearT = clearTimeout,
	now = () => Date.now(),
	onError = () => {},
}) {
	let timer = null;
	let running = false;
	let again = false;
	let stopped = false;
	let lastStart = 0;

	const schedule = (ms) => {
		if (stopped) return;
		if (timer) clearT(timer);
		timer = setT(tick, Math.max(0, ms));
	};
	async function tick() {
		timer = null;
		if (stopped) return;
		if (running) {
			again = true;
			return;
		}
		running = true;
		again = false;
		lastStart = now();
		let ms = 15_000;
		try {
			await run();
		} catch (e) {
			onError(e);
		}
		// Still "running" while the delay is worked out, so a wake now is kept.
		try {
			ms = await delay();
		} catch (e) {
			onError(e);
		}
		running = false;
		if (stopped) return;
		if (again) {
			again = false;
			schedule(Math.max(0, lastStart + minGapMs - now()));
			return;
		}
		schedule(ms);
	}
	return {
		start(firstMs = 0) {
			stopped = false;
			schedule(firstMs);
		},
		wake() {
			if (stopped) return;
			if (running) {
				again = true;
				return;
			}
			schedule(Math.max(0, lastStart + minGapMs - now()));
		},
		stop() {
			stopped = true;
			if (timer) clearT(timer);
			timer = null;
		},
		get running() {
			return running;
		},
	};
}
