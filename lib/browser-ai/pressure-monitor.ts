/**
 * Memory and jank pressure for this realm, sampled in the browser.
 *
 * Inputs: the JS heap (Chrome's `performance.memory`), long tasks from a
 * PerformanceObserver, GPU out-of-memory and device-lost reports from our own
 * workers, and available system RAM when something supplies it. The
 * classification itself is in pressure.ts and is pure.
 *
 * Nothing here is exact inside the GHL iframe: the page is not
 * cross-origin isolated, so `measureUserAgentSpecificMemory` is unavailable.
 * The AI window (Phase 1b) feeds exact figures through `setMeasuredBytes`.
 */

import {
	INITIAL_PRESSURE,
	type PressureSample,
	type PressureState,
	classifySample,
	nextPressure,
} from "./pressure";
import type { ModelFamily, PressureLevel } from "./types";

export { classifySample };

export interface HeapReading {
	limitBytes: number;
	usedBytes: number;
	freeRatio: number;
}

/** Chrome-only. Null means "the browser does not say", never zero. */
export function readHeap(): HeapReading | null {
	if (typeof performance === "undefined") return null;
	const memory = (
		performance as unknown as {
			memory?: { jsHeapSizeLimit?: number; usedJSHeapSize?: number };
		}
	).memory;
	const limit = memory?.jsHeapSizeLimit;
	const used = memory?.usedJSHeapSize;
	if (typeof limit !== "number" || typeof used !== "number" || limit <= 0)
		return null;
	return {
		limitBytes: limit,
		usedBytes: used,
		freeRatio: Math.max(0, Math.min(1, (limit - used) / limit)),
	};
}

const VISIBLE_INTERVAL_MS = 5_000;
const HIDDEN_INTERVAL_MS = 30_000;
/** Long tasks are summed over this trailing window. */
const LONGTASK_WINDOW_MS = 10_000;

type Listener = (level: PressureLevel, sample: PressureSample) => void;

let state: PressureState = INITIAL_PRESSURE;
let lastSample: PressureSample | null = null;
const listeners = new Set<Listener>();
let refCount = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let observer: PerformanceObserver | null = null;
let visibilityHandler: (() => void) | null = null;
/** [endTime, duration] of recent long tasks. */
let longTasks: Array<[number, number]> = [];
let lastGpuErrorAt: number | null = null;
let lastGpuErrorFamily: ModelFamily | null = null;
let availableRamBytes: number | null = null;
let measuredBytes: number | null = null;
let residentBytesGetter: (() => number) | null = null;

