/**
 * Budget and eviction, as pure functions over the ledger.
 *
 * Budget, not ownership: several families may be resident while their bytes
 * fit; when a new one does not fit, the planner names which idle, lease-free,
 * unpinned entries go, idle work first, oldest first. It never evicts a family
 * with an open lease, and it never evicts anything on an observe-mode device:
 * the manager decides whether to act on the plan.
 */

import type { RamEstimate } from "./ram-estimate";
import {
	type DevicePolicy,
	GB,
	type GpuClass,
	type LeasePriority,
	type LedgerEntry,
	MB,
	type ModelFamily,
	PRIORITY_RANK,
	type PressureLevel,
} from "./types";

// ─── Budget derivation ───────────────────────────────────────────────────────

export interface BudgetInputs {
	ram: RamEstimate;
	isMobile: boolean;
	tier: "low" | "mid" | "high" | null;
	gpu: {
		class: GpuClass;
		/** adapter.limits.maxBufferSize, bytes. */
		maxBufferSize: number | null;
		/** From the GPU name table or the opt-in VRAM probe, bytes. */
		knownVramBytes: number | null;
	} | null;
	/** Settings overrides, bytes. */
	ramBudgetOverride?: number | null;
	vramBudgetOverride?: number | null;
	/** Learned budget from real sessions (grown after quiet time over budget, shrunk after OOM). */
	learnedRamBytes?: number | null;
	learnedVramBytes?: number | null;
	policyOverride?: DevicePolicy | "auto" | null;
}

export interface Budget {
	ramBytes: number;
	vramBytes: number;
	/** Unified memory: VRAM and RAM are the same pool, so one figure covers both. */
	sharedPool: boolean;
	policy: DevicePolicy;
	ramSource: "override" | "learned" | "estimate" | "default";
	vramSource:
		| "override"
		| "learned"
		| "probe"
		| "table"
		| "limits"
		| "class"
		| "none";
}

/** Share of estimated RAM the tab may fill with models. */
export const RAM_BUDGET_SHARE = 0.45;
export const RAM_BUDGET_MIN = 2 * GB;
export const RAM_BUDGET_MAX = 24 * GB;
/** The budget when the only thing known is Chrome's "8 or more". */
export const RAM_BUDGET_AT_CAP = 6 * GB;
/** The budget when nothing is known (Safari, Firefox). */
export const RAM_BUDGET_UNKNOWN = 3 * GB;
export const RAM_BUDGET_MOBILE = 1 * GB;
/** The learned budget may not drift further than this from the derived one. */
export const LEARNED_BAND = 0.5;

export const VRAM_BUDGET_DISCRETE_MAX = 16 * GB;
export const VRAM_BUDGET_INTEGRATED = 2 * GB;
/** Below this `maxStorageBufferBindingSize` the 9B WebLLM cannot bind its tensors. */
export const MIN_STORAGE_BINDING_FOR_HEAVY = 1 * GB;

function clamp(n: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, n));
}

function positive(n: number | null | undefined): n is number {
	return typeof n === "number" && Number.isFinite(n) && n > 0;
}

export function deriveRamBudget(inputs: BudgetInputs): {
	bytes: number;
	source: Budget["ramSource"];
} {
	if (positive(inputs.ramBudgetOverride))
		return { bytes: inputs.ramBudgetOverride, source: "override" };
	if (inputs.isMobile) return { bytes: RAM_BUDGET_MOBILE, source: "default" };

	let derived: number;
	const ram = inputs.ram;
	if (ram.source === "default") {
		derived = RAM_BUDGET_UNKNOWN;
	} else if (ram.source === "deviceMemory" && ram.atDeviceMemoryCap) {
		derived = RAM_BUDGET_AT_CAP;
	} else {
		derived = clamp(
			ram.bytes * RAM_BUDGET_SHARE,
			RAM_BUDGET_MIN,
			RAM_BUDGET_MAX,
		);
	}
	if (positive(inputs.learnedRamBytes)) {
		const lo = derived * (1 - LEARNED_BAND);
		const hi = derived * (1 + LEARNED_BAND);
		return {
			bytes: Math.round(clamp(inputs.learnedRamBytes, lo, hi)),
			source: "learned",
		};
	}
	return { bytes: Math.round(derived), source: "estimate" };
}

