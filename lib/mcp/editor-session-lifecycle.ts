/**
 * lib/mcp/editor-session-lifecycle.ts — how many sessions stay live, and for how
 * long.
 *
 * Live realms are a fixed-size cache keyed by recency of editing, so an agent
 * never has to know whether its template is currently loaded: editing the sixth
 * template parks the least-recently-edited of the first five and wakes the sixth.
 *
 * The cap is hardware-derived rather than a constant, because the thing it
 * protects against differs by machine. **In a browser the binding constraint is
 * not cores — it is one renderer process:** same-origin iframes share the top
 * page's renderer, so every realm shares that process's main thread and its ~4GB
 * heap, and an OOM takes every session with it. So N live realms buy *isolation*,
 * not throughput (CPU-parallel editing comes from worker pages, which are
 * separate processes), and the budget is measured in heap rather than cores.
 *
 * Isomorphic on purpose: the browser sizes its own cap from what it can measure
 * locally, and the server needs the same numbers to decide admission.
 */

/** A background realm with no edits for this long saves itself and hibernates. */
export const IDLE_HIBERNATE_MS = 60_000;

/**
 * How far back the *legacy* device pin looks for "who claimed the last editor
 * call". Registry-backed sessions do not use this: they stay live while their
 * realm's presence is fresh and hibernate after {@link IDLE_HIBERNATE_MS}.
 *
 * Kept equal to the browser's `__mcpEditorOwnsStore` claim so the fallback and
 * the tab stop defending the store at the same moment.
 */
export const EDITOR_SESSION_WINDOW_MS = 30 * 60_000;

/** One live session — the behavior before any of this shipped. */
export const MIN_LIVE_SESSIONS = 1;

/**
 * Ceiling per browser tab. Going beyond this needs **per-realm origins** (a
 * subdomain per realm) so Chrome gives each realm its own process and heap;
 * until then more realms just crowd one renderer.
 */
export const MAX_LIVE_SESSIONS_CEILING = 8;

/** What an unknown device gets once multi-session is enabled. */
export const DEFAULT_LIVE_SESSIONS = 5;

/** Assume this much heap per live realm until the real figure is measured. */
export const ESTIMATED_REALM_HEAP_MB = 350;

/** Below this share of free heap, shrink the cap instead of adding realms. */
export const HEAP_PRESSURE_RATIO = 0.25;