function nowMs(): number {
	return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function longTaskRatio(): number {
	const cutoff = nowMs() - LONGTASK_WINDOW_MS;
	longTasks = longTasks.filter(([end]) => end >= cutoff);
	let busy = 0;
	for (const [, dur] of longTasks) busy += dur;
	return Math.max(0, Math.min(1, busy / LONGTASK_WINDOW_MS));
}

function takeSample(): PressureSample {
	const heap = readHeap();
	return {
		heapFreeRatio: heap?.freeRatio ?? null,
		longTaskRatio: longTaskRatio(),
		msSinceGpuError:
			lastGpuErrorAt === null ? null : Date.now() - lastGpuErrorAt,
		measuredBytes,
		availableRamBytes,
		residentBytes: residentBytesGetter ? residentBytesGetter() : null,
	};
}

function emit(sample: PressureSample): void {
	for (const fn of listeners) {
		try {
			fn(state.level, sample);
		} catch {
			/* a listener must not stop the others */
		}
	}
}

/** Take a sample now and update the level. Returns the new level. */
export function samplePressure(): PressureLevel {
	const sample = takeSample();
	lastSample = sample;
	const before = state.level;
	state = nextPressure(state, sample, Date.now());
	if (state.level !== before) emit(sample);
	return state.level;
}

function schedule(): void {
	if (timer) clearTimeout(timer);
	const hidden = typeof document !== "undefined" && document.hidden;
	timer = setTimeout(
		() => {
			samplePressure();
			if (refCount > 0) schedule();
		},
		hidden ? HIDDEN_INTERVAL_MS : VISIBLE_INTERVAL_MS,
	);
}

/**
 * Start sampling. Ref-counted: several mounts share one monitor. Returns a
 * stop function that releases this caller's reference.
 */
export function startPressureMonitor(): () => void {
	if (typeof window === "undefined") return () => {};
	refCount += 1;
	if (refCount === 1) {
		if (typeof PerformanceObserver !== "undefined") {
			try {
				observer = new PerformanceObserver((list) => {
					for (const entry of list.getEntries()) {
						longTasks.push([entry.startTime + entry.duration, entry.duration]);
					}
				});
				observer.observe({ type: "longtask", buffered: false });
			} catch {
				observer = null;
			}
		}
		visibilityHandler = () => schedule();
		document.addEventListener("visibilitychange", visibilityHandler);
		samplePressure();
		schedule();
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		refCount = Math.max(0, refCount - 1);
		if (refCount === 0) {
			if (timer) clearTimeout(timer);
			timer = null;
			observer?.disconnect();
			observer = null;
			if (visibilityHandler)
				document.removeEventListener("visibilitychange", visibilityHandler);
			visibilityHandler = null;
		}
	};
}

export function getPressure(): PressureLevel {
	return state.level;
}

export function getPressureState(): PressureState {
	return state;
}

export function getLastPressureSample(): PressureSample | null {
	return lastSample;
}

/** Subscribe to level changes. Fires once immediately with the current level. */
export function subscribePressure(fn: Listener): () => void {
	listeners.add(fn);
	try {
		fn(state.level, lastSample ?? takeSample());
	} catch {
		/* ignore */
	}
	return () => listeners.delete(fn);
}

const GPU_ERROR_RE =
	/out of memory|out-of-memory|device ?lost|\bOOM\b|allocation failed|GPUOutOfMemoryError|buffer size .* exceeds/i;

/**
 * Report an error a family saw. Returns true when it was a GPU memory or device
 * failure, in which case pressure goes critical at once and the caller should
 * treat its session as gone.
 */
export function reportGpuError(family: ModelFamily, err: unknown): boolean {
	const text =
		err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? "");
	if (!GPU_ERROR_RE.test(text)) return false;
	lastGpuErrorAt = Date.now();
	lastGpuErrorFamily = family;
	samplePressure();
	return true;
}

/** Explicit GPU device loss (from a `device.lost` promise in one of our workers). */
export function reportGpuDeviceLost(family: ModelFamily): void {
	lastGpuErrorAt = Date.now();
	lastGpuErrorFamily = family;
	samplePressure();
}

export function lastGpuError(): { at: number; family: ModelFamily } | null {
	return lastGpuErrorAt === null || lastGpuErrorFamily === null
		? null
		: { at: lastGpuErrorAt, family: lastGpuErrorFamily };
}

/** Available system RAM, from a source that can read it. Null clears it. */
export function setAvailableRamBytes(bytes: number | null): void {
	availableRamBytes =
		typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0
			? bytes
			: null;
}

/** Exact page memory, from an isolated realm's `measureUserAgentSpecificMemory`. */
export function setMeasuredBytes(bytes: number | null): void {
	measuredBytes =
		typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0
			? bytes
			: null;
}

/** Lets the manager report its resident total into each sample without a circular import. */
export function setResidentBytesGetter(fn: (() => number) | null): void {
	residentBytesGetter = fn;
}

/** Test hook: reset module state. */
export function _resetPressureForTests(): void {
	state = INITIAL_PRESSURE;
	lastSample = null;
	longTasks = [];
	lastGpuErrorAt = null;
	lastGpuErrorFamily = null;
	availableRamBytes = null;
	measuredBytes = null;
}
