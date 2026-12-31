/**
 * How a machine asks the site for work, how the site leaves it alone while
 * there is none, and how a job's last write reaches the site. It imports
 * nothing: controller.mjs, salad-job-loop.mjs, workers/gpu-panel/gpu-panel.mjs
 * and the desktop app (desktop/src/comfy-fleet.ts) all take it as it is.
 *
 * A machine learns of new work from its own asks: /api/worker/pending, or a
 * claim. One the site can reach is also told when a job is written: the site
 * calls `POST <controlUrl>/control/wake` (lib/fleet/job-offer.ts) and the
 * machine asks at once instead of waiting out its interval. createWakeableLoop
 * is that loop: the caller's ask, the caller's own interval between asks, and
 * `wake()` to pull the next one forward.
 *
 * A machine with nothing to do says so in its ask: `quiet=1`, and `up`, the
 * seconds since its process started. The site may answer with `quietMs`. For
 * that long the machine sends no ask and no heartbeat. It goes on looking at
 * itself at its usual pace, and asks at once when it is no longer idle, when
 * what it reports has changed, when the time is over, and when the site calls
 * /control/wake. A wake during an ask also cancels the quiet time that ask
 * brings back: a job may have been written after the site looked. With no
 * `quietMs` in the answer the machine goes on asking at its usual pace.
 * createQuiet keeps that state, and createQuietLoop is the loop with it.
 */

export const WAKE_MIN_GAP_MS = 1_000;

/**
 * @typedef {{
 *   run: () => unknown,
 *   delay: () => number | Promise<number>,
 *   minGapMs?: number,
 *   setTimeout?: (fn: () => void, ms: number) => unknown,
 *   clearTimeout?: (timer: any) => void,
 *   now?: () => number,
 *   onError?: (error: any) => void,
 * }} LoopOptions
 */

/**
 * A poll loop that a wake can pull forward. `run()` is one poll; `delay()`
 * says how long to wait after it (it may be async). A wake during a poll runs
 * one more right after it; wakes are at least `minGapMs` apart.
 *
 * @param {LoopOptions} opts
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
	/** What is left of the gap: never more than the gap, also when the clock was set back. */
	const gapLeft = () => Math.min(minGapMs, lastStart + minGapMs - now());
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
			schedule(gapLeft());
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
			schedule(gapLeft());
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

/** This long after its last work a machine asks at its usual pace: what the site does after a job hangs on those asks. */
export const QUIET_AFTER_WORK_MS = 60_000;
/** The longest quiet time a machine takes, whatever the site says. */
export const QUIET_MAX_MS = 10 * 60_000;
/** A shorter one is none: the machine asks at its usual pace. */
export const QUIET_MIN_MS = 15_000;

/**
 * What a machine sees of itself: `idle`, it has nothing to do; `report`, what
 * it would tell the site, without what changes by itself.
 * @typedef {{ idle: boolean, report: string }} Look
 */

/**
 * Whether the site left this machine alone.
 *
 * - `ask(look)`: an ask goes out now, which ends a quiet time. Returns the two
 *   fields that ask for one, or null while the machine is not idle or its last
 *   work ended less than QUIET_AFTER_WORK_MS ago.
 * - `answer(body, work)`: what that ask brought back. `work`: it hands the
 *   machine something to do, and there is no quiet time then.
 * - `see(busy)`: work began or ended. `ask` and `answer` say so by themselves;
 *   a machine that starts work nobody sent it says it here.
 * - `end()`: the site called. The quiet time is over, and so is the one an ask
 *   under way would bring back.
 * - `left()`: milliseconds until the next ask; 0 when not quiet.
 * - `holds(look)`: quiet, and the machine is still what the site was told.
 * - `silent`: no heartbeat goes out. From the answer until the next ask, and no
 *   longer than the time that was granted.
 *
 * @param {{ now?: () => number, upSec?: () => number }} [opts] The clock in
 *   milliseconds, and the seconds this process has been running.
 */
export function createQuiet({ now = () => Date.now(), upSec = () => process.uptime() } = {}) {
	let working = false;
	let endedAt = null;
	let asked = null;
	let grant = null;

	const moment = () => ({ clock: now(), up: upSec() });
	/** The larger of two measures: the clock goes on while a computer sleeps, and nobody can set the uptime back. */
	const since = (at) => Math.max(now() - at.clock, (upSec() - at.up) * 1_000);
	const rest = () => (grant ? Math.max(0, Math.ceil(grant.ms - since(grant.at))) : 0);
	const left = () => (grant?.ended ? 0 : rest());

	/** @param {boolean} busy */
	function see(busy) {
		if (working && !busy) endedAt = moment();
		working = busy;
	}

	return {
		see,
		/** @param {Look} look */
		ask({ idle, report }) {
			asked = null;
			grant = null;
			see(!idle);
			if (!idle || (endedAt && since(endedAt) < QUIET_AFTER_WORK_MS)) return null;
			asked = { report };
			return { quiet: 1, up: Math.floor(upSec()) };
		},
		/**
		 * @param {any} body
		 * @param {boolean} work
		 */
		answer(body, work) {
			const ms = body?.quietMs;
			if (work) see(true);
			else if (asked && typeof ms === "number" && ms >= QUIET_MIN_MS) {
				grant = { at: moment(), ms: Math.min(ms, QUIET_MAX_MS), report: asked.report, ended: false };
			}
			asked = null;
		},
		end() {
			asked = null;
			if (grant) grant.ended = true;
		},
		left,
		/** @param {Look} look */
		holds: ({ idle, report }) => left() > 0 && idle && report === grant.report,
		get silent() {
			return rest() > 0;
		},
	};
}

