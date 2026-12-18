/**
 * Where a long pass spends its time. `step` times one leaf of work under the
 * timer `withStepTimer` set up, and does nothing outside one, so the shared
 * model functions can carry it for every caller. Steps must not nest: the
 * summary's `otherMs` is the pass's wall time minus their sum.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const current = new AsyncLocalStorage();

export async function step(name, fn) {
	const timer = current.getStore();
	if (!timer) return fn();
	const start = performance.now();
	try {
		return await fn();
	} finally {
		timer.add(name, performance.now() - start);
	}
}

/** Time that passed outside a `step`, such as waiting on a stream. */
export function addStepTime(name, ms) {
	current.getStore()?.add(name, ms);
}

function createStepTimer() {
	const steps = new Map();
	const start = performance.now();
	return {
		add(name, ms) {
			const row = steps.get(name) ?? { ms: 0, count: 0 };
			row.ms += ms;
			row.count += 1;
			steps.set(name, row);
		},
		summary() {
			const wallMs = Math.round(performance.now() - start);
			const out = {};
			let timed = 0;
			for (const [name, row] of steps) {
				timed += row.ms;
				out[name] = { ms: Math.round(row.ms), count: row.count };
			}
			return { wallMs, otherMs: Math.max(0, Math.round(wallMs - timed)), steps: out };
		},
	};
}

/** Runs `fn` under a new timer. `{ result, timing }`; a throw carries no timing. */
export async function withStepTimer(fn) {
	const timer = createStepTimer();
	const result = await current.run(timer, fn);
	return { result, timing: timer.summary() };
}
