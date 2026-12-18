/**
 * One probe of this device, shared by every browser AI surface.
 *
 * Replaces the seven separate `requestAdapter()` calls and five mobile checks
 * spread across the LLM engine, the diffusion clients, the Director and the
 * presence heartbeat. Probed once per realm and cached; the RAM estimate is
 * the only part that changes later, as the crowd prior arrives or the idle
 * staircase confirms another step.
 *
 * Holds the WebGPU adapter, never a device: libraries own their devices, and a
 * stray device here would be one more thing to lose.
 */

import { isMobileBrowser } from "../device/mobile";
import { readHeap } from "./pressure-monitor";
import {
	type RamEstimate,
	type RamSignals,
	type StaircaseState,
	INITIAL_STAIRCASE,
	combineRamEstimate,
	devicePriorGroup,
	gpuMemoryHint,
} from "./ram-estimate";
import type { GpuClass } from "./types";

export interface WebGpuProbe {
	vendor: string;
	architecture: string;
	device: string;
	description: string;
	limits: {
		maxBufferSize: number | null;
		maxStorageBufferBindingSize: number | null;
	};
	/** `shader-f16` feature: q4f16 WebLLM variants need it. */
	f16: boolean;
	/** SwiftShader / llvmpipe: present but useless for models. */
	software: boolean;
	gpuClass: GpuClass;
}

export interface DeviceProbe {
	isMobile: boolean;
	cores: number;
	deviceMemoryGb: number | null;
	ramEstimate: RamEstimate;
	/** Free system RAM right now. Null: a page cannot read it, and nothing supplies it. */
	availableRamBytes: number | null;
	heap: { limitBytes: number; usedBytes: number } | null;
	crossOriginIsolated: boolean;
	wasm: { simd: boolean; jspi: boolean; threads: boolean; memory64: boolean };
	webgpu: WebGpuProbe | null;
	/** WebGL UNMASKED_RENDERER, the name the GPU table reads. */
	renderer: string | null;
	tier: "low" | "mid" | "high";
	platform: { os: string; browser: string };
	maxEncodeShortSide: number | null;
	/** The crowd-prior group this device reports under. */
	priorGroup: string;
	probedAt: number;
}

// ─── Pure classifiers ────────────────────────────────────────────────────────

const SOFTWARE_RE =
	/swiftshader|llvmpipe|lavapipe|basic render|software|warp\b/i;
const MOBILE_GPU_RE =
	/adreno|qualcomm|mali|powervr|xclipse|immortalis|\barm\b/i;
const INTEGRATED_RE =
	/intel(?!.*\barc\b)|iris|uhd graphics|hd graphics|radeon\(tm\) graphics|radeon graphics|radeon vega|radeon 7[0-9]0m|radeon 6[0-9]0m|radeon 8[0-9]0m|vega \d+ graphics/i;

/**
 * Where the GPU's memory lives decides how VRAM is budgeted: unified shares
 * the RAM pool, discrete has its own, integrated borrows a slice of RAM, and
 * a software adapter has nothing worth using.
 */
export function classifyGpu(input: {
	vendor?: string | null;
	architecture?: string | null;
	description?: string | null;
	renderer?: string | null;
	software?: boolean;
	isMobile?: boolean;
}): GpuClass {
	const hay = [
		input.vendor,
		input.architecture,
		input.description,
		input.renderer,
	]
		.filter(Boolean)
		.join(" ")
		.toLowerCase();
	if (input.software || SOFTWARE_RE.test(hay)) return "software";
	if (/apple/.test(hay)) return "unified";
	if (input.isMobile || MOBILE_GPU_RE.test(hay)) return "unified";
	if (INTEGRATED_RE.test(hay)) return "integrated";
	return "discrete";
}

