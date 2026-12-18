/**
 * Fleet activity labels + instance pin + support-ops tool filter.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deriveFleetActivity } from "../lib/fleet/activity";
import {
	chromeOpenJobMessage,
	chromeOpenStampApplies,
	isChromeOpenJobMessage,
	jobPinnedToInstance,
} from "../lib/fleet/chrome-open";
import { visibleOnFleetConsole } from "../lib/fleet/registry";
import { assignForInstance, jobsForInstance, pinnedInstanceId } from "../lib/fleet/scheduler";
import { listToolDescriptors, ALL_TOOLS, SUPPORT_OPS_TOOLS } from "../lib/mcp/registry";
import type { MachineView, OccupancyRow, PendingJob } from "../lib/fleet/types";

const read = (p: string) => readFileSync(p, "utf8");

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
		livestreamMode: "off",
		...partial,
	};
}

test("activity: live compositor, comfy, chrome, idle", () => {
	const now = Date.now();
	const base = {
		status: "ready" as const,
		enabled: true,
		gpuMode: "idle" as const,
		contexts: 0,
		lastSeenAt: now,
		now,
	};
	assert.equal(
		deriveFleetActivity({ ...base, livestreamMode: "live" }).kind,
		"livestream_live",
	);
	assert.equal(
		deriveFleetActivity({ ...base, gpuMode: "comfy" }).kind,
		"comfy",
	);
	assert.equal(
		deriveFleetActivity({ ...base, gpuMode: "chrome", contexts: 1 }).kind,
		"chrome",
	);
	assert.equal(
		deriveFleetActivity({ ...base, gpuMode: "llm" }).kind,
		"llm",
	);
	assert.equal(
		deriveFleetActivity({ ...base, gpuMode: "llm" }).label,
		"Qwen 3.8 27B",
	);
	assert.equal(deriveFleetActivity(base).kind, "idle");
	const failed = deriveFleetActivity({
		...base,
		gpuMode: "chrome",
		contexts: 0,
		chromeError: "page.goto: Timeout 60000ms exceeded",
	});
	assert.equal(failed.label, "Chrome failed");
	assert.match(failed.detail, /Timeout 60000ms/);
	assert.equal(
		deriveFleetActivity({
			...base,
			gpuMode: "chrome",
			contexts: 1,
			chromeError: "stale",
		}).kind,
		"chrome",
	);
	assert.equal(
		deriveFleetActivity({ ...base, lastSeenAt: now - 120_000 }).kind,
		"offline",
	);
});

test("a chrome open failure is pinned onto that box's pending job", () => {
	const message = chromeOpenJobMessage("page.goto: Timeout 60000ms exceeded");
	assert.equal(isChromeOpenJobMessage(message), true);
	assert.equal(
		jobPinnedToInstance(
			{ instance_id: "clore-109980", args: { __instanceId: "clore-109980" } },
			"clore-109980",
		),
		true,
	);
	assert.equal(
		jobPinnedToInstance(
			{ instance_id: "clore-109980", args: { __instanceId: "clore-other" } },
			"clore-109980",
		),
		false,
	);
});

test("a chrome open failure stays off the language jobs on that box", () => {
	const pinned = { instance_id: "clore-109980", args: { __instanceId: "clore-109980" } };
	assert.equal(chromeOpenStampApplies({ ...pinned, tool: "generate_run" }, "clore-109980"), true);
	assert.equal(chromeOpenStampApplies({ ...pinned, tool: "director_ask" }, "clore-109980"), false);
	assert.equal(
		chromeOpenStampApplies({ ...pinned, tool: "generate_social_meta" }, "clore-109980"),
		false,
	);
	assert.equal(chromeOpenStampApplies({ ...pinned, tool: null }, "clore-109980"), true);
	assert.equal(chromeOpenStampApplies({ ...pinned, tool: "generate_run" }, "clore-other"), false);
});

test("chrome open failures count until a page stays up", async () => {
	const mod = await import("../workers/ai-image-video/src/chrome-open-error.mjs");
	mod.noteChromeOpenSuccess();
	assert.equal(mod.chromeOpenFailure(), null);
	mod.noteChromeOpenFailure("page.goto timeout", "user-1");
	mod.noteChromeOpenFailure("page.goto timeout", "user-1");
	assert.equal(mod.chromeOpenFailure()?.failures, 2);
	assert.equal(mod.chromeOpenFailure()?.userId, "user-1");
	mod.noteChromeOpenSuccess();
	assert.equal(mod.chromeOpenFailure(), null);
});

test("__instanceId pin only assigns to that box", () => {
	const now = Date.now();
	const pinned: PendingJob = {
		id: "j1",
		userId: "u1",
		tool: "source_transcribe",
		args: { __instanceId: "m2" },
		createdAt: now,
	};
	assert.equal(pinnedInstanceId(pinned.args), "m2");
	assert.equal(jobsForInstance([pinned], "m1").length, 0);
	assert.equal(jobsForInstance([pinned], "m2").length, 1);

	const m1 = machine({ instanceId: "m1" });
	const assigned = assignForInstance({
		instanceId: "m1",
		machine: m1,
		machines: [m1, machine({ instanceId: "m2" })],
		occupancy: [] as OccupancyRow[],
		interactiveJobs: [pinned],
		backgroundJobs: [],
		now,
		quantumJobs: 3,
		quantumSec: 120,
	});
	assert.equal(assigned.users.length, 0);
	assert.equal(assigned.comfyJobs.length, 0);
});

test("support ops tools are omitted unless includeSupportOps", () => {
	for (const name of SUPPORT_OPS_TOOLS) {
		assert.ok(ALL_TOOLS.some((t) => t.name === name), name);
	}
	const hidden = listToolDescriptors({ includeLivestream: false });
	assert.equal(hidden.some((t) => SUPPORT_OPS_TOOLS.has(t.name)), false);
	assert.equal(hidden.some((t) => t.name === "livestream_start"), false);
	assert.ok(hidden.some((t) => t.name === "livestream_playlist_add"));
	const shown = listToolDescriptors({ includeLivestream: true, includeSupportOps: true });
	assert.ok(shown.some((t) => t.name === "worker_fleet"));
	assert.ok(shown.some((t) => t.name === "worker_test"));
	assert.ok(shown.some((t) => t.name === "worker_rtmp"));
	assert.ok(shown.some((t) => t.name === "worker_dedicate"));
	assert.ok(shown.some((t) => t.name === "worker_cordon"));
	assert.ok(shown.some((t) => t.name === "worker_llm"));
	assert.ok(SUPPORT_OPS_TOOLS.has("worker_llm"));
	assert.ok(SUPPORT_OPS_TOOLS.has("worker_cordon"));
});

test("fleet console hides stale Salad and keeps Clore", () => {
	assert.equal(visibleOnFleetConsole({ provider: "clore", status: "provisioning" }), true);
	assert.equal(visibleOnFleetConsole({ provider: "clore", status: "unhealthy" }), true);
	assert.equal(visibleOnFleetConsole({ provider: "salad", status: "unhealthy" }), false);
	assert.equal(visibleOnFleetConsole({ provider: "salad", status: "ready" }), true);
	assert.equal(visibleOnFleetConsole({ provider: "manual", status: "ready" }), true);
	assert.equal(visibleOnFleetConsole({ provider: "clore", status: "terminated" }), false);
});

test("heartbeat writes the row; chrome claim stamps instance_id", () => {
	const heartbeat = read("lib/fleet/worker-heartbeat.ts");
	assert.match(heartbeat, /statusAfterWorkerHeartbeat/);
	assert.match(heartbeat, /imageRebuildDetected/);
	assert.match(heartbeat, /resetMachineCapabilities/);
	assert.match(heartbeat, /weightFeatureStamps/);
	assert.match(heartbeat, /\.update\(row\)\s*\.eq\("instance_id"/);
	assert.doesNotMatch(heartbeat, /upsert\(row/);
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /writeWorkerHeartbeat/);
	assert.match(read("app/api/worker/heartbeat/route.ts"), /writeWorkerHeartbeat/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /fetchWorkerHeartbeat/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /falling back to pending/);
	const jobs = read("app/api/mcp/jobs/route.ts");
	assert.match(jobs, /instance_id/);
	assert.match(jobs, /reason: "instance"/);
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /__instanceId/);
	assert.match(client, /__workerInstanceId/);
	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.doesNotMatch(rest, /\/control\/mine/);
	assert.match(rest, /\/control\/reload-pages/);
	assert.match(rest, /\/control\/selftest/);
});