export function deriveVramBudget(
	inputs: BudgetInputs,
	ramBudgetBytes: number,
): { bytes: number; source: Budget["vramSource"]; sharedPool: boolean } {
	if (positive(inputs.vramBudgetOverride)) {
		return {
			bytes: inputs.vramBudgetOverride,
			source: "override",
			sharedPool: false,
		};
	}
	const gpu = inputs.gpu;
	if (!gpu || gpu.class === "software")
		return { bytes: 0, source: "none", sharedPool: false };
	if (gpu.class === "unified") {
		return { bytes: ramBudgetBytes, source: "class", sharedPool: true };
	}
	let derived: number;
	let source: Budget["vramSource"];
	if (gpu.class === "integrated") {
		derived = VRAM_BUDGET_INTEGRATED;
		source = "class";
	} else if (positive(gpu.knownVramBytes)) {
		derived = Math.min(gpu.knownVramBytes * 0.8, VRAM_BUDGET_DISCRETE_MAX);
		source = "table";
	} else if (positive(gpu.maxBufferSize)) {
		derived = clamp(gpu.maxBufferSize * 2, 1 * GB, 6 * GB);
		source = "limits";
	} else {
		derived = 2 * GB;
		source = "class";
	}
	if (positive(inputs.learnedVramBytes)) {
		const lo = derived * (1 - LEARNED_BAND);
		const hi = derived * (1 + LEARNED_BAND);
		return {
			bytes: Math.round(clamp(inputs.learnedVramBytes, lo, hi)),
			source: "learned",
			sharedPool: false,
		};
	}
	return { bytes: Math.round(derived), source, sharedPool: false };
}

/**
 * Pin on a strong machine with room, free aggressively on a weak one, and
 * balance in between. Phones always free: the webview is killed long before a
 * budget is reached.
 */
export function devicePolicyFor(input: {
	isMobile: boolean;
	tier: "low" | "mid" | "high" | null;
	ramBudgetBytes: number;
	override?: DevicePolicy | "auto" | null;
}): DevicePolicy {
	if (input.override && input.override !== "auto") return input.override;
	if (input.isMobile) return "free";
	if (input.tier === "low" || input.ramBudgetBytes < 3 * GB) return "free";
	if (input.tier === "high" && input.ramBudgetBytes >= 6 * GB) return "pin";
	return "balanced";
}

export function deriveBudget(inputs: BudgetInputs): Budget {
	const ram = deriveRamBudget(inputs);
	const vram = deriveVramBudget(inputs, ram.bytes);
	const policy = devicePolicyFor({
		isMobile: inputs.isMobile,
		tier: inputs.tier,
		ramBudgetBytes: ram.bytes,
		override: inputs.policyOverride ?? null,
	});
	return {
		ramBytes: ram.bytes,
		vramBytes: vram.bytes,
		sharedPool: vram.sharedPool,
		policy,
		ramSource: ram.source,
		vramSource: vram.source,
	};
}

// ─── Idle TTL ────────────────────────────────────────────────────────────────

/**
 * How long a lease-free family may stay resident before the sweeper frees it,
 * or null for "keep it". Pinned entries never expire.
 */
export function idleTtlMs(policy: DevicePolicy, bytes: number): number | null {
	if (policy === "pin") return null;
	if (policy === "balanced") return bytes > 500 * MB ? 10 * 60_000 : null;
	return bytes > 200 * MB ? 2 * 60_000 : null;
}

// ─── Eviction ────────────────────────────────────────────────────────────────

/** Share of the budget kept free while any lease is active, so a running job has scratch room. */
export const ACTIVE_HEADROOM = 0.15;

export interface EvictionRequest {
	entries: LedgerEntry[];
	/** The family asking, so its own current entry is not counted twice. */
	family: ModelFamily;
	variant: string | null;
	needRamBytes: number;
	needVramBytes: number;
	priority: LeasePriority;
	budget: Budget;
	/** Bytes other realms (hidden session iframes, the AI window) report resident. */
	otherRealmsRamBytes: number;
	otherRealmsVramBytes: number;
	pressure: PressureLevel;
}

export interface EvictionPlan {
	/** Admit the request. False only when nothing can be freed and the requester may not run over. */
	ok: boolean;
	/** Entries to unload, in order. Empty when the request already fits. */
	evict: LedgerEntry[];
	/** True when the request is admitted although it does not fit after eviction. */
	overBudget: boolean;
	/** Entries that hold the bytes and cannot be touched: leased or pinned. */
	blockedBy: LedgerEntry[];
	/** Bytes short after everything evictable goes (0 when it fits). */
	shortRamBytes: number;
	shortVramBytes: number;
}

function entryBytes(e: LedgerEntry, pool: "ram" | "vram"): number {
	return pool === "ram" ? e.ramBytes : e.vramBytes;
}

/** Order candidates go: idle before background before interactive, then least recently used. */
export function evictionOrder(a: LedgerEntry, b: LedgerEntry): number {
	const byPriority = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
	if (byPriority !== 0) return byPriority;
	return a.lastUsed - b.lastUsed;
}