/** One line for the status UI's mode row. */
export function describeProbeMode(probe: DeviceProbe): string {
	const gpu = probe.webgpu;
	if (gpu && !gpu.software) {
		const where =
			gpu.gpuClass === "unified"
				? "unified memory"
				: gpu.gpuClass === "integrated"
					? "integrated"
					: "discrete";
		const build =
			probe.wasm.jspi && probe.wasm.memory64
				? "wllama GPU build"
				: "WebLLM only";
		return `GPU: ${gpu.description || gpu.vendor || "WebGPU"} (${where}) · ${build}`;
	}
	const threads =
		probe.crossOriginIsolated && probe.wasm.threads
			? `${Math.max(1, Math.min(probe.cores - 1, 8))} threads`
			: "1 thread";
	return `CPU: ${threads}${probe.crossOriginIsolated ? "" : ", not isolated"}`;
}

// ─── Feature probes ──────────────────────────────────────────────────────────

/** A minimal module using one SIMD opcode (v128.const): validates only where SIMD exists. */
const SIMD_MODULE = new Uint8Array([
	0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8,
	0, 65, 0, 253, 15, 253, 98, 11,
]);

/**
 * Memory64 (`address: "i64"`), which wllama's WebGPU build is compiled
 * against. Chrome 156 takes the i64 limits as BigInt only ("Cannot convert 1
 * to a BigInt"), earlier builds took Numbers; the probe tries the BigInt form
 * wllama itself constructs first, then the older one. With the Number-only
 * probe every wllama model on current Chrome loaded on the CPU: a 3-frame
 * Qwen2.5-VL 3B ask took over eight minutes against 32 s on the GPU.
 */
export function wasmMemory64Supported(): boolean {
	if (typeof WebAssembly === "undefined") return false;
	const Memory = WebAssembly.Memory;
	for (const limits of [
		{ initial: 1n, maximum: 1n },
		{ initial: 1, maximum: 1 },
	]) {
		try {
			new Memory({
				...limits,
				address: "i64",
			} as unknown as WebAssembly.MemoryDescriptor);
			return true;
		} catch {
			// Try the other limit type.
		}
	}
	return false;
}

export function wasmFeatures(): DeviceProbe["wasm"] {
	if (typeof WebAssembly === "undefined") {
		return { simd: false, jspi: false, threads: false, memory64: false };
	}
	let simd = false;
	try {
		simd = WebAssembly.validate(SIMD_MODULE);
	} catch {
		simd = false;
	}
	const wasm = WebAssembly as unknown as {
		Suspending?: unknown;
		Memory: typeof WebAssembly.Memory;
	};
	const jspi = typeof wasm.Suspending === "function";
	const memory64 = wasmMemory64Supported();
	const threads =
		typeof SharedArrayBuffer !== "undefined" &&
		typeof globalThis !== "undefined" &&
		(globalThis as unknown as { crossOriginIsolated?: boolean })
			.crossOriginIsolated === true;
	return { simd, jspi, threads, memory64 };
}

interface GpuAdapterLike {
	features?: { has: (name: string) => boolean };
	limits?: Record<string, number>;
	isFallbackAdapter?: boolean;
	info?: Record<string, unknown>;
	requestAdapterInfo?: () => Promise<Record<string, unknown>>;
}

async function probeWebGpu(
	renderer: string | null,
	isMobile: boolean,
): Promise<WebGpuProbe | null> {
	if (typeof navigator === "undefined" || !("gpu" in navigator)) return null;
	try {
		const adapter = (await (
			navigator as unknown as {
				gpu: { requestAdapter: () => Promise<GpuAdapterLike | null> };
			}
		).gpu.requestAdapter()) as GpuAdapterLike | null;
		if (!adapter) return null;
		let info: Record<string, unknown> = {};
		try {
			info =
				adapter.info ??
				(adapter.requestAdapterInfo
					? await adapter.requestAdapterInfo()
					: {}) ??
				{};
		} catch {
			info = {};
		}
		const str = (k: string) =>
			typeof info[k] === "string" ? (info[k] as string) : "";
		const description = str("description");
		const vendor = str("vendor");
		const architecture = str("architecture");
		const device = str("device");
		const software =
			adapter.isFallbackAdapter === true ||
			SOFTWARE_RE.test(
				`${description} ${vendor} ${architecture} ${renderer ?? ""}`,
			);
		const limit = (k: string) => {
			const v = adapter.limits?.[k];
			return typeof v === "number" && Number.isFinite(v) ? v : null;
		};
		return {
			vendor,
			architecture,
			device,
			description,
			limits: {
				maxBufferSize: limit("maxBufferSize"),
				maxStorageBufferBindingSize: limit("maxStorageBufferBindingSize"),
			},
			f16: !!adapter.features?.has("shader-f16"),
			software,
			gpuClass: classifyGpu({
				vendor,
				architecture,
				description,
				renderer,
				software,
				isMobile,
			}),
		};
	} catch {
		return null;
	}
}

