/**
 * How much RAM this machine really has.
 *
 * `navigator.deviceMemory` is rounded down to a power of two and capped at 8,
 * so every machine from 8 GB to 128 GB reads the same, and the budget built
 * from it starves the computers that could run the most. Nothing in the
 * embedded page measures RAM directly, so the estimate is layered: the best floor several weak signals agree on,
 * raised only by what this device has demonstrably held.
 *
 * Pure: every function here takes its inputs as arguments, so the whole ladder
 * is unit-tested on Node. The browser side (device-probe.ts) collects the
 * signals; the preference store persists the learned ones.
 */

import { GB, MB } from "./types";

export type RamSource =
	| "override"
	| "ai-window"
	| "proven"
	| "staircase"
	| "crowd-prior"
	| "gpu-table"
	| "heap-limit"
	| "deviceMemory"
	| "default";

export type Confidence = "high" | "medium" | "low";

export interface RamEstimate {
	bytes: number;
	source: RamSource;
	confidence: Confidence;
	/** Every floor that was considered, for the status UI ("16 GB, from heap limit and 40 similar devices"). */
	floors: Array<{ source: RamSource; bytes: number }>;
	/** True when `deviceMemory` reported Chrome's cap, so the figure is "8 GB or more". */
	atDeviceMemoryCap: boolean;
}

export interface RamSignals {
	/** User override from Settings, in bytes. Wins outright. */
	overrideBytes?: number | null;
	/** `navigator.deviceMemory`, in GB. Rounded down to a power of two, capped at 8. */
	deviceMemoryGb?: number | null;
	/** `performance.memory.jsHeapSizeLimit`, bytes. Chrome only. */
	heapLimitBytes?: number | null;
	/** WebGL UNMASKED_RENDERER or WebGPU adapter description. */
	renderer?: string | null;
	/** 25th percentile proven ceiling of similar devices, from /api/browser-ai/device-prior. */
	crowdPriorBytes?: number | null;
	/** Largest allocation the idle staircase confirmed on this device. */
	staircaseBytes?: number | null;
	/** Largest resident model set this device held with pressure ok, learned from real use. */
	provenBytes?: number | null;
}

/** Chrome's `deviceMemory` never reports more than this. */
export const DEVICE_MEMORY_CAP_GB = 8;

/** When nothing at all is known (Safari, Firefox). */
export const DEFAULT_RAM_BYTES = 8 * GB;

// ─── Heap limit ──────────────────────────────────────────────────────────────

/**
 * V8 sizes the old generation at about a quarter of physical RAM, up to its
 * 4 GB ceiling on 64-bit Chrome. So the heap limit separates the two classes
 * `deviceMemory` folds together: a limit near 2 GB is an 8 GB machine, a limit
 * near 4 GB is 16 GB or more. Below that the mapping is finer but matters less.
 *
 * Returns a floor, never a ceiling: a 4 GB limit says "at least 16 GB".
 */
export function heapLimitRamFloor(
	limitBytes: number | null | undefined,
): number | null {
	if (
		typeof limitBytes !== "number" ||
		!Number.isFinite(limitBytes) ||
		limitBytes <= 0
	) {
		return null;
	}
	if (limitBytes >= 3.5 * GB) return 16 * GB;
	if (limitBytes >= 1.75 * GB) return 8 * GB;
	if (limitBytes >= 0.9 * GB) return 4 * GB;
	return 2 * GB;
}

// ─── GPU name table ──────────────────────────────────────────────────────────

export interface GpuMemoryHint {
	/** Apple silicon: the smallest unified memory that chip ships with. */
	unifiedRamBytes?: number;
	/** Discrete cards: the card's own memory. */
	vramBytes?: number;
}

/**
 * Minimum memory the named chip ships with. Apple silicon maps to unified RAM;
 * discrete cards map to VRAM, and a card of 8 GB or more implies a desktop
 * with at least 16 GB of RAM in practice, which is the floor used below.
 *
 * Order matters: the longer names come first so "M3 Pro" is not read as "M3".
 */
