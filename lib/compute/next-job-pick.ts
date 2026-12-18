/**
 * "Run on…" for one job: a pick in a
 * task's Run on menu under "Just the next job" sends that row's next job to one runner, and the
 * row's own order ("Where work runs") is left as it was. The pick is used by the next job of the row
 * that starts in this tab, then it is gone; it is never stored or sent to other devices.
 *
 * The editor's router reads it (services/gpu-machine.ts routedMachine via `takeNextJobPick`) and a
 * tool call carries it on as `__runOn` (lib/mcp/run-on-arg.ts), so the tool path's two looks at the
 * route (does a machine take it, then run it) agree.
 *
 * In-memory, per tab. No DOM at module scope.
 */

import type { GenerationKind, WorkRunner } from "./work-routes";

const picks = new Map<GenerationKind, WorkRunner>();
const listeners = new Set<() => void>();

function changed(): void {
	for (const listener of listeners) listener();
}

/** Send the row's next job to `runner`, or clear the pick (null). */
export function setNextJobPick(kind: GenerationKind, runner: WorkRunner | null): void {
	if (runner) picks.set(kind, runner);
	else picks.delete(kind);
	changed();
}

/** The pick waiting for the row's next job, without using it. */
export function nextJobPick(kind: GenerationKind): WorkRunner | null {
	return picks.get(kind) ?? null;
}

/** The pick for the job starting now, used up. */
export function takeNextJobPick(kind: GenerationKind): WorkRunner | null {
	const pick = picks.get(kind) ?? null;
	if (pick) {
		picks.delete(kind);
		changed();
	}
	return pick;
}

export function subscribeNextJobPicks(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** The `__runOn` value a runner pick travels as on a tool call. */
export function runOnValueForRunner(runner: WorkRunner): "desktop" | "gpu" | "hf" | "cloud" {
	return runner === "huggingface" ? "hf" : runner === "site" ? "cloud" : runner;
}

/**
 * The runner a call's `__runOn` names for the editor's router, "machine" for either of the person's
 * machines, or null when it names none (the row decides).
 */
export function runnerForRunOn(value: unknown): WorkRunner | "machine" | null {
	if (value === "desktop" || value === "gpu") return value;
	if (value === "hf") return "huggingface";
	if (value === "cloud") return "site";
	if (value === "machine") return "machine";
	return null;
}

export function _resetNextJobPicksForTests(): void {
	picks.clear();
	listeners.clear();
}
