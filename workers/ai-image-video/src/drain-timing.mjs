/**
 * How long each step of a drain tick took, and which one was slowest.
 *
 * The app only sees the box through its polls. When a tick stalls between
 * fetching /pending and starting the job it was handed, nothing on the
 * server side says where the time went. Each tick marks its steps here and
 * the next poll reports the total and the slowest step, so a stall shows up
 * in worker_fleet without the box's logs. A tick that does not finish is
 * reported by the heartbeat as it stands once it has run a minute: the last
 * step it closed and the jobs it was handed.
 */

/** A step this long gets a log line of its own. */
export const SLOW_STEP_MS = 5_000;

/**
 * A tick still open this long is reported as it stands. A tick that never
 * finishes would otherwise leave the last finished one on the row, and a box
 * stuck between being handed a job and starting it would look healthy.
 */
export const OPEN_TICK_REPORT_MS = 60_000;

/** The column the step lands in holds 64 characters (drainTimingColumns). */
const STEP_TEXT_MAX = 64;

let last = null;
/** The tick running now: when it began, the last step it closed, and the jobs it was handed. */
let open = null;

/** The tick running now, or null between ticks. Exported for tests. */
export function openDrainTick() {
	return open;
}

/** Summary of the last finished tick, or null before the first one. */
export function lastDrainTiming() {
	return last;
}

/** Pick the slowest step and the tick total. Exported for tests. */
export function summarizeTick(steps) {
	let slowStep = null;
	let slowMs = 0;
	let tickMs = 0;
	for (const step of steps) {
		tickMs += step.ms;
		if (step.ms > slowMs) {
			slowMs = step.ms;
			slowStep = step.name;
		}
	}
	return { tickMs: Math.round(tickMs), slowStep, slowMs: Math.round(slowMs) };
}

/**
 * `mark(name)` closes the step that ran since the previous mark (or since the
 * timer started) under that name. `finish()` closes anything still open as
 * `rest`, stores the summary, and returns it.
 */
export function startTick({ now = () => performance.now(), log = console.warn } = {}) {
	const started = now();
	let at = started;
	const steps = [];
	const state = { started, at, after: null, jobs: [], now };
	open = state;
	const mark = (name) => {
		const t = now();
		steps.push({ name, ms: t - at });
		at = t;
		state.at = t;
		state.after = name;
	};
	/** The job ids the poll handed this tick, so a stall names the jobs it holds up. */
	const handed = (jobIds) => {
		state.jobs = (Array.isArray(jobIds) ? jobIds : []).filter((id) => typeof id === "string" && id);
	};
	const finish = () => {
		const t = now();
		if (t - at > 0 || steps.length === 0) steps.push({ name: "rest", ms: t - at });
		const summary = { ...summarizeTick(steps), steps, finishedAt: Date.now() };
		last = summary;
		if (open === state) open = null;
		if (summary.slowMs >= SLOW_STEP_MS) {
			log(
				`[drain] slow tick ${summary.tickMs}ms — ${summary.slowStep} took ${summary.slowMs}ms`,
			);
		}
		return summary;
	};
	return { mark, handed, finish };
}

/**
 * The open tick as the poll reports it, once it has run OPEN_TICK_REPORT_MS:
 * `open after <last step>` and the first 8 characters of each job it was
 * handed, its time so far, and the time since that step. Null otherwise.
 */
export function openTickParams(tick = open) {
	if (!tick) return null;
	const t = tick.now();
	const elapsed = t - tick.started;
	if (!(elapsed >= OPEN_TICK_REPORT_MS)) return null;
	const jobs = tick.jobs.map((id) => id.slice(0, 8)).join(",");
	const step = `open after ${tick.after ?? "start"}${jobs ? ` · ${jobs}` : ""}`;
	return {
		drainMs: String(Math.round(elapsed)),
		drainStep: step.length > STEP_TEXT_MAX ? `${step.slice(0, STEP_TEXT_MAX - 1)}…` : step,
		drainStepMs: String(Math.round(t - tick.at)),
	};
}

/**
 * Query params the poll and the heartbeat carry: a tick open past
 * OPEN_TICK_REPORT_MS as it stands, else the last finished tick. The
 * heartbeat runs on its own timer, so a stuck tick still reaches the row.
 */
export function drainTimingParams(summary = last, tick = open) {
	const stuck = openTickParams(tick);
	if (stuck) return stuck;
	if (!summary) return {};
	return {
		drainMs: String(summary.tickMs),
		drainStep: summary.slowStep ?? "rest",
		drainStepMs: String(summary.slowMs),
	};
}