const APPLE_TABLE: Array<[RegExp, number]> = [
	[/\bm1 ultra\b/i, 64 * GB],
	[/\bm1 max\b/i, 32 * GB],
	[/\bm1 pro\b/i, 16 * GB],
	[/\bm1\b/i, 8 * GB],
	[/\bm2 ultra\b/i, 64 * GB],
	[/\bm2 max\b/i, 32 * GB],
	[/\bm2 pro\b/i, 16 * GB],
	[/\bm2\b/i, 8 * GB],
	[/\bm3 ultra\b/i, 96 * GB],
	[/\bm3 max\b/i, 36 * GB],
	[/\bm3 pro\b/i, 18 * GB],
	[/\bm3\b/i, 8 * GB],
	[/\bm4 ultra\b/i, 96 * GB],
	[/\bm4 max\b/i, 36 * GB],
	[/\bm4 pro\b/i, 24 * GB],
	[/\bm4\b/i, 16 * GB],
	[/\bm5 max\b/i, 36 * GB],
	[/\bm5 pro\b/i, 24 * GB],
	[/\bm5\b/i, 16 * GB],
];

const DISCRETE_TABLE: Array<[RegExp, number]> = [
	[/rtx\s*5090/i, 32 * GB],
	[/rtx\s*5080/i, 16 * GB],
	[/rtx\s*5070\s*ti/i, 16 * GB],
	[/rtx\s*5070/i, 12 * GB],
	[/rtx\s*5060/i, 8 * GB],
	[/rtx\s*4090/i, 24 * GB],
	[/rtx\s*4080/i, 16 * GB],
	[/rtx\s*4070\s*ti\s*super/i, 16 * GB],
	[/rtx\s*4070/i, 12 * GB],
	[/rtx\s*4060\s*ti/i, 8 * GB],
	[/rtx\s*4060/i, 8 * GB],
	[/rtx\s*3090/i, 24 * GB],
	[/rtx\s*3080\s*ti/i, 12 * GB],
	[/rtx\s*3080/i, 10 * GB],
	[/rtx\s*3070/i, 8 * GB],
	[/rtx\s*3060\s*ti/i, 8 * GB],
	[/rtx\s*3060/i, 12 * GB],
	[/rtx\s*3050/i, 8 * GB],
	[/rtx\s*2080\s*ti/i, 11 * GB],
	[/rtx\s*2080/i, 8 * GB],
	[/rtx\s*2070/i, 8 * GB],
	[/rtx\s*2060/i, 6 * GB],
	[/gtx\s*1080\s*ti/i, 11 * GB],
	[/gtx\s*1080/i, 8 * GB],
	[/gtx\s*1070/i, 8 * GB],
	[/gtx\s*1660/i, 6 * GB],
	[/gtx\s*1060/i, 6 * GB],
	[/gtx\s*1650/i, 4 * GB],
	[/gtx\s*1050/i, 2 * GB],
	[/rx\s*7900\s*xtx/i, 24 * GB],
	[/rx\s*7900/i, 20 * GB],
	[/rx\s*7800/i, 16 * GB],
	[/rx\s*7700/i, 12 * GB],
	[/rx\s*7600/i, 8 * GB],
	[/rx\s*6950|rx\s*6900|rx\s*6800/i, 16 * GB],
	[/rx\s*6750|rx\s*6700/i, 12 * GB],
	[/rx\s*6650|rx\s*6600/i, 8 * GB],
	[/rx\s*6500|rx\s*6400/i, 4 * GB],
	[/rx\s*5700/i, 8 * GB],
	[/rx\s*5600/i, 6 * GB],
	[/rx\s*5500/i, 4 * GB],
	[/arc\s*a770/i, 16 * GB],
	[/arc\s*a750|arc\s*a580/i, 8 * GB],
	[/arc\s*a380/i, 6 * GB],
	[/arc\s*b580/i, 12 * GB],
	[/arc\s*b570/i, 10 * GB],
];

