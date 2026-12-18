/**
 * Background transcription: occupancy + unassigned-waiter rules.
 * Instance-counting WORKER_RESERVE_FOR_USERS is gone.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { effectiveBackgroundReserve } from "../lib/mcp/worker-background-grant";
import { shouldGrantBackground } from "../lib/fleet/scheduler";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("reserve collapsed to 0 — a 1-instance fleet transcribes when idle", () => {
	assert.equal(effectiveBackgroundReserve(1, 1), 0);
	assert.equal(
		shouldGrantBackground({
			thisInstanceOccupyingInteractive: false,
			unassignedInteractiveWaiting: false,
			gpuMode: "idle",
		}),
		true,
	);
});

test("interactive occupancy on this box blocks background", () => {
	assert.equal(
		shouldGrantBackground({
			thisInstanceOccupyingInteractive: true,
			unassignedInteractiveWaiting: false,
			gpuMode: "chrome",
		}),
		false,
	);
});

test("user waiting + other machine busy → no background grant", () => {
	assert.equal(
		shouldGrantBackground({
			thisInstanceOccupyingInteractive: false,
			unassignedInteractiveWaiting: true,
			gpuMode: "idle",
		}),
		false,
	);
});

test("pending delegates grant to assignForInstance", () => {
	const src = read("app/api/worker/pending/route.ts");
	assert.match(src, /assignForInstance\(/);
	assert.doesNotMatch(src, /WORKER_RESERVE_FOR_USERS/);
});

test("the worker yields idle background contexts when users are waiting", () => {
	const src = read("workers/ai-image-video/src/controller.mjs");
	assert.match(src, /yielding background ctx/);
	assert.match(src, /waitingForUsers/);
	assert.match(src, /bgInFlight/);
	assert.match(
		src,
		/backgroundDrain && !waitingForUsers/,
		"no new background context while interactive jobs are queued",
	);
	assert.match(
		src,
		/if \(!bgInFlight\)/,
		"do not start interactive in parallel with an in-flight transcription",
	);
});
