/**
 * How long each step of a drain tick took, and which one was slowest.
 *
 * The app only sees the box through its polls. When a tick stalls between
 * fetching /pending and starting the job it was handed, nothing on the
 * server side says where the time went. Each tick marks its steps here and
 * the next poll reports the total and the slowest step, so a stall shows up
 * in worker_fleet without the box's logs.
 */

/** A step this long gets a log line of its own. */
export const SLOW_STEP_MS = 5_000;

let last = null;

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
	const mark = (name) => {
		const t = now();
		steps.push({ name, ms: t - at });
		at = t;
	};
	const finish = () => {
		const t = now();
		if (t - at > 0 || steps.length === 0) steps.push({ name: "rest", ms: t - at });
		const summary = { ...summarizeTick(steps), steps, finishedAt: Date.now() };
		last = summary;
		if (summary.slowMs >= SLOW_STEP_MS) {
			log(
				`[drain] slow tick ${summary.tickMs}ms — ${summary.slowStep} took ${summary.slowMs}ms`,
			);
		}
		return summary;
	};
	return { mark, finish };
}

/** Query params the poll carries for the last finished tick. */
export function drainTimingParams(summary = last) {
	if (!summary) return {};
	return {
		drainMs: String(summary.tickMs),
		drainStep: summary.slowStep ?? "rest",
		drainStepMs: String(summary.slowMs),
	};
}
