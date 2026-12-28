/**
 * The drain tick's read of a page's running jobs has a time limit: a busy page
 * counts as busy instead of holding the tick.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ACTIVE_READ_TIMEOUT_MS, missedPingLimit, readActiveJobs, readOpenPipeline } from "../workers/ai-image-video/src/page-active-jobs.mjs";

const page = (evaluate: () => Promise<unknown>) => ({ evaluate });

test("a page that answers gives its count", async () => {
	assert.deepEqual(await readActiveJobs(page(async () => 2), 50), { count: 2, timedOut: false });
	assert.deepEqual(await readActiveJobs(page(async () => undefined), 50), { count: 0, timedOut: false });
});

test("a page that does not answer in time counts as one running job, and its late answer is dropped", async () => {
	let resolveLate: (v: number) => void = () => {};
	const late = new Promise<number>((resolve) => {
		resolveLate = resolve;
	});
	const started = Date.now();
	assert.deepEqual(await readActiveJobs(page(() => late), 40), { count: 1, timedOut: true });
	assert.ok(Date.now() - started < 1_000);
	resolveLate(3);
	// A page that never answers at all.
	assert.deepEqual(await readActiveJobs(page(() => new Promise(() => {})), 20), { count: 1, timedOut: true });
});

test("a closed or crashed page still throws to the caller, and a rejection after the timeout is not unhandled", async () => {
	await assert.rejects(readActiveJobs(page(async () => Promise.reject(new Error("Target closed"))), 50), /Target closed/);
	let rejectLate: (e: Error) => void = () => {};
	const late = new Promise<number>((_, reject) => {
		rejectLate = reject;
	});
	assert.deepEqual(await readActiveJobs(page(() => late), 20), { count: 1, timedOut: true });
	rejectLate(new Error("Execution context was destroyed"));
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(ACTIVE_READ_TIMEOUT_MS, 5_000);
});

test("a page last seen running a job gets the long ping allowance; an idle or unknown page keeps the short one", () => {
	assert.equal(missedPingLimit(1, 2, 24), 24);
	assert.equal(missedPingLimit(0, 2, 24), 2);
	assert.equal(missedPingLimit(undefined, 2, 24), 2);
	// A busy allowance set below the idle one never shortens it.
	assert.equal(missedPingLimit(3, 5, 1), 5);
});

test("a page says which pipeline it holds; no answer, no pipeline and a closed page are none", async () => {
	assert.equal(await readOpenPipeline(page(async () => "p2"), 50), "p2");
	assert.equal(await readOpenPipeline(page(async () => null), 50), null);
	assert.equal(await readOpenPipeline(page(() => new Promise(() => {})), 20), null);
	assert.equal(await readOpenPipeline(page(async () => Promise.reject(new Error("Target closed"))), 50), null);
});
