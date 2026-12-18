/**
 * Choosing a Clore box: exclusive occupy, Clore preferred, dedicated-to-others refused.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { MachineView, OccupancyRow } from "../lib/fleet/types";
import {
	canUseMachine,
	recommendInstanceId,
	requestedInstanceId,
	stampWorkerInstanceArgs,
} from "../lib/fleet/worker-select";
import { ALL_TOOLS } from "../lib/mcp/registry";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

function machine(partial: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "clore-a",
		provider: "clore",
		status: "ready",
		enabled: true,
		controlUrl: "https://a.example",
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
		features: {},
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

function occ(
	partial: Partial<OccupancyRow> & Pick<OccupancyRow, "userId" | "instanceId">,
): OccupancyRow {
	return {
		occupying: true,
		assignedAt: Date.now(),
		lastServedAt: null,
		jobsServedThisTurn: 0,
		...partial,
	};
}

test("worker_use is a public server tool (not support-only)", () => {
	const tool = ALL_TOOLS.find((t) => t.name === "worker_use");
	assert.equal(tool?.runtime, "server");
	assert.equal(typeof tool?.handler, "function");
	assert.match(String(tool?.description), /Occupy one GPU box/);
	assert.equal(
		read("lib/mcp/tools/worker-fleet.ts").includes('"worker_use"'),
		false,
		"worker_use is not in SUPPORT_OPS_TOOLS — any MCP key can pick a shared box",
	);
});

test("an idle Clore box is usable; Comfy, live, and someone else's dedicated box are not", () => {
	const now = Date.now();
	const idle = machine();
	assert.equal(
		canUseMachine({ machine: idle, occupancy: [], now, userId: "me" }),
		true,
	);
	assert.equal(
		canUseMachine({
			machine: machine({ gpuMode: "comfy" }),
			occupancy: [],
			now,
			userId: "me",
		}),
		false,
	);
	assert.equal(
		canUseMachine({
			machine: machine({ gpuMode: "llm" }),
			occupancy: [],
			now,
			userId: "me",
		}),
		false,
	);
	// The 27B box between questions: gpu_mode idle, but the note says language only.
	assert.equal(
		canUseMachine({
			machine: machine({ gpuMode: "idle", llmOnly: true }),
			occupancy: [],
			now,
			userId: "me",
		}),
		false,
	);
	assert.equal(
		canUseMachine({
			machine: machine({ livestreamMode: "live" }),
			occupancy: [],
			now,
			userId: "me",
		}),
		false,
	);
	assert.equal(
		canUseMachine({
			machine: machine({ dedicatedUserId: "other" }),
			occupancy: [],
			now,
			userId: "me",
		}),
		false,
	);
	assert.equal(
		canUseMachine({
			machine: machine({ dedicatedUserId: "me", instanceId: "mine" }),
			occupancy: [],
			now,
			userId: "me",
		}),
		true,
	);
});

test("a box that reported one context stays exclusive", () => {
	const now = Date.now();
	const m = machine({ maxContexts: 1, imageTag: "clore" });
	assert.equal(
		canUseMachine({
			machine: m,
			occupancy: [occ({ userId: "other", instanceId: "clore-a" })],
			now,
			userId: "me",
		}),
		false,
	);
	assert.equal(
		canUseMachine({
			machine: m,
			occupancy: [occ({ userId: "me", instanceId: "clore-a" })],
			now,
			userId: "me",
		}),
		true,
		"you can keep using a box you already occupy",
	);
});

test("any image shares up to the contexts it reported", () => {
	const now = Date.now();
	const other = [occ({ userId: "other", instanceId: "clore-a" })];
	// The image follows the GPU (a 12 GB card is browser-editor because it
	// cannot run Comfy). The share follows the room that image reported.
	assert.equal(
		canUseMachine({
			machine: machine({ maxContexts: 3, imageTag: "browser-editor" }),
			occupancy: other,
			now,
			userId: "me",
		}),
		true,
	);
	assert.equal(
		canUseMachine({
			machine: machine({ maxContexts: 3, imageTag: "clore" }),
			occupancy: other,
			now,
			userId: "me",
		}),
		true,
		"a non-editor image with room shares too",
	);
	assert.equal(
		canUseMachine({
			machine: machine({ maxContexts: 1, imageTag: "browser-editor" }),
			occupancy: other,
			now,
			userId: "me",
		}),
		false,
		"a share never exceeds the room the box said it has",
	);
	assert.equal(
		canUseMachine({
			machine: machine({ maxContexts: 3, gpuMode: "comfy", imageTag: "browser-editor" }),
			occupancy: [],
			now,
			userId: "me",
		}),
		false,
		"Comfy still takes the GPU alone",
	);
});

test("recommend prefers an idle Clore over Salad or a busy Clore", () => {
	const now = Date.now();
	const salad = machine({
		instanceId: "salad-env",
		provider: "salad",
		gpuMode: "idle",
	});
	const busy = machine({
		instanceId: "clore-busy",
		gpuMode: "chrome",
		contexts: 1,
	});
	const idle = machine({
		instanceId: "clore-idle",
		gpuMode: "idle",
	});
	assert.equal(
		recommendInstanceId({
			machines: [salad, busy, idle],
			occupancy: [occ({ userId: "x", instanceId: "clore-busy" })],
			now,
			userId: "me",
		}),
		"clore-idle",
	);
});

test("requestedInstanceId and stampWorkerInstanceArgs pin both public and internal keys", () => {
	assert.equal(requestedInstanceId({ instanceId: " clore-1 " }), "clore-1");
	assert.equal(requestedInstanceId({ __instanceId: "clore-2" }), "clore-2");
	assert.equal(requestedInstanceId({}), null);
	const stamped = stampWorkerInstanceArgs({ pipelineId: "p" }, "clore-1");
	assert.equal(stamped.instanceId, "clore-1");
	assert.equal(stamped.__instanceId, "clore-1");
	assert.equal(stamped.pipelineId, "p");
});

test("worker-only enqueue stamps __instanceId so other boxes skip the job", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /resolveWorkerEnqueuePin/);
	assert.match(relay, /liveOccupancyForUser/);
	assert.match(relay, /instance_id:/);
});
