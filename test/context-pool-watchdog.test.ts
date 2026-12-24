/**
 * The page watchdog: a close that was skipped is not a failed check, a page
 * that answers nothing is closed by force, and a host that does not restart
 * its container recovers in place.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ContextPool } from "../workers/ai-image-video/src/context-pool.mjs";
import { config } from "../workers/ai-image-video/src/config.mjs";
import { exitRestartsBox } from "../workers/ai-image-video/src/own-cloud.mjs";
import { IDLE_CONFIRM_MS, missedPingLimit, noteActiveAnswer, pageKnownIdle } from "../workers/ai-image-video/src/page-active-jobs.mjs";

type Fake = { closed: boolean; contextClosed: number };

/** A page whose `evaluate` is answered by `answer(source)`; never settles when that returns undefined. */
function entry(answer: (source: string) => unknown, over: Record<string, unknown> = {}) {
	const state: Fake = { closed: false, contextClosed: 0 };
	const page = {
		isClosed: () => state.closed,
		evaluate: (fn: () => unknown) => {
			const value = answer(String(fn));
			return value === undefined ? new Promise(() => {}) : Promise.resolve(value);
		},
	};
	const context = {
		close: async () => {
			state.contextClosed++;
			state.closed = true;
		},
	};
	return { state, entry: { context, page, dir: "/nowhere", lastUsed: 0, missedPings: 0, pinned: false, sessionPages: new Map(), ...over } };
}

function pool() {
	const p = new ContextPool();
	// The real one looks for Chrome processes on this computer.
	(p as unknown as { reapOrphans: () => number }).reapOrphans = () => 0;
	return p;
}

/** Answers no ping and no save; its job read fails at once, as a crashed renderer's does (a silent one costs 5 s a close). */
const hungPage = (source: string) => (source.includes("__workerActiveJobs") ? Promise.reject(new Error("Target crashed")) : undefined);

/** Answers pings and reads: a page on a stale build with a job it will not let go of. */
const busyStale = (source: string) => {
	if (source.includes("1 + 1")) return 2;
	if (source.includes("__mcpRelayBundleStale")) return true;
	if (source.includes("__workerActiveJobs")) return 0;
	if (source.includes("__parkSession")) return false; // did not save
	return 0;
};

test("a close that was skipped is not a reap and never builds the failure streak", async () => {
	const p = pool();
	const page = entry(busyStale);
	p.entries.set("u1", page.entry as never);
	for (let i = 0; i < 5; i++) {
		const r = await p.runHealthCheck(20);
		assert.equal(r.reaped, 0);
		assert.equal(r.healthy, 1);
		assert.equal(r.consecutiveHealthFailures, 0);
	}
	assert.equal(page.state.contextClosed, 0);
	assert.equal(await p.close("u1"), false);
	assert.equal(await p.close("nobody"), true);
});

test("a page that answers nothing is closed by force at its limit, and one hung page never reaches the exit threshold", async () => {
	const p = pool();
	// Never answers: a non-forced close would ask it to save and wait.
	const hung = entry(() => undefined);
	p.entries.set("u1", hung.entry as never);
	let last = await p.runHealthCheck(10);
	for (let i = 1; i < config.maxMissedPings; i++) {
		assert.equal(last.reaped, 0);
		assert.equal(last.consecutiveHealthFailures, 0);
		last = await p.runHealthCheck(10);
	}
	assert.equal(last.reaped, 1);
	assert.equal(hung.state.contextClosed, 1);
	assert.equal(p.size(), 0);
	assert.ok(last.consecutiveHealthFailures < config.maxBrowserFailures);
	// The pool is empty on the next check: nothing to judge.
	assert.equal((await p.runHealthCheck(10)).consecutiveHealthFailures, 0);
});

test("a page last seen on a job gets the long allowance before the forced close", async () => {
	const p = pool();
	const hung = entry(hungPage, { lastActiveCount: 1 });
	p.entries.set("u1", hung.entry as never);
	for (let i = 1; i < config.maxMissedPingsBusy; i++) {
		const r = await p.runHealthCheck(1);
		assert.equal(r.reaped, 0, `check ${i}`);
		assert.equal(r.consecutiveHealthFailures, 0);
	}
	assert.equal(hung.state.contextClosed, 0);
	assert.equal((await p.runHealthCheck(1)).reaped, 1);
	assert.equal(hung.state.contextClosed, 1);
});

test("a busy page that answers its pings late is never closed", async () => {
	const p = pool();
	// Holds its thread for 60 ms at a time: every ping (10 ms) times out, and each is answered afterwards.
	const slow = (source: string) =>
		source.includes("1 + 1") ? new Promise((resolve) => setTimeout(() => resolve(2), 60)) : hungPage(source);
	const working = entry(slow, { lastActiveCount: 1 });
	p.entries.set("u1", working.entry as never);
	for (let i = 0; i < config.maxMissedPingsBusy * 2; i++) {
		const r = await p.runHealthCheck(10);
		assert.equal(r.reaped, 0, `check ${i}`);
		await new Promise((resolve) => setTimeout(resolve, 70));
		assert.equal((working.entry as { missedPings: number }).missedPings, 0);
	}
	assert.equal(working.state.contextClosed, 0);
});

