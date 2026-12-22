/**
 * The box times each drain-tick step and reports the slowest in its poll.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	drainTimingParams,
	lastDrainTiming,
	OPEN_TICK_REPORT_MS,
	openDrainTick,
	openTickParams,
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

test("a tick stuck past a minute is reported as it stands, with the jobs it was handed", () => {
	let clock = 0;
	const tick = startTick({ now: () => clock, log: () => {} });
	clock = 200;
	tick.mark("pending");
	tick.handed(["74df9787-c9dc-4d8b-b58c-17eacd1a46c0", "e1ebba35-9b82-438a-a6b6-2e0c88ae1b3d", null]);
	clock = 1_200;
	tick.mark("editor-sessions");
	const finished = { tickMs: 900, slowStep: "pending", slowMs: 800, steps: [], finishedAt: 0 };
	// Under a minute: the last finished tick stands.
	clock = 30_000;
	assert.deepEqual(drainTimingParams(finished), { drainMs: "900", drainStep: "pending", drainStepMs: "800" });
	clock = 90_000;
	assert.deepEqual(openTickParams(), {
		drainMs: "90000",
		drainStep: "open after editor-sessions · 74df9787,e1ebba35",
		drainStepMs: "88800",
	});
	assert.deepEqual(drainTimingParams(finished), openTickParams());
	tick.finish();
	assert.equal(openDrainTick(), null);
	assert.deepEqual(drainTimingParams(finished), { drainMs: "900", drainStep: "pending", drainStepMs: "800" });
});

test("the reported step fits the column", () => {
	let clock = 0;
	const tick = startTick({ now: () => clock, log: () => {} });
	tick.handed(Array.from({ length: 12 }, (_, i) => `${String(i).padStart(8, "0")}-rest`));
	clock = OPEN_TICK_REPORT_MS;
	const step = openTickParams()?.drainStep ?? "";
	assert.ok(step.length <= 64, step);
	assert.ok(step.startsWith("open after start · 00000000,"), step);
	assert.ok(step.endsWith("…"));
	tick.finish();
});
