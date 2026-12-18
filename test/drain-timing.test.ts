/**
 * The box times each drain-tick step and reports the slowest in its poll.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	drainTimingParams,
	lastDrainTiming,
	startTick,
	summarizeTick,
} from "../workers/ai-image-video/src/drain-timing.mjs";
import { drainTimingColumns } from "../lib/fleet/worker-heartbeat";

test("the slowest step and the tick total come from the marks", () => {
	let clock = 0;
	const logs: string[] = [];
	const tick = startTick({ now: () => clock, log: (line: string) => logs.push(line) });
	clock = 120;
	tick.mark("pending");
	clock = 120 + 61_000;
	tick.mark("page-jobs");
	clock = 120 + 61_000 + 400;
	const summary = tick.finish();
	assert.equal(summary.slowStep, "page-jobs");
	assert.equal(summary.slowMs, 61_000);
	assert.equal(summary.tickMs, 61_520);
	assert.deepEqual(
		summary.steps.map((s: { name: string }) => s.name),
		["pending", "page-jobs", "rest"],
	);
	assert.equal(logs.length, 1);
	assert.match(logs[0], /slow tick 61520ms — page-jobs took 61000ms/);
	assert.equal(lastDrainTiming(), summary);
	assert.deepEqual(drainTimingParams(summary), {
		drainMs: "61520",
		drainStep: "page-jobs",
		drainStepMs: "61000",
	});
});

test("a quick tick logs nothing and an empty tick still reports", () => {
	let clock = 0;
	const logs: string[] = [];
	const tick = startTick({ now: () => clock, log: (line: string) => logs.push(line) });
	clock = 30;
	tick.mark("pending");
	clock = 50;
	const summary = tick.finish();
	assert.equal(logs.length, 0);
	assert.equal(summary.slowStep, "pending");
	assert.equal(summarizeTick([]).slowStep, null);
	assert.deepEqual(drainTimingParams(null), {});
});

test("the pending route stores what the box reported and ignores an older image", () => {
	const params = new URLSearchParams({
		drainMs: "61520",
		drainStep: "page-jobs",
		drainStepMs: "61000",
	});
	assert.deepEqual(drainTimingColumns(params), {
		drain_tick_ms: 61_520,
		drain_slow_step: "page-jobs",
		drain_slow_ms: 61_000,
	});
	assert.deepEqual(drainTimingColumns(new URLSearchParams()), {});
	assert.deepEqual(drainTimingColumns(new URLSearchParams({ drainMs: "nope" })), {});
});
