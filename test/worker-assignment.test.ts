/**
 * Occupancy leases: one machine per (user, job class), stealable when expired,
 * full/warming/draining get no new users.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { assignForInstance, isLiveOccupancy, OCCUPANCY_LEASE_MS } from "../lib/fleet/scheduler";
import type { MachineView, OccupancyRow, PendingJob } from "../lib/fleet/types";

function machine(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "m1",
		provider: "salad",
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
		features: { render_export: "pass", llm_qwen9b: "pass" },
		expireAt: null,
		retireAt: null,
		commissionedAt: Date.now(),
		commissionSeconds: 1200,
		spot: false,
		imageTag: "browser-editor",
		appVersion: null,
		notes: null,
		...partial,
	};
}

function job(userId: string): PendingJob {
	return {
		id: `${userId}-1`,
		userId,
		tool: "template_render_video",
		args: {},
		createdAt: Date.now(),
	};
}

test("expired occupying lease is stealable", () => {
	const now = 10_000_000;
	const row: OccupancyRow = {
		userId: "a",
		instanceId: "m1",
		occupying: true,
		assignedAt: now - OCCUPANCY_LEASE_MS - 1,
		lastServedAt: now - OCCUPANCY_LEASE_MS - 1,
		jobsServedThisTurn: 2,
	};
	assert.equal(isLiveOccupancy(row, now), false);
	const m2 = machine({ instanceId: "m2" });
	const result = assignForInstance({
		instanceId: "m2",
		machine: m2,
		machines: [machine(), m2],
		occupancy: [row],
		interactiveJobs: [job("a")],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.ok(result.occupancyUpdates.some((u) => u.op === "occupy" && u.userId === "a"));
});

test("fresh occupying lease is live", () => {
	const now = 10_000_000;
	const row: OccupancyRow = {
		userId: "a",
		instanceId: "m1",
		occupying: true,
		assignedAt: now - 1000,
		lastServedAt: null,
		jobsServedThisTurn: 0,
	};
	assert.equal(isLiveOccupancy(row, now), true);
});

test("two instances polling one user get one lease", () => {
	const now = Date.now();
	const m1 = machine({ instanceId: "m1" });
	const m2 = machine({ instanceId: "m2" });
	const first = assignForInstance({
		instanceId: "m1",
		machine: m1,
		machines: [m1, m2],
		occupancy: [],
		interactiveJobs: [job("a")],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.ok(first.occupancyUpdates.some((u) => u.op === "occupy" && u.userId === "a"));
	const occupancy: OccupancyRow[] = [
		{
			userId: "a",
			instanceId: "m1",
			occupying: true,
			assignedAt: now,
			lastServedAt: null,
			jobsServedThisTurn: 1,
		},
	];
	const second = assignForInstance({
		instanceId: "m2",
		machine: m2,
		machines: [m1, m2],
		occupancy,
		interactiveJobs: [job("a")],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(second.users.length, 0);
	assert.equal(second.occupancyUpdates.length, 0);
});

test("warming and draining instances get no new users", () => {
	const now = Date.now();
	for (const status of ["warming", "draining", "unhealthy"] as const) {
		const m = machine({ status });
		const result = assignForInstance({
			instanceId: "m1",
			machine: m,
			machines: [m],
			occupancy: [],
			interactiveJobs: [job("a")],
			backgroundJobs: [],
			now,
			quantumJobs: 1,
			quantumSec: 0,
		});
		assert.equal(result.users.length, 0, status);
		assert.equal(
			result.occupancyUpdates.filter((u) => u.op === "occupy").length,
			0,
			status,
		);
	}
});