export function gpuMemoryHint(
	renderer: string | null | undefined,
): GpuMemoryHint | null {
	if (!renderer) return null;
	const name = renderer.replace(/\s+/g, " ");
	if (/apple/i.test(name)) {
		for (const [re, bytes] of APPLE_TABLE) {
			if (re.test(name)) return { unifiedRamBytes: bytes };
		}
		return null;
	}
	for (const [re, bytes] of DISCRETE_TABLE) {
		if (re.test(name)) return { vramBytes: bytes };
	}
	return null;
}

/** The RAM floor the GPU name implies, or null when the name says nothing. */
export function gpuNameRamFloor(
	renderer: string | null | undefined,
): number | null {
	const hint = gpuMemoryHint(renderer);
	if (!hint) return null;
	if (hint.unifiedRamBytes) return hint.unifiedRamBytes;
	// A desktop with an 8 GB or larger card has 16 GB of RAM in practice; a smaller
	// card says nothing about the machine around it.
	if (hint.vramBytes && hint.vramBytes >= 8 * GB) return 16 * GB;
	return null;
}

// ─── Combination ─────────────────────────────────────────────────────────────

function positive(n: number | null | undefined): n is number {
	return typeof n === "number" && Number.isFinite(n) && n > 0;
}

/**
 * The estimate, from whatever is known.
 *
 * - An override wins outright.
 * - `deviceMemory` below the cap is near exact (a power of two below the real
 *   figure) and bounds the answer; the floors below cannot raise it, because a
 *   6 GB laptop reads 4 and must stay a 4.
 * - At the cap, the answer is the largest floor: heap-limit class, GPU table,
 *   crowd prior, the staircase, and what this device has already held.
 */
export function combineRamEstimate(signals: RamSignals): RamEstimate {
	const floors: Array<{ source: RamSource; bytes: number }> = [];

	if (positive(signals.overrideBytes)) {
		return {
			bytes: signals.overrideBytes,
			source: "override",
			confidence: "high",
			floors: [{ source: "override", bytes: signals.overrideBytes }],
			atDeviceMemoryCap: false,
		};
	}
	const dm = signals.deviceMemoryGb;
	const atCap = positive(dm) && dm >= DEVICE_MEMORY_CAP_GB;
	if (positive(dm) && !atCap) {
		// Rounded down to a power of two: 6 GB reads 4. Reporting the next power of
		// two would over-budget, so the reported figure stands as the answer.
		return {
			bytes: dm * GB,
			source: "deviceMemory",
			confidence: "medium",
			floors: [{ source: "deviceMemory", bytes: dm * GB }],
			atDeviceMemoryCap: false,
		};
	}

	if (atCap)
		floors.push({ source: "deviceMemory", bytes: DEVICE_MEMORY_CAP_GB * GB });
	const heap = heapLimitRamFloor(signals.heapLimitBytes);
	if (heap) floors.push({ source: "heap-limit", bytes: heap });
	const gpu = gpuNameRamFloor(signals.renderer);
	if (gpu) floors.push({ source: "gpu-table", bytes: gpu });
	if (positive(signals.crowdPriorBytes)) {
		floors.push({ source: "crowd-prior", bytes: signals.crowdPriorBytes });
	}
	if (positive(signals.staircaseBytes)) {
		floors.push({ source: "staircase", bytes: signals.staircaseBytes });
	}
	if (positive(signals.provenBytes)) {
		floors.push({ source: "proven", bytes: signals.provenBytes });
	}

	if (floors.length === 0) {
		return {
			bytes: DEFAULT_RAM_BYTES,
			source: "default",
			confidence: "low",
			floors: [{ source: "default", bytes: DEFAULT_RAM_BYTES }],
			atDeviceMemoryCap: false,
		};
	}

	let best = floors[0];
	for (const f of floors) if (f.bytes > best.bytes) best = f;

	const confidence: Confidence =
		best.source === "staircase" || best.source === "proven"
			? "high"
			: best.source === "deviceMemory" || best.source === "gpu-table"
				? "low"
				: "medium";

	return {
		bytes: best.bytes,
		source: best.source,
		confidence,
		floors,
		atDeviceMemoryCap: atCap,
	};
}

// ─── Crowd prior ─────────────────────────────────────────────────────────────

/** Devices a group needs before its ceilings say anything about a new one. */
export const CROWD_PRIOR_MIN_DEVICES = 20;

