/**
 * The per-device circuit breaker (lib/mcp/device-circuit-breaker.ts).
 *
 * Two heavy failures of one class in ten minutes degrade the device for that
 * class for thirty minutes: dispatch stops counting it as capable, the tab
 * stops claiming, and a success closes the breaker again. The state is stored
 * as JSON on the device row and in the tab, so parsing is defensive.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { deviceCanHandle } from "../lib/mcp/device-capability-routing";
import {
	FAILURE_WINDOW_MS,
	TRIP_MS,
	degradedClasses,
	degradedUntil,
	isDegraded,
	parseBreakerState,
	recordFailure,
	recordSuccess,
} from "../lib/mcp/device-circuit-breaker";
import { schemaColumn } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const T0 = 1_700_000_000_000;

test("one failure is a bad day; two in ten minutes trip the breaker", () => {
	let s = recordFailure({}, "model", T0);
	assert.equal(isDegraded(s, "model", T0), false);
	s = recordFailure(s, "model", T0 + 60_000);
	assert.equal(isDegraded(s, "model", T0 + 60_000), true);
	assert.deepEqual(degradedClasses(s, T0 + 60_000), ["model"]);
	assert.equal(degradedUntil(s, "model", T0 + 60_000), T0 + 60_000 + TRIP_MS);
	// Other classes are untouched.
	assert.equal(isDegraded(s, "gpu", T0 + 60_000), false);
});

test("failures outside the window do not add up", () => {
	let s = recordFailure({}, "gpu", T0);
	s = recordFailure(s, "gpu", T0 + FAILURE_WINDOW_MS + 1);
	assert.equal(isDegraded(s, "gpu", T0 + FAILURE_WINDOW_MS + 1), false);
});

test("the breaker closes after thirty minutes, or on a success", () => {
	let s = recordFailure(recordFailure({}, "render", T0), "render", T0 + 1);
	assert.equal(isDegraded(s, "render", T0 + TRIP_MS - 1), true);
	assert.equal(isDegraded(s, "render", T0 + 1 + TRIP_MS), false);
	s = recordSuccess(s, "render");
	assert.equal(isDegraded(s, "render", T0 + 2), false);
	assert.deepEqual(degradedClasses(s, T0 + 2), []);
});

test("stored JSON is parsed defensively", () => {
	assert.deepEqual(parseBreakerState(null), {});
	assert.deepEqual(parseBreakerState("nope"), {});
	assert.deepEqual(parseBreakerState({ bogus: { failures: [T0] } }, T0), {});
	const s = parseBreakerState(
		{ model: { failures: [T0, "x", T0 + 1], trippedAt: T0 + 1 }, gpu: { failures: [], trippedAt: null } },
		T0 + 2,
	);
	assert.deepEqual(Object.keys(s), ["model"]);
	assert.equal(isDegraded(s, "model", T0 + 2), true);
	// An ancient trip has expired by the time it is read back.
	assert.deepEqual(parseBreakerState({ model: { failures: [], trippedAt: T0 } }, T0 + TRIP_MS + 1), {});
});

test("a degraded or critical device is not asked for that class", () => {
	assert.equal(deviceCanHandle("model", { degraded: ["model"] }, "source_transcribe"), false);
	assert.equal(deviceCanHandle("gpu", { degraded: ["model"], webgpu: true }, "editor_generate_image"), true);
	assert.equal(deviceCanHandle("model", { pressure: "critical" }, "source_transcribe"), false);
	assert.equal(deviceCanHandle("gpu", { pressure: "critical", webgpu: true }, "editor_generate_image"), false);
	assert.equal(deviceCanHandle("render", { pressure: "critical", tier: "high", cpuCores: 16, memoryGb: 32 }), false);
	assert.equal(deviceCanHandle("light", { pressure: "critical", degraded: ["model", "gpu", "render"] }), true);
});

test("the budget decides a model job: what the tool needs less what is resident", () => {
	const GB = 1024 ** 3;
	// 700 MB Whisper does not fit in 500 MB of headroom...
	assert.equal(
		deviceCanHandle("model", { budgetBytes: 4 * GB, loadedBytes: 3.5 * GB }, "source_transcribe"),
		false,
	);
	// ...unless Whisper is already loaded.
	assert.equal(
		deviceCanHandle("model", { budgetBytes: 4 * GB, loadedBytes: 3.5 * GB, ready: ["whisper:small"] }, "source_transcribe"),
		true,
	);
	// An LLM job counts the reported LLM bytes, or 3 GB when none is reported.
	assert.equal(deviceCanHandle("model", { budgetBytes: 4 * GB, loadedBytes: 2 * GB }, "generate_social_meta"), false);
	assert.equal(
		deviceCanHandle("model", { budgetBytes: 4 * GB, loadedBytes: 2 * GB, llmBytes: 1.5 * GB }, "generate_social_meta"),
		true,
	);
	// Unreported figures fail open.
	assert.equal(deviceCanHandle("model", { budgetBytes: 4 * GB }, "generate_social_meta"), true);
	assert.equal(deviceCanHandle("model", {}, "generate_social_meta"), true);
});

test("the server writes the breaker, dispatch reads it, and the tab keeps its own", () => {
	const route = read("app/api/worker/jobs/route.ts");
	assert.match(route, /recordDeviceFailure\(/);
	assert.match(route, /recent_failures/);
	assert.match(route, /isRetryableBrowserError\(msg\)/, "only environmental failures count");
	// The device loader the relay and the vision fallback share (lib/mcp/online-devices.ts).
	const devices = read("lib/mcp/online-devices.ts");
	assert.match(devices, /select\("capabilities, recent_failures"\)/);
	assert.match(devices, /degradedClasses\(parseBreakerState\(row\.recent_failures/);
	assert.match(read("lib/mcp/relay.ts"), /import \{ onlineDeviceCapabilities \} from "\.\/online-devices";/);
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /export function canRunToolHere/);
	assert.match(client, /!canRunToolHere\(job\.tool\)/, "isRunnableHere consults it");
	assert.match(client, /noteJobFailure\(job\.tool, err\)/);
	assert.match(client, /noteJobSuccess\(job\.tool\)/);
	// Pinned work is still taken: a session job has nowhere else to run.
	assert.match(client, /!jobSessionId\(job\.args\) &&\s*!canRunToolHere/);
	// Budget and pressure refusals wait for enforcement; the breaker does not.
	assert.match(client, /if \(breakerOpen\(demand\)\) return false;\s*if \(getEnforceMode\(\) === "observe"\) return true;/);
	// Nullable, no default: null means no failures.
	assert.equal(schemaColumn("device_sessions", "recent_failures"), '"recent_failures" "jsonb"');
});