export interface SessionCapacityInput {
	/** Overall tier from detectDeviceCapabilities(). */
	tier?: "low" | "mid" | "high" | null;
	cpuCores?: number | null;
	/**
	 * `navigator.deviceMemory`. Spec-capped at 8 and quantized, so it says "not a
	 * potato" rather than how much RAM a workstation has — never the only input.
	 */
	memoryGb?: number | null;
	/** performance.memory.jsHeapSizeLimit - usedJSHeapSize, in MB. */
	heapHeadroomMb?: number | null;
	/** Share of the heap limit still free, for the shrink-on-pressure rule. */
	heapFreeRatio?: number | null;
	/** Total system RAM, for a worker box (worker_instances.ram_gb). */
	ramGb?: number | null;
	/** Test hook. Production always leaves this unset and sizes from hardware. */
	multiSessionEnabled?: boolean;
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

/**
 * How many realms may hold a project at once.
 *
 * Starts from the device tier, then applies every constraint we can actually
 * measure — and takes the *smallest*, because one exhausted budget is enough to
 * crash the renderer that holds all of them.
 */
export function maxLiveSessions(input: SessionCapacityInput): number {
	if (input.multiSessionEnabled === false) return MIN_LIVE_SESSIONS;

	const fromTier =
		input.tier === "low"
			? 2
			: input.tier === "mid"
				? 4
				: input.tier === "high"
					? 6
					: DEFAULT_LIVE_SESSIONS;
	let cap = fromTier;

	// Cores are a weak signal here (one renderer thread does the work), but a
	// 2-core machine should not be asked to hold six hydrated timelines.
	if (typeof input.cpuCores === "number" && input.cpuCores > 0) {
		cap = Math.min(
			cap,
			Math.max(MIN_LIVE_SESSIONS, Math.floor(input.cpuCores / 2)),
		);
	}

	// The real constraint: live heap headroom, divided by the per-realm cost.
	if (typeof input.heapHeadroomMb === "number" && input.heapHeadroomMb > 0) {
		cap = Math.min(
			cap,
			Math.max(
				MIN_LIVE_SESSIONS,
				Math.floor(input.heapHeadroomMb / ESTIMATED_REALM_HEAP_MB),
			),
		);
	}

	// Shrink on pressure, don't just grow: a renderer close to its limit should be
	// giving slots back, not taking more.
	if (
		typeof input.heapFreeRatio === "number" &&
		input.heapFreeRatio < HEAP_PRESSURE_RATIO
	) {
		cap = Math.max(MIN_LIVE_SESSIONS, Math.min(cap, 2));
	}

	return clamp(Math.round(cap), MIN_LIVE_SESSIONS, MAX_LIVE_SESSIONS_CEILING);
}

/**
 * Concurrent *users* on one worker box — each is a Chrome process with its own
 * profile, so this is the expensive dial.
 *
 * Comfy-capable boxes stay at 1 on purpose: Chromium has to quit to hand the GPU
 * back. The browser-editor image never installs Comfy, which is why that `1` was
 * only ever an accident of a shared default.
 */
export function maxWorkerContexts(opts: {
	ramGb?: number | null;
	comfyEnabled?: boolean;
}): number {
	if (opts.comfyEnabled) return 1;
	const ramGb =
		typeof opts.ramGb === "number" && opts.ramGb > 0 ? opts.ramGb : 0;
	if (!ramGb) return 1;
	// Leave ~6GB for the OS and the controller, then ~3GB per Chrome profile.
	return clamp(Math.floor((ramGb - 6) / 3), 1, 8);
}

/** Template pages one user may hold open inside their own worker context. */
export function maxSessionPagesPerUser(opts: {
	ramGb?: number | null;
	comfyEnabled?: boolean;
}): number {
	if (opts.comfyEnabled) return 1;
	const ramGb =
		typeof opts.ramGb === "number" && opts.ramGb > 0 ? opts.ramGb : 0;
	if (!ramGb) return 1;
	// A page is much cheaper than a context: one tab, no extra profile.
	return clamp(Math.floor((ramGb - 6) / 1.5), 1, 12);
}

/**
 * Pick the session to park when a new one needs a slot.
 *
 * Least recently edited first, and never one that is mid-job: a session with a
 * running `mcp_job` is holding state that job is about to use, so we wait for it
 * rather than pull the project out from under it (same rule as the worker pool's
 * `_tryEvictIdleLru`).
 */
export function pickSessionToHibernate<
	T extends { id: string; lastEditAt: string },
>(
	live: T[],
	opts: { busySessionIds?: Set<string>; keepSessionId?: string },
): T | null {
	const candidates = live
		.filter((s) => s.id !== opts.keepSessionId)
		.filter((s) => !opts.busySessionIds?.has(s.id))
		.sort((a, b) => (a.lastEditAt ?? "").localeCompare(b.lastEditAt ?? ""));
	return candidates[0] ?? null;
}

/** A project's own name, or "" while it is only the placeholder an empty canvas starts with. */
export function ownProjectName(name: string | null | undefined): string {
	const own = (name ?? "").trim();
	return own === "Untitled" || own === "Untitled Template" ? "" : own;
}

/**
 * Name for a session that is being parked before anyone saved it.
 *
 * `base` is the name the edit was given, else its pipeline's: an agent-started
 * canvas is often still "Untitled Template", which would collide with every
 * other unsaved begin. It is used as it is while no template has it, then
 * "Name 2", "Name 3".
 */
export function draftTemplateName(
	name: string,
	taken: string[],
): string {
	const base = name.trim() || "Untitled";
	const used = new Set(taken.map((name) => name.trim()).filter(Boolean));
	if (!used.has(base)) return base;
	let n = 2;
	while (used.has(`${base} ${n}`)) n += 1;
	return `${base} ${n}`;
}