// ─── Persisted RAM signals ───────────────────────────────────────────────────

const RAM_SIGNALS_KEY = "ec_browser_ai_ram";

export interface StoredRamSignals {
	staircase: StaircaseState;
	provenBytes: number | null;
	crowdPriorBytes: number | null;
	crowdPriorAt: number | null;
	overrideBytes: number | null;
}

const EMPTY_STORED: StoredRamSignals = {
	staircase: INITIAL_STAIRCASE,
	provenBytes: null,
	crowdPriorBytes: null,
	crowdPriorAt: null,
	overrideBytes: null,
};

export function readStoredRamSignals(): StoredRamSignals {
	try {
		if (typeof localStorage === "undefined") return EMPTY_STORED;
		const raw = localStorage.getItem(RAM_SIGNALS_KEY);
		if (!raw) return EMPTY_STORED;
		const parsed = JSON.parse(raw) as Partial<StoredRamSignals>;
		return {
			...EMPTY_STORED,
			...parsed,
			staircase: { ...INITIAL_STAIRCASE, ...(parsed.staircase ?? {}) },
		};
	} catch {
		return EMPTY_STORED;
	}
}

export function writeStoredRamSignals(
	patch: Partial<StoredRamSignals>,
): StoredRamSignals {
	const next = { ...readStoredRamSignals(), ...patch };
	try {
		if (typeof localStorage !== "undefined")
			localStorage.setItem(RAM_SIGNALS_KEY, JSON.stringify(next));
	} catch {
		/* best effort */
	}
	return next;
}

// ─── The probe ───────────────────────────────────────────────────────────────

let probe: DeviceProbe | null = null;
let probePromise: Promise<DeviceProbe> | null = null;
const listeners = new Set<(p: DeviceProbe) => void>();

function notify(): void {
	if (!probe) return;
	for (const fn of listeners) {
		try {
			fn(probe);
		} catch {
			/* ignore */
		}
	}
	try {
		(window as unknown as { __EC_deviceProbe?: DeviceProbe }).__EC_deviceProbe =
			probe;
	} catch {
		/* ignore */
	}
}

function ramSignalsFrom(
	stored: StoredRamSignals,
	live: {
		deviceMemoryGb: number | null;
		heapLimitBytes: number | null;
		renderer: string | null;
	},
): RamSignals {
	return {
		overrideBytes: stored.overrideBytes,
		deviceMemoryGb: live.deviceMemoryGb,
		heapLimitBytes: live.heapLimitBytes,
		renderer: live.renderer,
		crowdPriorBytes: stored.crowdPriorBytes,
		staircaseBytes:
			stored.staircase.confirmedBytes > 0
				? stored.staircase.confirmedBytes
				: null,
		provenBytes: stored.provenBytes,
	};
}