/** Entries the planner is allowed to remove. */
export function isEvictable(e: LedgerEntry): boolean {
	return (
		(e.state === "ready" || e.state === "error") &&
		e.leases === 0 &&
		!e.pinned &&
		// Another tab of this browser is using this copy (shared-models/).
		!e.sharing?.keptForOthers
	);
}

export function planEviction(req: EvictionRequest): EvictionPlan {
	const resident = req.entries.filter(
		(e) =>
			(e.state === "ready" ||
				e.state === "loading" ||
				e.state === "evicting") &&
			!(e.family === req.family && e.variant === req.variant),
	);
	const anyLease =
		resident.some((e) => e.leases > 0) || req.priority !== "idle";
	const headroom = anyLease ? ACTIVE_HEADROOM : 0;
	const ramCap = req.budget.ramBytes * (1 - headroom);
	// On unified memory every byte is one pool. The VRAM side is folded into RAM
	// and the separate VRAM test becomes vacuous.
	const shared = req.budget.sharedPool;
	const vramCap = shared
		? Number.POSITIVE_INFINITY
		: req.budget.vramBytes * (1 - headroom);

	const needRam = shared
		? req.needRamBytes + req.needVramBytes
		: req.needRamBytes;
	const needVram = shared ? 0 : req.needVramBytes;

	const sum = (list: LedgerEntry[], pool: "ram" | "vram") =>
		list.reduce(
			(n, e) => n + (shared ? e.ramBytes + e.vramBytes : entryBytes(e, pool)),
			0,
		);

	const usedRam =
		sum(resident, "ram") +
		(shared
			? req.otherRealmsRamBytes + req.otherRealmsVramBytes
			: req.otherRealmsRamBytes);
	const usedVram = shared
		? 0
		: sum(resident, "vram") + req.otherRealmsVramBytes;

	let shortRam = Math.max(0, usedRam + needRam - ramCap);
	let shortVram = Math.max(0, usedVram + needVram - vramCap);
	const evict: LedgerEntry[] = [];
	if (shortRam <= 0 && shortVram <= 0) {
		return {
			ok: true,
			evict,
			overBudget: false,
			blockedBy: [],
			shortRamBytes: 0,
			shortVramBytes: 0,
		};
	}

	const candidates = resident.filter(isEvictable).sort(evictionOrder);
	for (const c of candidates) {
		if (shortRam <= 0 && shortVram <= 0) break;
		const cRam = shared ? c.ramBytes + c.vramBytes : c.ramBytes;
		const cVram = shared ? 0 : c.vramBytes;
		// Skip an entry that frees nothing this request is short of.
		if ((shortRam > 0 && cRam > 0) || (shortVram > 0 && cVram > 0)) {
			evict.push(c);
			shortRam = Math.max(0, shortRam - cRam);
			shortVram = Math.max(0, shortVram - cVram);
		}
	}

	const fits = shortRam <= 0 && shortVram <= 0;
	const blockedBy = resident.filter((e) => !isEvictable(e));
	if (fits) {
		return {
			ok: true,
			evict,
			overBudget: false,
			blockedBy: [],
			shortRamBytes: 0,
			shortVramBytes: 0,
		};
	}
	// Interactive work proceeds over budget while the tab is not already in
	// trouble; background and idle work waits for the holders to let go.
	const ok = req.priority === "interactive" && req.pressure !== "critical";
	return {
		ok,
		evict,
		overBudget: ok,
		blockedBy,
		shortRamBytes: shortRam,
		shortVramBytes: shortVram,
	};
}

/** Everything evictable, largest first, until `untilFreeBytes` is reached. Used on critical pressure. */
export function planPressureEviction(
	entries: LedgerEntry[],
	untilFreeBytes: number,
): LedgerEntry[] {
	const out: LedgerEntry[] = [];
	let freed = 0;
	const candidates = entries
		.filter(isEvictable)
		.sort((a, b) => b.ramBytes + b.vramBytes - (a.ramBytes + a.vramBytes));
	for (const c of candidates) {
		if (freed >= untilFreeBytes) break;
		out.push(c);
		freed += c.ramBytes + c.vramBytes;
	}
	return out;
}

/** Ledger totals, counted the way the budget counts them. */
export function residentTotals(entries: LedgerEntry[]): {
	ramBytes: number;
	vramBytes: number;
} {
	let ramBytes = 0;
	let vramBytes = 0;
	for (const e of entries) {
		if (
			e.state === "ready" ||
			e.state === "loading" ||
			e.state === "evicting"
		) {
			ramBytes += e.ramBytes;
			vramBytes += e.vramBytes;
		}
	}
	return { ramBytes, vramBytes };
}
