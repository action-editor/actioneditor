/**
 * A beat that brings nothing new does not rewrite the box's row while the row
 * was confirmed in the last 30 s (lib/fleet/worker-heartbeat.ts). Every beat
 * used to write it for the time alone, about two writes a second fleet-wide.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PRESENCE_WINDOW_MS } from "../lib/fleet/types";
import {
	HEARTBEAT_COMPARE_COLUMNS,
	HEARTBEAT_QUIET_WRITE_MS,
	heartbeatQuietMs,
	heartbeatWriteCanWait,
} from "../lib/fleet/worker-heartbeat";

const NOW = Date.parse("2026-11-13T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const existing = {
	status: "ready",
	last_seen_at: ago(12_000),
	bg_confirmed: true,
	contexts: 1,
	max_contexts: 4,
	ram_gb: "31.2",
	gpu_mode: "chrome",
	app_version: "abc123",
};
const beat = {
	last_seen_at: new Date(NOW).toISOString(),
	updated_at: new Date(NOW).toISOString(),
	bg_confirmed: true,
	contexts: 1,
	max_contexts: 4,
	ram_gb: 31.2,
	gpu_mode: "chrome",
	app_version: "abc123",
	drain_tick_ms: 840,
	drain_slow_step: "claims",
	drain_slow_ms: 310,
};

test("an unchanged beat on a recently confirmed row waits", () => {
	assert.equal(heartbeatWriteCanWait(existing, beat, NOW, HEARTBEAT_QUIET_WRITE_MS), true);
});

test("a row not confirmed for 30 s is written", () => {
	assert.equal(heartbeatWriteCanWait({ ...existing, last_seen_at: ago(30_000) }, beat, NOW, HEARTBEAT_QUIET_WRITE_MS), false);
	assert.equal(heartbeatWriteCanWait({ ...existing, last_seen_at: null }, beat, NOW, HEARTBEAT_QUIET_WRITE_MS), false);
});

test("any real change is written at once", () => {
	const q = HEARTBEAT_QUIET_WRITE_MS;
	assert.equal(heartbeatWriteCanWait(existing, { ...beat, contexts: 2 }, NOW, q), false);
	assert.equal(heartbeatWriteCanWait(existing, { ...beat, gpu_mode: "comfy" }, NOW, q), false);
	assert.equal(heartbeatWriteCanWait(existing, { ...beat, status: "ready" }, NOW, q), true);
	assert.equal(heartbeatWriteCanWait({ ...existing, status: "starting" }, { ...beat, status: "ready" }, NOW, q), false);
	assert.equal(heartbeatWriteCanWait(existing, { ...beat, enabled: true, notes: null }, NOW, q), false);
});

test("the quiet time is far inside the presence window, and 0 turns it off", () => {
	// A beat every 15 s plus the quiet time must stay well under what presence allows.
	assert.ok(HEARTBEAT_QUIET_WRITE_MS + 2 * 15_000 < PRESENCE_WINDOW_MS);
	assert.equal(heartbeatQuietMs({}), HEARTBEAT_QUIET_WRITE_MS);
	assert.equal(heartbeatQuietMs({ WORKER_HEARTBEAT_QUIET_MS: "0" }), 0);
	assert.equal(heartbeatWriteCanWait(existing, beat, NOW, 0), false);
});

test("the beat reads every column it compares", () => {
	const src = readFileSync(join(import.meta.dirname, "../lib/fleet/worker-heartbeat.ts"), "utf8");
	assert.ok(src.includes("${HEARTBEAT_COMPARE_COLUMNS}"));
	for (const column of ["max_contexts", "ram_gb", "gpu_mode", "livestream_mode", "driver_version", "llm_tier", "control_url", "app_version", "contexts", "bg_confirmed"]) {
		assert.ok(HEARTBEAT_COMPARE_COLUMNS.includes(column), column);
	}
});
