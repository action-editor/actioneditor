/**
 * Plan step 5: ComfyUI work in fair turns across users, so one person's
 * batch never holds up someone else's single job.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { assignForInstance, fairComfyOrder } from "../lib/fleet/scheduler";
import type { MachineView, OccupancyRow, PendingJob } from "../lib/fleet/types";

function comfyBox(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "m1",
		provider: "clore",
		providerServerId: "120877",
		imageFamily: "ai-image-video",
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
		features: { comfy_image_edit: "pass", comfy_install: "pass" },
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

const still = (id: string, userId: string, createdAt: number): PendingJob => ({
	id,
	userId,
	tool: "editor_compose_image",
	args: { prompt: id },
	createdAt,
});

test("turns go every user's first job, then every user's second", () => {
	const jobs = [
		{ jobId: "a1", userId: "a" },
		{ jobId: "a2", userId: "a" },
		{ jobId: "a3", userId: "a" },
		{ jobId: "b1", userId: "b" },
		{ jobId: "c1", userId: "c" },
		{ jobId: "c2", userId: "c" },
	];
	const created: Record<string, number> = { a1: 1, a2: 2, a3: 3, b1: 10, c1: 20, c2: 21 };
	const order = fairComfyOrder(jobs, (j) => ({ createdAt: created[j.jobId] ?? 0, trial: false }));
	assert.deepEqual(
		order.map((j) => j.jobId),
		["a1", "b1", "c1", "a2", "c2", "a3"],
	);
});

test("free-credit work waits behind paid work at the same turn, never behind a later turn", () => {
	const jobs = [
		{ jobId: "free1", userId: "free" },
		{ jobId: "free2", userId: "free" },
		{ jobId: "paid1", userId: "paid" },
		{ jobId: "paid2", userId: "paid" },
	];
	const order = fairComfyOrder(jobs, (j) => ({ createdAt: 0, trial: j.userId === "free" }));
	assert.deepEqual(
		order.map((j) => j.jobId),
		["paid1", "free1", "paid2", "free2"],
	);
});

test("a batch on the box does not hold up the next user's one job", () => {
	const now = Date.now();
	const box = comfyBox();
	// A holds the box's Comfy lease and queued three; B queued one after them.
	const occupancy: OccupancyRow[] = [
		{
			userId: "a",
			instanceId: "m1",
			occupying: true,
			assignedAt: now - 60_000,
			lastServedAt: now - 60_000,
			jobsServedThisTurn: 1,
			jobClass: "comfy_interactive",
		},
	];
	const result = assignForInstance({
		instanceId: "m1",
		machine: box,
		machines: [box],
		occupancy,
		interactiveJobs: [
			still("a1", "a", now - 5_000),
			still("a2", "a", now - 4_000),
			still("a3", "a", now - 3_000),
			still("b1", "b", now - 1_000),
		],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.deepEqual(
		result.comfyJobs.map((j) => j.jobId),
		["a1", "b1", "a2", "a3"],
	);
});

test("with no one else waiting, the box keeps taking the same user's next job", () => {
	const now = Date.now();
	const box = comfyBox();
	const result = assignForInstance({
		instanceId: "m1",
		machine: box,
		machines: [box],
		occupancy: [],
		interactiveJobs: [still("a1", "a", now - 2_000), still("a2", "a", now - 1_000)],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	assert.deepEqual(
		result.comfyJobs.map((j) => j.jobId),
		["a1", "a2"],
	);
});
