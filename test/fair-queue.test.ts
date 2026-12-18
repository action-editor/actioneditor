/**
 * Fair queue: last_served_at order, yield after quantum, bulk submitter
 * does not grow the fleet.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	assignForInstance,
	contendingUsers,
	shouldYieldQuantum,
} from "../lib/fleet/scheduler";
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

function jobsFor(userId: string, n: number): PendingJob[] {
	return Array.from({ length: n }, (_, i) => ({
		id: `${userId}-${i}`,
		userId,
		tool: "template_render_video",
		args: {},
		createdAt: i,
	}));
}

test("B is next after A's current job, not after A's hundredth", () => {
	const now = Date.now();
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
	const result = assignForInstance({
		instanceId: "m1",
		machine: machine({ contexts: 1 }),
		machines: [machine()],
		occupancy,
		interactiveJobs: [...jobsFor("a", 100), ...jobsFor("b", 1)],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.equal(result.yield, true);
	assert.ok(result.occupancyUpdates.some((u) => u.op === "yield" && u.userId === "a"));
	assert.equal(result.users.filter((u) => u.userId === "b").length, 0);

	const afterYield: OccupancyRow[] = [
		{
			userId: "a",
			instanceId: "m1",
			occupying: false,
			assignedAt: now,
			lastServedAt: now,
			jobsServedThisTurn: 0,
		},
	];
	const next = assignForInstance({
		instanceId: "m1",
		machine: machine(),
		machines: [machine()],
		occupancy: afterYield,
		interactiveJobs: [...jobsFor("a", 99), ...jobsFor("b", 1)],
		backgroundJobs: [],
		now: now + 1,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.ok(next.occupancyUpdates.some((u) => u.op === "occupy" && u.userId === "b"));
	assert.ok(next.users.some((u) => u.userId === "b"));
});

test("quantum is honoured only when waiters exceed free slots", () => {
	assert.equal(
		shouldYieldQuantum({
			jobsServedThisTurn: 1,
			assignedAt: 0,
			now: 10_000,
			quantumJobs: 1,
			quantumSec: 0,
			waitingExceedsFreeSlots: false,
		}),
		false,
	);
});

test("A alone with any number of jobs is not a scale-up signal", () => {
	const now = Date.now();
	const ids = contendingUsers({
		interactiveUserIds: Array(100).fill("a"),
		occupancy: [
			{
				userId: "a",
				instanceId: "m1",
				occupying: true,
				assignedAt: now,
				lastServedAt: null,
				jobsServedThisTurn: 1,
			},
		],
		now,
	});
	assert.deepEqual(ids, []);
});