async function runProbe(): Promise<DeviceProbe> {
	const isMobile = isMobileBrowser();
	const nav = typeof navigator !== "undefined" ? navigator : null;
	const cores =
		nav?.hardwareConcurrency && nav.hardwareConcurrency > 0
			? nav.hardwareConcurrency
			: 4;
	const dm = (nav as unknown as { deviceMemory?: number } | null)?.deviceMemory;
	const deviceMemoryGb =
		typeof dm === "number" && Number.isFinite(dm) && dm > 0 ? dm : null;
	const heapReading = readHeap();
	const heap = heapReading
		? { limitBytes: heapReading.limitBytes, usedBytes: heapReading.usedBytes }
		: null;

	let renderer: string | null = null;
	let tier: DeviceProbe["tier"] = "mid";
	let platform: DeviceProbe["platform"] = { os: "Unknown", browser: "Unknown" };
	let maxEncodeShortSide: number | null = null;
	try {
		const core = await import("@actioneditor/core");
		const profile = await core.getDeviceProfile();
		renderer =
			profile.gpu.renderer && profile.gpu.renderer !== "Unknown"
				? profile.gpu.renderer
				: null;
		tier = profile.overallTier;
		platform = { os: profile.platform.os, browser: profile.platform.browser };
		// The ceiling probe encodes a real 4K frame. A phone never reports
		// itself as a render target for other work, so it skips the probe on
		// page load; its own export probes when Export opens (Toolbar). Absent
		// reads as unknown everywhere it is used.
		if (!isMobile) {
			try {
				const ceiling = await core.getEncodeCeiling(1920, 1080);
				if (ceiling.measured && ceiling.maxShortSide > 0)
					maxEncodeShortSide = ceiling.maxShortSide;
			} catch {
				/* absent means capable */
			}
		}
	} catch {
		/* core unavailable in this bundle: the probe still answers */
	}

	const webgpu = await probeWebGpu(renderer, isMobile);
	if (!renderer && webgpu?.description) renderer = webgpu.description;

	const stored = readStoredRamSignals();

	const ramEstimate = combineRamEstimate(
		ramSignalsFrom(stored, {
			deviceMemoryGb,
			heapLimitBytes: heap?.limitBytes ?? null,
			renderer,
		}),
	);

	return {
		isMobile,
		cores,
		deviceMemoryGb,
		ramEstimate,
		availableRamBytes: null,
		heap,
		crossOriginIsolated:
			(globalThis as unknown as { crossOriginIsolated?: boolean })
				.crossOriginIsolated === true,
		wasm: wasmFeatures(),
		webgpu,
		renderer,
		tier,
		platform,
		maxEncodeShortSide,
		priorGroup: devicePriorGroup({
			renderer,
			heapLimitBytes: heap?.limitBytes ?? null,
			platform: platform.os,
		}),
		probedAt: Date.now(),
	};
}

/** The probe, run once per realm. */
export function getDeviceProbe(): Promise<DeviceProbe> {
	if (probe) return Promise.resolve(probe);
	if (!probePromise) {
		probePromise = runProbe()
			.then((p) => {
				probe = p;
				notify();
				return p;
			})
			.catch((err) => {
				probePromise = null;
				throw err;
			});
	}
	return probePromise;
}

/** Whatever has resolved so far; null before the first probe settles. */
export function getDeviceProbeSync(): DeviceProbe | null {
	return probe;
}

export function subscribeDeviceProbe(fn: (p: DeviceProbe) => void): () => void {
	listeners.add(fn);
	if (probe) fn(probe);
	return () => listeners.delete(fn);
}

/**
 * Fold new RAM signals in (crowd prior, staircase step,
 * proven ceiling, override) and recompute the estimate. Persists them.
 */
export function updateRamSignals(
	patch: Partial<StoredRamSignals>,
): DeviceProbe | null {
	const stored = writeStoredRamSignals(patch);
	if (!probe) return null;
	probe = {
		...probe,
		ramEstimate: combineRamEstimate(
			ramSignalsFrom(stored, {
				deviceMemoryGb: probe.deviceMemoryGb,
				heapLimitBytes: probe.heap?.limitBytes ?? null,
				renderer: probe.renderer,
			}),
		),
	};
	notify();
	return probe;
}

/** Live free RAM, for a source that can read it. Nothing calls this now. */
export function setAvailableRam(bytes: number | null): void {
	if (!probe) return;
	probe = { ...probe, availableRamBytes: bytes };
	notify();
}

/** Whether the WebGPU adapter is real: present and not a software renderer. */
export async function isWebGpuUsable(): Promise<boolean> {
	const p = await getDeviceProbe().catch(() => null);
	return !!p?.webgpu && !p.webgpu.software;
}

/** The VRAM the GPU table knows for this card, or null. */
export function knownVramBytes(p: DeviceProbe): number | null {
	const hint = gpuMemoryHint(p.renderer ?? p.webgpu?.description ?? null);
	return hint?.vramBytes ?? null;
}

/** Test hook. */
export function _resetDeviceProbeForTests(): void {
	probe = null;
	probePromise = null;
}
