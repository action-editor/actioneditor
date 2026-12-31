/**
 * Fleet registry helpers: ready filter, occupancy pick, synthetic Salad machine.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	asMachine,
	listReadyMachinesFrom,
	markUnhealthy,
	pickMachine,
	releaseOccupancyFields,
	reviveBuriedSalad,
	statusAfterWorkerHeartbeat,
	syntheticSaladMachine,
} from "../lib/fleet/registry";
import { isLiveOccupancy } from "../lib/fleet/scheduler";
import { OCCUPANCY_LEASE_MS } from "../lib/fleet/types";
import { PRESENCE_WINDOW_MS, type MachineView, type OccupancyRow } from "../lib/fleet/types";
import { fakeTables } from "./helpers/fake-tables";

function machine(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "m1",
		provider: "clore",
		status: "ready",
		enabled: true,
		controlUrl: "https://m1.example",
		controlToken: "t",
		maxContexts: 1,
		gpuMode: "idle",
		contexts: 0,
		lastSeenAt: Date.now(),
		priceUsdPerHour: 0.4,
		gpuModel: "RTX 3090",
		gpuArch: "ampere",
		gpuCount: 1,
		vramGb: 24,
		cpuCores: 8,
		cpuModel: null,
		countryCode: "US",
		features: { render_export: "pass" },
		expireAt: null,
		retireAt: null,
		commissionedAt: Date.now(),
		commissionSeconds: 1200,
		spot: false,
		imageTag: null,
		appVersion: null,
		notes: null,
		...partial,
	};
}

test("worker heartbeat promotes provisioning, unhealthy, and terminated to ready", () => {
	assert.equal(statusAfterWorkerHeartbeat("provisioning"), "ready");
	assert.equal(statusAfterWorkerHeartbeat("unhealthy"), "ready");
	assert.equal(statusAfterWorkerHeartbeat("terminated"), "ready");
	assert.equal(statusAfterWorkerHeartbeat("ready"), "ready");
	assert.equal(statusAfterWorkerHeartbeat("warming"), "warming");
	assert.equal(statusAfterWorkerHeartbeat("draining"), "draining");
	assert.equal(reviveBuriedSalad("buried stale salad"), true);
	assert.equal(reviveBuriedSalad("transcribe replica"), false);
	assert.equal(reviveBuriedSalad(null), false);
});

test("warming machines are not ready even with a fresh heartbeat", () => {
	const now = Date.now();
	const ready = listReadyMachinesFrom(
		[machine({ status: "warming", lastSeenAt: now })],
		[],
		now,
	);
	assert.equal(ready.length, 0);
});

test("disabled / draining machines are skipped", () => {
	const now = Date.now();
	assert.equal(
		listReadyMachinesFrom([machine({ enabled: false })], [], now).length,
		0,
	);
	assert.equal(
		listReadyMachinesFrom([machine({ status: "draining" })], [], now).length,
		0,
	);
});

test("stale heartbeat is not ready", () => {
	const now = Date.now();
	assert.equal(
		listReadyMachinesFrom(
			[machine({ lastSeenAt: now - PRESENCE_WINDOW_MS - 1 })],
			[],
			now,
		).length,
		0,
	);
});

test("live occupancy wins pickMachine; history does not", () => {
	const now = Date.now();
	const m1 = machine({ instanceId: "m1", priceUsdPerHour: 0.9 });
	const m2 = machine({ instanceId: "m2", priceUsdPerHour: 0.2 });
	const live: OccupancyRow = {
		userId: "u",
		instanceId: "m1",
		occupying: true,
		assignedAt: now,
		lastServedAt: null,
		jobsServedThisTurn: 1,
	};
	assert.equal(
		pickMachine({ userId: "u", machines: [m1, m2], occupancy: [live], now })?.instanceId,
		"m1",
	);
	const history: OccupancyRow = { ...live, occupying: false, lastServedAt: now };
	assert.equal(
		pickMachine({ userId: "u", machines: [m1, m2], occupancy: [history], now })?.instanceId,
		"m2",
		"history is not occupancy — cheapest free box wins",
	);
});

test("Comfy-busy with contexts=0 is not free", () => {
	const now = Date.now();
	const ready = listReadyMachinesFrom(
		[machine({ gpuMode: "comfy", contexts: 0 })],
		[],
		now,
	);
	assert.equal(ready.length, 0);
});

test("playlist livestream stays in the render pool; live does not", () => {
	const now = Date.now();
	assert.equal(
		listReadyMachinesFrom(
			[machine({ livestreamMode: "playlist", gpuMode: "idle" })],
			[],
			now,
		).length,
		1,
	);
	assert.equal(
		listReadyMachinesFrom(
			[machine({ livestreamMode: "live", gpuMode: "chrome", contexts: 1 })],
			[],
			now,
		).length,
		0,
	);
});

test("price tie-break: cheapest free box wins", () => {
	const now = Date.now();
	const expensive = machine({ instanceId: "hi", priceUsdPerHour: 0.9 });
	const cheap = machine({ instanceId: "lo", priceUsdPerHour: 0.2 });
	assert.equal(
		pickMachine({ userId: "x", machines: [expensive, cheap], occupancy: [], now })
			?.instanceId,
		"lo",
	);
});

test("releaseOccupancy fields drop live occupancy immediately", () => {
	const now = Date.now();
	const fields = releaseOccupancyFields(now);
	assert.equal(fields.occupying, false);
	assert.equal(fields.jobs_served_this_turn, 0);
	const row = {
		userId: "u",
		instanceId: "m1",
		occupying: fields.occupying,
		assignedAt: Date.parse(fields.assigned_at),
		lastServedAt: Date.parse(fields.last_served_at),
		jobsServedThisTurn: fields.jobs_served_this_turn,
	};
	assert.equal(isLiveOccupancy(row, now), false);
	assert.ok(
		now - Date.parse(fields.assigned_at) >= OCCUPANCY_LEASE_MS,
		"assigned_at is expired so a flip back to occupying still is not live",
	);

	const ops = readFileSync(
		join(process.cwd(), "lib/fleet/ops.ts"),
		"utf8",
	);
	assert.ok(
		/releaseOccupancy[\s\S]{0,400}recycleMachine/.test(ops),
		"worker_use release recycles leftover Chrome after dropping the row",
	);
});

test("synthetic Salad env pair is machine zero", () => {
	const prevU = process.env.SALAD_WORKER_CONTROL_URL;
	const prevT = process.env.SALAD_CONTROL_TOKEN;
	process.env.SALAD_WORKER_CONTROL_URL = "https://salad.example";
	process.env.SALAD_CONTROL_TOKEN = "tok";
	try {
		const m = syntheticSaladMachine();
		assert.ok(m);
		assert.equal(m?.instanceId, "salad-env");
		assert.equal(m?.controlUrl, "https://salad.example");
	} finally {
		if (prevU === undefined) delete process.env.SALAD_WORKER_CONTROL_URL;
		else process.env.SALAD_WORKER_CONTROL_URL = prevU;
		if (prevT === undefined) delete process.env.SALAD_CONTROL_TOKEN;
		else process.env.SALAD_CONTROL_TOKEN = prevT;
	}
});

test("a machine told to be quiet is ready until then, and not once a call of the site found it gone", async () => {
	const now = Date.now();
	const iso = (ms: number) => new Date(now + ms).toISOString();
	const row = { instance_id: "m1", provider: "clore", status: "ready", enabled: true, control_url: "https://m1.example", control_token: "t", max_contexts: 1, last_seen_at: iso(-200_000), quiet_until: iso(100_000), reached_at: iso(-500_000) };
	const db = fakeTables({ worker_instances: [row, { ...row, instance_id: "m2", quiet_until: iso(-100_000) }] });
	const ready = () => listReadyMachinesFrom(db.tables.worker_instances.map((r) => asMachine(r, {}, now)), [], now).map((m) => m.instanceId);
	assert.deepEqual(ready(), ["m1"]);
	const { quietUntil, reachedAt } = asMachine(row, {}, now);
	assert.deepEqual([quietUntil, reachedAt], [now + 100_000, now - 500_000]);
	// A database that does not have the columns yet.
	const { quiet_until: _until, reached_at: _at, ...older } = row;
	assert.deepEqual([asMachine(older, {}, now).quietUntil, asMachine(older, {}, now).lastSeenAt], [undefined, now - 200_000]);

	await markUnhealthy("m1", "did not answer a call", db.client);
	const m1 = db.tables.worker_instances[0];
	assert.deepEqual([m1.status, m1.notes, m1.quiet_until, m1.reached_at], ["unhealthy", "did not answer a call", null, null]);
	assert.deepEqual(ready(), []);
});