/**
 * The 25th percentile of the proven ceilings of similar devices, or null when
 * the group is too small. The low quartile, not the median: a new device is
 * budgeted from what most of its peers managed, not what half of them did.
 */
export function crowdPrior(
	provenBytes: number[],
	minDevices = CROWD_PRIOR_MIN_DEVICES,
): number | null {
	const values = provenBytes.filter(positive).sort((a, b) => a - b);
	if (values.length < minDevices) return null;
	const idx = Math.floor((values.length - 1) * 0.25);
	return values[idx];
}

/**
 * The chip name out of a WebGL renderer string.
 *
 * Chrome wraps it: "ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified
 * Version)" or "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 (0x00002786) Direct3D11
 * vs_5_0 ps_5_0, D3D11)". The second comma-separated part is the device; the
 * PCI id, the D3D feature level and the Metal prefix are noise.
 */
export function normalizeRendererName(
	renderer: string | null | undefined,
): string {
	if (!renderer) return "unknown";
	let name = renderer.trim();
	const angle = /^ANGLE \((.*)\)$/.exec(name);
	if (angle) {
		const parts = angle[1].split(/,\s*/);
		name = parts.length > 1 ? parts[1] : parts[0];
	}
	return (
		name
			.replace(/ANGLE Metal Renderer:\s*/i, "")
			.replace(/\(0x[0-9a-f]+\)/gi, "")
			.replace(/Direct3D\d+ vs_\d+_\d+ ps_\d+_\d+/gi, "")
			.replace(/OpenGL Engine/gi, "")
			.replace(/\s+/g, " ")
			.trim() || "unknown"
	);
}

/** The key sessions are grouped under for the crowd prior. */
export function devicePriorGroup(input: {
	renderer: string | null | undefined;
	heapLimitBytes: number | null | undefined;
	platform: string | null | undefined;
}): string {
	const renderer = normalizeRendererName(input.renderer)
		.toLowerCase()
		.slice(0, 80);
	const heap = heapLimitRamFloor(input.heapLimitBytes);
	const heapClass = heap ? `${Math.round(heap / GB)}g` : "heap?";
	const platform = (input.platform ?? "unknown").toLowerCase().slice(0, 16);
	return `${platform}|${heapClass}|${renderer}`;
}

// ─── Idle staircase ──────────────────────────────────────────────────────────

export const STAIRCASE_STEP_BYTES = 512 * MB;
export const STAIRCASE_CAP_BYTES = 12 * GB;
export const STAIRCASE_MIN_GAP_MS = 10 * 60_000;
export const STAIRCASE_PAUSE_MS = 7 * 24 * 60 * 60_000;
/** A step this many times slower per byte than the first stops the staircase: the OS is paging. */
export const STAIRCASE_SLOWDOWN_FACTOR = 5;
/** Input idle this long before a step may run. */
export const STAIRCASE_IDLE_MS = 30_000;

export interface StaircaseState {
	/** Largest allocation that completed cleanly. 0 before the first step. */
	confirmedBytes: number;
	lastStepAt: number | null;
	/** Set after a failed or slow step; no step runs before this. */
	pausedUntil: number | null;
	/** Milliseconds per GB the first clean step took, the baseline for the slowdown test. */
	baselineMsPerGb: number | null;
}

export const INITIAL_STAIRCASE: StaircaseState = {
	confirmedBytes: 0,
	lastStepAt: null,
	pausedUntil: null,
	baselineMsPerGb: null,
};

export interface StaircaseContext {
	now: number;
	isMobile: boolean;
	visible: boolean;
	/** Milliseconds since the last input event. */
	idleMs: number;
	pressure: "ok" | "elevated" | "critical";
	/** Any family holds a lease: a probe would compete with real work. */
	anyLeaseActive: boolean;
	/** `navigator.connection.saveData` or a battery saver hint. */
	saveData: boolean;
	/** The ceiling the estimate already stands at; the staircase only tests above it. */
	currentEstimateBytes: number;
}

export type StaircaseDecision =
	| { action: "skip"; reason: string }
	| { action: "probe"; targetBytes: number };