/**
 * A wakeable loop for a machine the site may leave alone. While a quiet time
 * lasts, its turns are looks at the machine itself, `lookMs` apart, which ask
 * nobody anything. Once a look finds something else than the site was told,
 * once the time is over, on a wake and after `start`, the turn is `run()`.
 *
 * @param {LoopOptions & {
 *   quiet: ReturnType<typeof createQuiet>,
 *   look: () => Look | Promise<Look>,
 *   lookMs: number,
 * }} opts
 */
export function createQuietLoop({ quiet, look, lookMs, run, delay, ...timers }) {
	const loop = createWakeableLoop({
		...timers,
		run: async () => {
			if (quiet.left() > 0 && quiet.holds(await look())) return;
			await run();
		},
		delay: () => (quiet.left() > 0 ? Math.min(lookMs, quiet.left()) : delay()),
	});
	return {
		start(firstMs = 0) {
			quiet.end();
			loop.start(firstMs);
		},
		wake() {
			quiet.end();
			loop.wake();
		},
		stop: loop.stop,
	};
}

/**
 * Waits between tries of a write the app never answered. On 2026-11-11 three
 * segment jobs ended on one such request (two 20 s timeouts, one socket
 * reset): no answer was read as "the app refused the save", which stops the
 * pass. The claim beat runs on its own timer, so the job stays this box's
 * while a write waits.
 */
export const SAVE_RETRY_WAITS_MS = Object.freeze([2_000, 5_000, 15_000, 30_000, 60_000]);

/**
 * True when a PATCH got no answer from the app: nothing came back
 * (`{ ok: false, status: 0 }`, or a body that is not the app's), or the app
 * could not serve it (5xx, 408, 429). A reply that says no (not the holder,
 * cancelled, lost, already over, a 4xx) is an answer.
 *
 * @param {any} reply
 */
export function isUnansweredPatch(reply) {
	if (!reply || typeof reply !== "object") return true;
	if (Object.keys(reply).length === 0) return true;
	if (reply.ok !== false || typeof reply.status !== "number") return false;
	return reply.status === 0 || reply.status >= 500 || reply.status === 408 || reply.status === 429;
}

/**
 * Whether a write ends a job or gives it back to the queue (`questionYield`,
 * `release`). Lost, the work was done for nothing and the job runs again or
 * fails; a progress line or a check-in is followed by the next one.
 *
 * @param {any} body
 */
export function isLastWrite(body) {
	return body?.status === "done" || body?.status === "error" || body?.questionYield === true || body?.release === true;
}

/**
 * A job's start may land while its answer is lost: the site then has the job running on a machine that does not know
 * it. So it is sent again, soon enough for the site not to call the job stalled (lib/mcp/job-staleness.ts
 * MACHINE_SILENCE_MS): how long one waits for its answer, and the waits between tries. They are few, so that a
 * machine which cannot start one job goes on to the next.
 */
export const START_ANSWER_MS = 10_000;
export const START_RETRY_WAITS_MS = Object.freeze([2_000, 5_000]);

/**
 * How long a write waits for its answer (ms). The one that ends a job waits longest: in that request the site
 * copies the finished file, up to 400 MB, to where the person keeps their files (lib/mcp/persist-generated.ts).
 *
 * @param {any} body
 */
export function answerWithinMs(body) {
	return isLastWrite(body) ? 120_000 : 30_000;
}

/**
 * Send a write, and again after each of `waitsMs` while the app does not
 * answer. Resolves the first answer, or the last non-answer. A write that landed
 * without its reply is safe to send again: a save replaces rows by key, a finish
 * finds the job over, a start finds it running on this machine, and a job is given
 * back only by the machine that runs it (app/api/worker/jobs/route.ts). `over()`
 * is asked after each wait: true ends the tries.
 *
 * @param {(body: any) => Promise<any>} patchJob
 * @param {any} body
 * @param {{ waitsMs?: readonly number[], sleep?: (ms: number) => Promise<unknown>, log?: (line: string) => void, over?: () => boolean | void }} [deps]
 */
export async function patchUntilAnswered(patchJob, body, deps = {}) {
	const waits = deps.waitsMs ?? SAVE_RETRY_WAITS_MS;
	const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
	const log = deps.log ?? ((line) => console.warn(line));
	let reply = await patchJob(body);
	for (let i = 0; i < waits.length && isUnansweredPatch(reply); i++) {
		const why = reply?.error ? String(reply.error) : reply?.status ? `http ${reply.status}` : "no answer";
		log(`${body?.jobId ?? "?"} save not answered (${why}): try ${i + 2} of ${waits.length + 1} in ${Math.round(waits[i] / 1000)}s`);
		await sleep(waits[i]);
		if (deps.over?.()) break;
		reply = await patchJob(body);
	}
	return reply;
}
