/**
 * The generate job's progress field while a run renders. The relay heartbeat
 * re-sent the last percentage, which stayed at 0 through the reframe and the
 * export while the message read "Rendering footage 90%"; these turn those
 * phase messages into the run's overall percentage.
 */

/** "Rendering… 42%" → 42, for the job's progress field. */
export function phasePercent(message: string): number | undefined {
	const m = /(\d{1,3})%\s*$/.exec(message.trim());
	if (!m) return undefined;
	const n = Number(m[1]);
	return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : undefined;
}

/**
 * The run's progress while one output works: finished outputs, plus how far
 * this one is through reframe (first 40 %) and render (the next 55 %).
 */
export function runProgressPercent(
	outputsDone: number,
	total: number,
	stage: "reframe" | "render",
	stagePercent: number,
): number {
	const share = stage === "reframe" ? 0.4 * (stagePercent / 100) : 0.4 + 0.55 * (stagePercent / 100);
	return Math.min(99, Math.round(((outputsDone + share) / Math.max(1, total)) * 100));
}

