/**
 * Pressure classification (lib/browser-ai/pressure.ts): thresholds and the
 * hysteresis that keeps one noisy heap sample from flapping the gate.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	GPU_ERROR_CRITICAL_MS,
	HEAP_CRITICAL_FREE_RATIO,
	HEAP_ELEVATED_FREE_RATIO,
	INITIAL_PRESSURE,
	type PressureSample,
	classifySample,
	nextPressure,
} from "../lib/browser-ai/pressure";

const calm: PressureSample = {
	heapFreeRatio: 0.6,
	longTaskRatio: 0,
	msSinceGpuError: null,
};

test("thresholds", () => {
	assert.equal(classifySample(calm), "ok");
	assert.equal(
		classifySample({ ...calm, heapFreeRatio: HEAP_ELEVATED_FREE_RATIO - 0.01 }),
		"elevated",
	);
	assert.equal(
		classifySample({ ...calm, heapFreeRatio: HEAP_CRITICAL_FREE_RATIO - 0.01 }),
		"critical",
	);
	assert.equal(classifySample({ ...calm, longTaskRatio: 0.35 }), "elevated");
	assert.equal(classifySample({ ...calm, longTaskRatio: 0.7 }), "critical");
	assert.equal(
		classifySample({ ...calm, heapFreeRatio: null }),
		"ok",
		"no heap info is not pressure",
	);
	assert.equal(
		classifySample({ ...calm, availableRamBytes: 300 * 1024 * 1024 }),
		"critical",
	);
	assert.equal(
		classifySample({ ...calm, availableRamBytes: 900 * 1024 * 1024 }),
		"elevated",
	);
});

test("a GPU OOM is critical for 60 s and then forgotten", () => {
	assert.equal(classifySample({ ...calm, msSinceGpuError: 0 }), "critical");
	assert.equal(
		classifySample({ ...calm, msSinceGpuError: GPU_ERROR_CRITICAL_MS - 1 }),
		"critical",
	);
	assert.equal(
		classifySample({ ...calm, msSinceGpuError: GPU_ERROR_CRITICAL_MS }),
		"ok",
	);
});

test("rises on one sample, falls one step after two calm samples", () => {
	let s = INITIAL_PRESSURE;
	s = nextPressure(s, { ...calm, heapFreeRatio: 0.1 }, 1000);
	assert.equal(s.level, "critical");
	assert.equal(s.since, 1000);
	s = nextPressure(s, calm, 2000);
	assert.equal(s.level, "critical", "one calm sample is not enough");
	assert.equal(s.calmSamples, 1);
	s = nextPressure(s, calm, 3000);
	assert.equal(s.level, "elevated", "steps down one level, not straight to ok");
	s = nextPressure(s, calm, 4000);
	assert.equal(s.level, "elevated");
	s = nextPressure(s, calm, 5000);
	assert.equal(s.level, "ok");
});

test("a sample at the current level resets the calm count", () => {
	let s = nextPressure(INITIAL_PRESSURE, { ...calm, heapFreeRatio: 0.2 }, 1);
	assert.equal(s.level, "elevated");
	s = nextPressure(s, calm, 2);
	assert.equal(s.calmSamples, 1);
	s = nextPressure(s, { ...calm, heapFreeRatio: 0.2 }, 3);
	assert.equal(s.calmSamples, 0);
	assert.equal(s.level, "elevated");
});
