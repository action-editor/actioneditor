/**
 * with-timeout.mjs — Bound an await that has no timeout of its own.
 *
 * Written for the GPU probes, where the failure mode is not an error but silence:
 * a node whose Vulkan/ANGLE stack is broken answers `requestDevice()` and
 * `mapAsync()` by never settling, and `page.evaluate` has no default timeout. An
 * unbounded probe there is worse than a failing one, because a verdict that never
 * arrives is neither a pass nor a fail — so every deadline written against "the
 * self-test failed" is simply never reached.
 */

export class TimeoutError extends Error {
	constructor(message) {
		super(message);
		this.name = "TimeoutError";
	}
}

/**
 * Resolve as `promise` does, or reject with a TimeoutError after `ms`.
 *
 * The losing promise is abandoned, not cancelled — there is no way to cancel a hung
 * `page.evaluate`, and it settles when the browser closes. Callers that time out
 * must therefore still tear the browser down (and be ready to kill it), or they
 * leak the wedged process they just gave up on.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label  Named in the rejection, since the whole point is to say
 *                        which step stopped answering.
 * @returns {Promise<T>}
 */
export function withTimeout(promise, ms, label) {
	if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve(promise);
	/** @type {ReturnType<typeof setTimeout> | undefined} */
	let timer;
	return Promise.race([
		promise,
		new Promise((_resolve, reject) => {
			timer = setTimeout(
				() => reject(new TimeoutError(`${label} timed out after ${ms}ms`)),
				ms,
			);
		}),
		// Deliberately a ref'd timer. Unref'd, it is not work the event loop has to wait
		// for, so a process whose only remaining task is the hung await simply exits —
		// Node reports "unsettled top-level await" and the timeout never fires. The
		// clearTimeout below is what stops a live timer from outliving its purpose.
	]).finally(() => clearTimeout(timer));
}