test("on a person's own machine a page not known to be idle gets the long allowance", async () => {
	// The owner's CPU Space, 2026-12-24: a page opened for a waiting job took
	// it and went silent before any read said "one job"; two missed pings
	// closed it a minute into the transcription, twice in a row.
	const before = process.env.OWN_CLOUD_HOST;
	process.env.OWN_CLOUD_HOST = "hf_space";
	try {
		const p = pool();
		// Never answered a read, and answered "no jobs" only at its start.
		const fresh = entry(hungPage);
		const justOpened = entry(hungPage);
		noteActiveAnswer(justOpened.entry as never, 0, 1_000);
		noteActiveAnswer(justOpened.entry as never, 0, 9_000);
		// Kept answering "no jobs" for over a minute, then hung: idle, short allowance.
		const idle = entry(hungPage);
		noteActiveAnswer(idle.entry as never, 0, 1_000);
		noteActiveAnswer(idle.entry as never, 0, 1_000 + IDLE_CONFIRM_MS);
		p.entries.set("fresh", fresh.entry as never);
		p.entries.set("opened", justOpened.entry as never);
		p.entries.set("idle", idle.entry as never);
		for (let i = 0; i < config.maxMissedPings; i++) await p.runHealthCheck(1);
		assert.equal(idle.state.contextClosed, 1);
		assert.equal(fresh.state.contextClosed, 0);
		assert.equal(justOpened.state.contextClosed, 0);
		for (let i = config.maxMissedPings; i < config.maxMissedPingsBusy; i++) await p.runHealthCheck(1);
		assert.equal(fresh.state.contextClosed, 1);
		assert.equal(justOpened.state.contextClosed, 1);
	} finally {
		if (before === undefined) delete process.env.OWN_CLOUD_HOST;
		else process.env.OWN_CLOUD_HOST = before;
	}
});

test("a page that ran a job and then said \"no jobs\" briefly is not yet known idle", () => {
	const e: Record<string, unknown> = {};
	noteActiveAnswer(e as never, 1, 0);
	assert.equal(pageKnownIdle(e as never), false);
	noteActiveAnswer(e as never, 0, 10_000);
	noteActiveAnswer(e as never, 0, 20_000);
	assert.equal(pageKnownIdle(e as never), false);
	noteActiveAnswer(e as never, 0, 10_000 + IDLE_CONFIRM_MS);
	assert.equal(pageKnownIdle(e as never), true);
	// A job again: the idle stretch starts over.
	noteActiveAnswer(e as never, 2, 200_000);
	noteActiveAnswer(e as never, 0, 201_000);
	assert.equal(pageKnownIdle(e as never), false);
	// Elsewhere (a rented box restarts on exit) the short allowance stays.
	assert.equal(missedPingLimit(0, 2, 24, { unknownIsBusy: false, knownIdle: false }), 2);
	assert.equal(missedPingLimit(0, 2, 24, { unknownIsBusy: true, knownIdle: false }), 24);
	assert.equal(missedPingLimit(0, 2, 24, { unknownIsBusy: true, knownIdle: true }), 2);
});

test("a pinned page is never closed by the watchdog", async () => {
	const p = pool();
	const hung = entry(hungPage, { pinned: true });
	p.entries.set("u1", hung.entry as never);
	for (let i = 0; i < config.maxMissedPings + 2; i++) assert.equal((await p.runHealthCheck(1)).reaped, 0);
	assert.equal(hung.state.contextClosed, 0);
});

test("a host that does not restart its container recovers in place", async () => {
	assert.equal(exitRestartsBox({}), true);
	assert.equal(exitRestartsBox({ OWN_CLOUD_HOST: "hf_space" }), false);
	const p = pool();
	const a = entry(hungPage);
	const b = entry(busyStale, { pinned: true });
	p.entries.set("u1", a.entry as never);
	p.entries.set("u2", b.entry as never);
	p.consecutiveHealthFailures = 3;
	assert.equal(await p.recoverInPlace(), 2);
	assert.equal(p.size(), 0);
	assert.equal(p.consecutiveHealthFailures, 0);
	assert.equal(a.state.contextClosed + b.state.contextClosed, 2);

	const controller = readFileSync(new URL("../workers/ai-image-video/src/controller.mjs", import.meta.url), "utf8");
	const wedged = controller.slice(controller.indexOf("r.consecutiveHealthFailures >= config.maxBrowserFailures"));
	// Recovery comes before the exit, and returns.
	assert.ok(wedged.indexOf("if (!exitRestartsBox())") > 0);
	assert.ok(wedged.indexOf("pool.recoverInPlace()") < wedged.indexOf("process.exit(1)"));
});
