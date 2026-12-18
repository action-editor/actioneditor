/**
 * Pressure classification, pure.
 *
 * The monitor (pressure-monitor.ts) samples the heap, long tasks and GPU
 * errors in the browser; this file turns a sample into ok | elevated |
 * critical with hysteresis, so it can be unit-tested on Node and so the
 * thresholds live in one place.
 */

import { HEAP_PRESSURE_RATIO } from "../mcp/editor-session-lifecycle";
import type { PressureLevel } from "./types";

export interface PressureSample {
	/** Free share of the JS heap limit, 0..1, or null when the browser does not say. */
	heapFreeRatio: number | null;
	/** Share of the last window spent in long tasks (PerformanceObserver longtask), 0..1. */
	longTaskRatio: number;
	/** Milliseconds since the last GPU out-of-memory or device-lost report, or null. */
	msSinceGpuError: number | null;
	/** Exact figure when the realm has it (AI window `measureUserAgentSpecificMemory`). */
	measuredBytes?: number | null;
	/** Available system RAM, bytes. Null when unknown. */
	availableRamBytes?: number | null;
	/** Resident ledger bytes, so available RAM can be read against the budget. */
	residentBytes?: number | null;
}

export const HEAP_CRITICAL_FREE_RATIO = 0.15;
export const HEAP_ELEVATED_FREE_RATIO = HEAP_PRESSURE_RATIO;
export const LONGTASK_CRITICAL_RATIO = 0.6;
export const LONGTASK_ELEVATED_RATIO = 0.3;
/** A GPU OOM or device loss keeps the tab critical this long. */
export const GPU_ERROR_CRITICAL_MS = 60_000;
/** Available system RAM below this is critical; below twice it, elevated. */
export const AVAILABLE_RAM_CRITICAL_BYTES = 512 * 1024 * 1024;

/** The level a single sample says, with no memory of earlier samples. */
export function classifySample(s: PressureSample): PressureLevel {
	if (
		s.msSinceGpuError !== null &&
		s.msSinceGpuError >= 0 &&
		s.msSinceGpuError < GPU_ERROR_CRITICAL_MS
	) {
		return "critical";
	}
	if (s.heapFreeRatio !== null && s.heapFreeRatio < HEAP_CRITICAL_FREE_RATIO)
		return "critical";
	if (s.longTaskRatio >= LONGTASK_CRITICAL_RATIO) return "critical";
	if (
		typeof s.availableRamBytes === "number" &&
		s.availableRamBytes >= 0 &&
		s.availableRamBytes < AVAILABLE_RAM_CRITICAL_BYTES
	) {
		return "critical";
	}
	if (s.heapFreeRatio !== null && s.heapFreeRatio < HEAP_ELEVATED_FREE_RATIO)
		return "elevated";
	if (s.longTaskRatio >= LONGTASK_ELEVATED_RATIO) return "elevated";
	if (
		typeof s.availableRamBytes === "number" &&
		s.availableRamBytes >= 0 &&
		s.availableRamBytes < AVAILABLE_RAM_CRITICAL_BYTES * 2
	) {
		return "elevated";
	}
	return "ok";
}

const RANK: Record<PressureLevel, number> = { ok: 0, elevated: 1, critical: 2 };

export interface PressureState {
	level: PressureLevel;
	/** Consecutive samples that classified below the current level. */
	calmSamples: number;
	since: number;
}

export const INITIAL_PRESSURE: PressureState = {
	level: "ok",
	calmSamples: 0,
	since: 0,
};

/** Samples in a row below the current level before the level steps down. */
export const STEP_DOWN_SAMPLES = 2;

/**
 * Fold a sample into the state. Pressure rises on one sample and falls only
 * after two consecutive calmer ones, one step at a time, so a brief dip in
 * free heap does not flap the gate open and shut.
 */
export function nextPressure(
	state: PressureState,
	sample: PressureSample,
	now: number,
): PressureState {
	const observed = classifySample(sample);
	if (RANK[observed] > RANK[state.level]) {
		return { level: observed, calmSamples: 0, since: now };
	}
	if (RANK[observed] < RANK[state.level]) {
		const calm = state.calmSamples + 1;
		if (calm >= STEP_DOWN_SAMPLES) {
			const stepped: PressureLevel =
				state.level === "critical" ? "elevated" : "ok";
			// Stepping to elevated when the sample says ok still needs another calm
			// run before ok, so the level never jumps two steps at once.
			return { level: stepped, calmSamples: 0, since: now };
		}
		return { ...state, calmSamples: calm };
	}
	return { ...state, calmSamples: 0 };
}

/** A human line for the status pill. */
export function describePressure(level: PressureLevel): string {
	if (level === "critical") return "Low memory: pausing idle AI work";
	if (level === "elevated") return "Memory getting tight";
	return "OK";
}
