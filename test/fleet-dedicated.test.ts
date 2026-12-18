/**
 * Dedicated AI Machine: warm-box pick, isolation helpers.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	DEFAULT_COUNTRY_DENYLIST,
	DEFAULT_SERVER_DENYLIST,
	parseCudaVersion,
	parseDiskGb,
	pickWarmSharedBox,
} from "../lib/fleet/dedicated";
import type { MachineView, OccupancyRow } from "../lib/fleet/types";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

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
		priceUsdPerHour: 0.09,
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

test("pickWarmSharedBox prefers idle GPU without occupancy", () => {
	const now = Date.now();
	const idle = machine({ instanceId: "idle", gpuMode: "idle", priceUsdPerHour: 0.09 });
	const busy = machine({ instanceId: "busy", gpuMode: "chrome" });
	const occupancy: OccupancyRow[] = [
		{
			userId: "x",
			instanceId: "busy",
			occupying: true,
			assignedAt: now,
			lastServedAt: null,
			jobsServedThisTurn: 1,
		},
	];
	assert.equal(
		pickWarmSharedBox([idle, busy, machine({ dedicatedUserId: "u" })], occupancy, now)
			?.instanceId,
		"idle",
	);
});

test("parse disk GB and CUDA version", () => {
	assert.equal(parseDiskGb("NVMe disk 247.3623046875GB"), 247.3623046875);
	assert.equal(parseDiskGb("SAMSUNG SSD SM841 2000GB"), 2000);
	assert.equal(parseDiskGb("mystery"), null);
	assert.equal(parseCudaVersion("12.4"), 12.04);
	assert.equal(parseCudaVersion("11.8"), 11.08);
	assert.equal(parseCudaVersion(null), null);
	assert.ok(DEFAULT_COUNTRY_DENYLIST.includes("HK"));
	assert.equal((DEFAULT_COUNTRY_DENYLIST as readonly string[]).includes("CN"), false);
	assert.equal((DEFAULT_COUNTRY_DENYLIST as readonly string[]).includes("UA"), false);
	assert.ok(DEFAULT_SERVER_DENYLIST.includes("106262"));
	assert.ok(DEFAULT_SERVER_DENYLIST.includes("106605"));
	assert.ok(DEFAULT_SERVER_DENYLIST.includes("114321"));
});

test("livestream runs only on LIVESTREAM_WORKER_URL", () => {
	const live = read("lib/livestream/worker.ts");
	assert.match(live, /LIVESTREAM_WORKER_URL/);
	assert.doesNotMatch(live, /loadMachines/);
	const rent = read("lib/fleet/rent.ts");
	assert.match(rent, /preferServerId/);
	assert.match(rent, /sshKey: cfg\.sshPublicKey/);
	const env = read("lib/fleet/env.ts");
	assert.doesNotMatch(env, /dedicatedUserId/);
});
