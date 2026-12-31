/**
 * A box job's cancel. The X on a job's row marks mcp_jobs error "Cancelled by
 * caller" (lib/mcp-job-cancel.ts); every later write from the box answers
 * `{ skipped: true, cancelled: true }` (app/api/worker/jobs/route.ts), and
 * controller.mjs's patchOnce calls cancelJob. The job runs inside
 * runWithJobCancel, so any module under it reaches its signal without being
 * told the job id: spawns registered with trackChild are killed, hooks from
 * onJobCancel run (Comfy's /interrupt, the llama request's destroy), and
 * throwIfJobCancelled between steps ends the job with a message the route
 * recognises as the cancel rather than a failure.
 */

import { AsyncLocalStorage } from "node:async_hooks";

export const JOB_CANCELLED = "Cancelled by caller";

const als = new AsyncLocalStorage();
/** @type {Map<string, { jobId: string, controller: AbortController, children: Set<import("node:child_process").ChildProcess>, hooks: Set<() => void> }>} */
const jobs = new Map();

export class JobCancelledError extends Error {
	constructor() {
		super(JOB_CANCELLED);
		this.name = "JobCancelledError";
		this.cancelled = true;
	}
}

/** True for the error a cancelled step throws, or any error carrying the cancel message. */
export function isJobCancelledError(err) {
	return err?.cancelled === true || err?.message === JOB_CANCELLED;
}

/** Run `fn` as the job: everything it awaits sees this job's signal. */
export function runWithJobCancel(jobId, fn) {
	const existing = jobs.get(jobId);
	const ctx = existing ?? {
		jobId,
		controller: new AbortController(),
		children: new Set(),
		hooks: new Set(),
	};
	if (!existing) jobs.set(jobId, ctx);
	return als.run(ctx, fn).finally(() => {
		if (jobs.get(jobId) === ctx) jobs.delete(jobId);
	});
}

/** The running job's signal, or null outside a job. */
export function jobSignal() {
	return als.getStore()?.controller.signal ?? null;
}

export function currentJobId() {
	return als.getStore()?.jobId ?? null;
}

/** Kill this child when the job is cancelled. Returns the child. */
export function trackChild(child) {
	const ctx = als.getStore();
	if (!ctx || !child || typeof child.kill !== "function") return child;
	if (ctx.controller.signal.aborted) {
		try {
			child.kill("SIGKILL");
		} catch {
			// gone
		}
		return child;
	}
	ctx.children.add(child);
	child.once("exit", () => ctx.children.delete(child));
	child.once("error", () => ctx.children.delete(child));
	return child;
}

/** Run `fn` when the job is cancelled (once). Returns the un-register. */
export function onJobCancel(fn) {
	const ctx = als.getStore();
	if (!ctx || typeof fn !== "function") return () => {};
	if (ctx.controller.signal.aborted) {
		try {
			fn();
		} catch {
			// best effort
		}
		return () => {};
	}
	ctx.hooks.add(fn);
	return () => ctx.hooks.delete(fn);
}

/** Between steps: end the job now if it was cancelled. */
export function throwIfJobCancelled() {
	if (als.getStore()?.controller.signal.aborted) throw new JobCancelledError();
}

export function isJobCancelled(jobId) {
	return jobs.get(jobId)?.controller.signal.aborted === true;
}

/** The server said the row is cancelled: abort the signal, run the hooks, kill the children. */
export function cancelJob(jobId) {
	const ctx = jobs.get(jobId);
	if (!ctx || ctx.controller.signal.aborted) return false;
	ctx.controller.abort(new JobCancelledError());
	for (const hook of ctx.hooks) {
		try {
			hook();
		} catch {
			// best effort
		}
	}
	ctx.hooks.clear();
	for (const child of ctx.children) {
		try {
			child.kill("SIGKILL");
		} catch {
			// gone
		}
	}
	ctx.children.clear();
	return true;
}

export function _resetJobCancelForTests() {
	jobs.clear();
}
