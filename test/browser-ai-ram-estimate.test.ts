/**
 * The RAM ceiling ladder (lib/browser-ai/ram-estimate.ts).
 *
 * `deviceMemory` stops at 8, so every signal here exists to tell a 16 GB or
 * 64 GB machine apart from an 8 GB one. Each source must only ever raise a
 * floor, and only an override may set the figure.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	CROWD_PRIOR_MIN_DEVICES,
	INITIAL_STAIRCASE,
	STAIRCASE_CAP_BYTES,
	STAIRCASE_MIN_GAP_MS,
	STAIRCASE_PAUSE_MS,
	STAIRCASE_STEP_BYTES,
	applyStaircaseResult,
	combineRamEstimate,
	crowdPrior,
	devicePriorGroup,
	gpuMemoryHint,
	gpuNameRamFloor,
	heapLimitRamFloor,
	nextProvenCeiling,
	staircaseDecision,
} from "../lib/browser-ai/ram-estimate";
import { GB } from "../lib/browser-ai/types";

test("heap limit class: ~2 GB is an 8 GB machine, ~4 GB is 16 GB or more", () => {
	assert.equal(heapLimitRamFloor(2.1 * GB), 8 * GB);
	assert.equal(heapLimitRamFloor(4.1 * GB), 16 * GB);
	assert.equal(heapLimitRamFloor(1.0 * GB), 4 * GB);
	assert.equal(heapLimitRamFloor(0.5 * GB), 2 * GB);
	assert.equal(heapLimitRamFloor(null), null);
	assert.equal(heapLimitRamFloor(0), null);
});

test("GPU name table", () => {
	assert.deepEqual(gpuMemoryHint("Apple M3 Pro"), { unifiedRamBytes: 18 * GB });
	assert.deepEqual(gpuMemoryHint("Apple M2 Max"), { unifiedRamBytes: 32 * GB });
	assert.deepEqual(gpuMemoryHint("Apple M1"), { unifiedRamBytes: 8 * GB });
	assert.deepEqual(
		gpuMemoryHint(
			"ANGLE (Apple, ANGLE Metal Renderer: Apple M4 Pro, Unspecified Version)",
		),
		{
			unifiedRamBytes: 24 * GB,
		},
	);
	assert.deepEqual(
		gpuMemoryHint(
			"ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 (0x00002786) Direct3D11 vs_5_0 ps_5_0, D3D11)",
		),
		{
			vramBytes: 12 * GB,
		},
	);
	assert.deepEqual(gpuMemoryHint("NVIDIA GeForce RTX 3090"), {
		vramBytes: 24 * GB,
	});
	assert.equal(gpuMemoryHint("Intel(R) UHD Graphics 630"), null);
	assert.equal(gpuMemoryHint(null), null);
	assert.equal(gpuNameRamFloor("Apple M3 Max"), 36 * GB);
	assert.equal(
		gpuNameRamFloor("NVIDIA GeForce RTX 4090"),
		16 * GB,
		"a big card implies a 16 GB desktop",
	);
	assert.equal(
		gpuNameRamFloor("NVIDIA GeForce GTX 1050"),
		null,
		"a small card says nothing",
	);
});

test("combination: an override wins outright", () => {
	const over = combineRamEstimate({
		overrideBytes: 12 * GB,
		deviceMemoryGb: 8,
		heapLimitBytes: 4 * GB,
		provenBytes: 3 * GB,
	});
	assert.equal(over.source, "override");
	assert.equal(over.bytes, 12 * GB);
});

test("combination: below the cap, deviceMemory stands and floors cannot raise it", () => {
	const r = combineRamEstimate({
		deviceMemoryGb: 4,
		heapLimitBytes: 4 * GB,
		renderer: "Apple M3 Max",
		crowdPriorBytes: 20 * GB,
	});
	assert.equal(r.bytes, 4 * GB);
	assert.equal(r.source, "deviceMemory");
	assert.equal(r.atDeviceMemoryCap, false);
});

test("combination: at the cap, the largest floor wins and names its source", () => {
	const heapOnly = combineRamEstimate({
		deviceMemoryGb: 8,
		heapLimitBytes: 4 * GB,
	});
	assert.equal(heapOnly.bytes, 16 * GB);
	assert.equal(heapOnly.source, "heap-limit");
	assert.equal(heapOnly.atDeviceMemoryCap, true);

	const gpu = combineRamEstimate({
		deviceMemoryGb: 8,
		heapLimitBytes: 4 * GB,
		renderer: "Apple M2 Max",
	});
	assert.equal(gpu.bytes, 32 * GB);
	assert.equal(gpu.source, "gpu-table");

	const crowd = combineRamEstimate({
		deviceMemoryGb: 8,
		heapLimitBytes: 4 * GB,
		crowdPriorBytes: 20 * GB,
	});
	assert.equal(crowd.source, "crowd-prior");
	assert.equal(crowd.bytes, 20 * GB);

	const stairs = combineRamEstimate({
		deviceMemoryGb: 8,
		heapLimitBytes: 2 * GB,
		staircaseBytes: 11 * GB,
	});
	assert.equal(stairs.source, "staircase");
	assert.equal(stairs.confidence, "high");

	const proven = combineRamEstimate({ deviceMemoryGb: 8, provenBytes: 9 * GB });
	assert.equal(proven.source, "proven");
	assert.ok(
		proven.floors.some((f) => f.source === "deviceMemory"),
		"the cap is listed as a floor",
	);
});

test("combination: a heap-limit floor below the cap does not pull the estimate under 8 GB", () => {
	const r = combineRamEstimate({ deviceMemoryGb: 8, heapLimitBytes: 2 * GB });
	assert.equal(r.bytes, 8 * GB);
});

test("combination: nothing known is the 8 GB default at low confidence", () => {
	const r = combineRamEstimate({});
	assert.equal(r.bytes, 8 * GB);
	assert.equal(r.source, "default");
	assert.equal(r.confidence, "low");
});

test("crowd prior needs 20 devices and returns the 25th percentile", () => {
	assert.equal(crowdPrior([1, 2, 3]), null);
	const values = Array.from(
		{ length: CROWD_PRIOR_MIN_DEVICES },
		(_, i) => (i + 1) * GB,
	);
	assert.equal(crowdPrior(values), 5 * GB, "index floor((20-1)*0.25)=4 → 5 GB");
	assert.equal(
		crowdPrior([...values, 0, -1, Number.NaN]),
		5 * GB,
		"junk is ignored",
	);
});

test("device prior group strips ANGLE noise and classes the heap", () => {
	const g = devicePriorGroup({
		renderer:
			"ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)",
		heapLimitBytes: 4 * GB,
		platform: "macOS",
	});
	assert.equal(g, "macos|16g|apple m2");
	assert.equal(
		devicePriorGroup({ renderer: null, heapLimitBytes: null, platform: null }),
		"unknown|heap?|unknown",
	);
});

const idleCtx = {
	now: 10_000_000,
	isMobile: false,
	visible: true,
	idleMs: 60_000,
	pressure: "ok" as const,
	anyLeaseActive: false,
	saveData: false,
	currentEstimateBytes: 8 * GB,
};

test("staircase: qualifying idle window probes one step above the current estimate", () => {
	const d = staircaseDecision(INITIAL_STAIRCASE, idleCtx);
	assert.deepEqual(d, {
		action: "probe",
		targetBytes: 8 * GB + STAIRCASE_STEP_BYTES,
	});
});

test("staircase: every disqualifier skips with a reason", () => {
	const reasons = [
		staircaseDecision(INITIAL_STAIRCASE, { ...idleCtx, isMobile: true }),
		staircaseDecision(INITIAL_STAIRCASE, { ...idleCtx, visible: false }),
		staircaseDecision(INITIAL_STAIRCASE, { ...idleCtx, saveData: true }),
		staircaseDecision(INITIAL_STAIRCASE, { ...idleCtx, pressure: "elevated" }),
		staircaseDecision(INITIAL_STAIRCASE, { ...idleCtx, anyLeaseActive: true }),
		staircaseDecision(INITIAL_STAIRCASE, { ...idleCtx, idleMs: 5_000 }),
		staircaseDecision(
			{ ...INITIAL_STAIRCASE, pausedUntil: idleCtx.now + 1 },
			idleCtx,
		),
		staircaseDecision(
			{
				...INITIAL_STAIRCASE,
				lastStepAt: idleCtx.now - STAIRCASE_MIN_GAP_MS + 1,
			},
			idleCtx,
		),
		staircaseDecision(INITIAL_STAIRCASE, {
			...idleCtx,
			currentEstimateBytes: STAIRCASE_CAP_BYTES,
		}),
	];
	for (const r of reasons) assert.equal(r.action, "skip");
	assert.deepEqual(
		reasons.map((r) => (r.action === "skip" ? r.reason : "")),
		[
			"mobile",
			"hidden",
			"save-data",
			"pressure elevated",
			"lease active",
			"not idle",
			"paused",
			"too soon",
			"at cap",
		],
	);
});

test("staircase: a clean step raises the ceiling; a failure or a 5× slowdown pauses for 7 days", () => {
	const t0 = 1_000_000;
	let s = applyStaircaseResult(
		INITIAL_STAIRCASE,
		{ targetBytes: 8.5 * GB, ok: true, elapsedMs: 850 },
		t0,
	);
	assert.equal(s.confirmedBytes, 8.5 * GB);
	assert.equal(s.pausedUntil, null);
	assert.ok(s.baselineMsPerGb && s.baselineMsPerGb > 0);
	// Same speed: another step.
	s = applyStaircaseResult(
		s,
		{ targetBytes: 9 * GB, ok: true, elapsedMs: 900 },
		t0 + 1,
	);
	assert.equal(s.confirmedBytes, 9 * GB);
	// Six times slower per GB: paging. The step does not count.
	const slow = applyStaircaseResult(
		s,
		{ targetBytes: 9.5 * GB, ok: true, elapsedMs: 9.5 * 100 * 6 },
		t0 + 2,
	);
	assert.equal(slow.confirmedBytes, 9 * GB);
	assert.equal(slow.pausedUntil, t0 + 2 + STAIRCASE_PAUSE_MS);
	const failed = applyStaircaseResult(
		s,
		{ targetBytes: 9.5 * GB, ok: false, elapsedMs: 0 },
		t0 + 3,
	);
	assert.equal(failed.confirmedBytes, 9 * GB);
	assert.equal(failed.pausedUntil, t0 + 3 + STAIRCASE_PAUSE_MS);
	assert.equal(
		staircaseDecision(failed, { ...idleCtx, now: t0 + 4 }).action,
		"skip",
	);
});

test("proven ceiling: rises after a 60 s hold at ok, drops at once on OOM or crash", () => {
	assert.equal(
		nextProvenCeiling(null, {
			kind: "held",
			residentBytes: 3 * GB,
			heldMs: 30_000,
			pressure: "ok",
		}),
		null,
	);
	assert.equal(
		nextProvenCeiling(null, {
			kind: "held",
			residentBytes: 3 * GB,
			heldMs: 60_000,
			pressure: "elevated",
		}),
		null,
	);
	assert.equal(
		nextProvenCeiling(null, {
			kind: "held",
			residentBytes: 3 * GB,
			heldMs: 60_000,
			pressure: "ok",
		}),
		3 * GB,
	);
	assert.equal(
		nextProvenCeiling(3 * GB, {
			kind: "held",
			residentBytes: 2 * GB,
			heldMs: 60_000,
			pressure: "ok",
		}),
		3 * GB,
	);
	assert.equal(
		nextProvenCeiling(3 * GB, { kind: "oom", residentBytes: 5 * GB }),
		3 * GB,
		"an OOM above the ceiling does not raise it",
	);
	assert.equal(
		nextProvenCeiling(5 * GB, { kind: "oom", residentBytes: 4 * GB }),
		Math.floor(4 * GB * 0.8),
	);
	assert.equal(
		nextProvenCeiling(null, { kind: "crash", residentBytes: 4 * GB }),
		Math.floor(4 * GB * 0.8),
	);
});