/** Whether an idle window qualifies for one step, and how big the step is. */
export function staircaseDecision(
	state: StaircaseState,
	ctx: StaircaseContext,
): StaircaseDecision {
	if (ctx.isMobile) return { action: "skip", reason: "mobile" };
	if (!ctx.visible) return { action: "skip", reason: "hidden" };
	if (ctx.saveData) return { action: "skip", reason: "save-data" };
	if (ctx.pressure !== "ok")
		return { action: "skip", reason: `pressure ${ctx.pressure}` };
	if (ctx.anyLeaseActive) return { action: "skip", reason: "lease active" };
	if (ctx.idleMs < STAIRCASE_IDLE_MS)
		return { action: "skip", reason: "not idle" };
	if (state.pausedUntil !== null && ctx.now < state.pausedUntil) {
		return { action: "skip", reason: "paused" };
	}
	if (
		state.lastStepAt !== null &&
		ctx.now - state.lastStepAt < STAIRCASE_MIN_GAP_MS
	) {
		return { action: "skip", reason: "too soon" };
	}
	// Start one step above whatever is already known, so a 16 GB floor from the
	// heap limit is not re-proven 512 MB at a time from zero.
	const base = Math.max(state.confirmedBytes, ctx.currentEstimateBytes);
	const target = base + STAIRCASE_STEP_BYTES;
	if (target > STAIRCASE_CAP_BYTES) return { action: "skip", reason: "at cap" };
	return { action: "probe", targetBytes: target };
}

export interface StaircaseResult {
	targetBytes: number;
	ok: boolean;
	/** Wall time of the allocate-and-touch, ms. Ignored on failure. */
	elapsedMs: number;
}

/** Fold one step's outcome into the state. */
export function applyStaircaseResult(
	state: StaircaseState,
	result: StaircaseResult,
	now: number,
): StaircaseState {
	if (!result.ok) {
		return { ...state, lastStepAt: now, pausedUntil: now + STAIRCASE_PAUSE_MS };
	}
	const perGb = result.elapsedMs / Math.max(result.targetBytes / GB, 1 / 1024);
	const baseline = state.baselineMsPerGb;
	if (
		baseline !== null &&
		baseline > 0 &&
		perGb > baseline * STAIRCASE_SLOWDOWN_FACTOR
	) {
		// Allocation went through but took far longer per byte than the first step:
		// the OS is swapping. The step does not count and the staircase rests.
		return { ...state, lastStepAt: now, pausedUntil: now + STAIRCASE_PAUSE_MS };
	}
	return {
		confirmedBytes: Math.max(state.confirmedBytes, result.targetBytes),
		lastStepAt: now,
		pausedUntil: null,
		baselineMsPerGb: baseline ?? perGb,
	};
}

// ─── Proven ceiling ──────────────────────────────────────────────────────────

/** A model set has to sit resident this long with pressure ok to count as held. */
export const PROVEN_HOLD_MS = 60_000;
/** After an OOM the proven ceiling drops below what was resident by this margin. */
export const PROVEN_OOM_SHRINK = 0.8;

export type ProvenEvent =
	| {
			kind: "held";
			residentBytes: number;
			heldMs: number;
			pressure: "ok" | "elevated" | "critical";
	  }
	| { kind: "oom"; residentBytes: number }
	| { kind: "crash"; residentBytes: number };

/** The proven ceiling after an event. Rises slowly from real use, drops at once on failure. */
export function nextProvenCeiling(
	current: number | null,
	event: ProvenEvent,
): number | null {
	const cur = positive(current) ? current : null;
	if (event.kind === "held") {
		if (event.pressure !== "ok" || event.heldMs < PROVEN_HOLD_MS) return cur;
		if (!positive(event.residentBytes)) return cur;
		return cur === null
			? event.residentBytes
			: Math.max(cur, event.residentBytes);
	}
	// oom or crash
	if (!positive(event.residentBytes)) return cur;
	const shrunk = Math.floor(event.residentBytes * PROVEN_OOM_SHRINK);
	return cur === null ? shrunk : Math.min(cur, shrunk);
}
