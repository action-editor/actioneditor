/**
 * Per-device circuit breaker for heavy MCP work.
 *
 * The 15 s claim grace (app/api/worker/pending/route.ts) hands a user's tab
 * every transcription or LLM job first. A tab that keeps failing them (a model
 * that will not load, a GPU that is lost) is handed the same job again on each
 * retry, and the worker only gets it after the tab has failed it once more.
 * After two failures of a class in ten minutes the device is degraded for that
 * class for thirty minutes: the tab stops claiming it, dispatch stops counting
 * the device as capable, and the worker takes it right away.
 *
 * Pure. The tab keeps its own copy (mcp-relay-client.ts) and the server keeps
 * one per device row (`device_sessions.recent_failures`), both through here.
 */

export const FAILURE_WINDOW_MS = 10 * 60_000;
export const FAILURES_TO_TRIP = 2;
export const TRIP_MS = 30 * 60_000;

/** The demand classes a breaker covers; `light` work never trips one. */
export type BreakerClass = "model" | "gpu" | "render" | "index";
export const BREAKER_CLASSES: readonly BreakerClass[] = ["model", "gpu", "render", "index"];

export interface BreakerEntry {
	/** Epoch ms of recent failures, oldest first, inside the window. */
	failures: number[];
	/** Epoch ms the breaker tripped, while it is open. */
	trippedAt: number | null;
}

export type BreakerState = Partial<Record<BreakerClass, BreakerEntry>>;

export function isBreakerClass(v: unknown): v is BreakerClass {
	return v === "model" || v === "gpu" || v === "render" || v === "index";
}

function prune(entry: BreakerEntry | undefined, now: number): BreakerEntry {
	const failures = (entry?.failures ?? []).filter(
		(t) => typeof t === "number" && Number.isFinite(t) && now - t < FAILURE_WINDOW_MS && t <= now,
	);
	const trippedAt =
		typeof entry?.trippedAt === "number" && now - entry.trippedAt < TRIP_MS ? entry.trippedAt : null;
	return { failures, trippedAt };
}

/** A failure of this class just happened; returns the new state. */
export function recordFailure(state: BreakerState, cls: BreakerClass, now: number = Date.now()): BreakerState {
	const entry = prune(state[cls], now);
	entry.failures = [...entry.failures, now];
	if (entry.failures.length >= FAILURES_TO_TRIP && entry.trippedAt === null) entry.trippedAt = now;
	return { ...state, [cls]: entry };
}

/** A success of this class closes the breaker and forgets the failures. */
export function recordSuccess(state: BreakerState, cls: BreakerClass): BreakerState {
	if (!state[cls]) return state;
	const next = { ...state };
	delete next[cls];
	return next;
}

export function isDegraded(state: BreakerState | null | undefined, cls: BreakerClass, now: number = Date.now()): boolean {
	if (!state) return false;
	return prune(state[cls], now).trippedAt !== null;
}

export function degradedClasses(state: BreakerState | null | undefined, now: number = Date.now()): BreakerClass[] {
	if (!state) return [];
	return BREAKER_CLASSES.filter((cls) => isDegraded(state, cls, now));
}

/** When the breaker for this class closes again, or null while it is closed. */
export function degradedUntil(state: BreakerState | null | undefined, cls: BreakerClass, now: number = Date.now()): number | null {
	if (!state) return null;
	const t = prune(state[cls], now).trippedAt;
	return t === null ? null : t + TRIP_MS;
}

/** A stored JSON value → state, dropping anything that is not ours. */
export function parseBreakerState(raw: unknown, now: number = Date.now()): BreakerState {
	if (!raw || typeof raw !== "object") return {};
	const out: BreakerState = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!isBreakerClass(key) || !value || typeof value !== "object") continue;
		const v = value as { failures?: unknown; trippedAt?: unknown };
		const entry = prune(
			{
				failures: Array.isArray(v.failures) ? (v.failures.filter((t) => typeof t === "number") as number[]) : [],
				trippedAt: typeof v.trippedAt === "number" ? v.trippedAt : null,
			},
			now,
		);
		if (entry.failures.length > 0 || entry.trippedAt !== null) out[key] = entry;
	}
	return out;
}
