/**
 * llm-load-guard.ts — Crash-resilient bookkeeping for in-browser model loads.
 *
 * On mobile (notably iOS WKWebViews) the OS can jettison the web
 * content process during or right after a model load and silently reload the
 * page. That wipes the in-memory `ready` state in BrowserLLMEngine, so the user
 * is dropped back to a "click Load" button even though the weights are cached.
 *
 * This module leaves a breadcrumb in `sessionStorage` around each load so that,
 * after a reload, the UI can:
 *   1. Auto-resume the load from cache (no manual re-click), and
 *   2. Detect a reload-during-load loop and stop auto-resuming after a couple
 *      of consecutive crashes, so we never trap the user in an infinite loop.
 *
 * All state is per-tab (`sessionStorage`) and best-effort: any failure to read
 * or write is swallowed, since embedded webviews sometimes restrict storage.
 */

const BREADCRUMB_KEY = "llm_load_breadcrumb";
const CRASH_COUNT_KEY = "llm_crash_count";

/** After this many consecutive reload-during-load crashes, stop auto-resuming. */
export const MAX_LOAD_CRASHES = 2;

export type LoadPhase = "loading" | "ready";

export interface LoadBreadcrumb {
	/** Task category the load was for (e.g. "clipping"). */
	intent: string;
	/** Model id that was being loaded. */
	model: string;
	/** Where in the lifecycle the load was when the breadcrumb was written. */
	phase: LoadPhase;
	/** Timestamp (ms) the breadcrumb was written. */
	ts: number;
}

function safeSession(): Storage | null {
	try {
		if (typeof sessionStorage === "undefined") return null;
		return sessionStorage;
	} catch {
		return null;
	}
}

/** Record where a model load currently is, so a reload can be interpreted. */
export function recordLoadPhase(
	intent: string,
	model: string,
	phase: LoadPhase,
): void {
	const store = safeSession();
	if (!store) return;
	try {
		const crumb: LoadBreadcrumb = { intent, model, phase, ts: Date.now() };
		store.setItem(BREADCRUMB_KEY, JSON.stringify(crumb));
	} catch {
		/* storage restricted — best effort only */
	}
}

/** Read the last load breadcrumb, or null if none/unparseable. */
export function readLoadBreadcrumb(): LoadBreadcrumb | null {
	const store = safeSession();
	if (!store) return null;
	try {
		const raw = store.getItem(BREADCRUMB_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<LoadBreadcrumb>;
		if (!parsed || typeof parsed.model !== "string") return null;
		return {
			intent: typeof parsed.intent === "string" ? parsed.intent : "",
			model: parsed.model,
			phase: parsed.phase === "ready" ? "ready" : "loading",
			ts: typeof parsed.ts === "number" ? parsed.ts : 0,
		};
	} catch {
		return null;
	}
}

/** Remove the load breadcrumb (e.g. after a clean dispose). */
export function clearLoadBreadcrumb(): void {
	const store = safeSession();
	if (!store) return;
	try {
		store.removeItem(BREADCRUMB_KEY);
	} catch {
		/* best effort */
	}
}

/** Whether the current page view is a browser reload (vs. a fresh navigation). */
export function wasReload(): boolean {
	try {
		if (typeof performance === "undefined") return false;
		const entries = performance.getEntriesByType(
			"navigation",
		) as PerformanceNavigationTiming[];
		return entries[0]?.type === "reload";
	} catch {
		return false;
	}
}

function getCrashCount(): number {
	const store = safeSession();
	if (!store) return 0;
	try {
		return Number(store.getItem(CRASH_COUNT_KEY) || "0") || 0;
	} catch {
		return 0;
	}
}

function setCrashCount(n: number): void {
	const store = safeSession();
	if (!store) return;
	try {
		store.setItem(CRASH_COUNT_KEY, String(n));
	} catch {
		/* best effort */
	}
}

/**
 * Reset the consecutive-crash counter. Call after a model produces a real,
 * successful generation — proof it can actually run on this device.
 */
export function resetLoadCrashCount(): void {
	setCrashCount(0);
}

export interface AutoResumeAssessment {
	/** Whether the UI should auto-load the model without a manual click. */
	shouldAutoResume: boolean;
	/** Model id to resume, if any. */
	model: string | null;
	/** True if this page view looks like a reload during/after a load (a crash). */
	crashed: boolean;
	/** Consecutive crash count after this assessment. */
	crashCount: number;
}

/**
 * Assess, once per mount, whether to auto-resume a previously-loading model and
 * whether we appear to be stuck in a reload-during-load loop.
 *
 * - If this view is a reload AND we left a breadcrumb mid-load/at-ready, treat
 *   it as a crash and bump the counter.
 * - On a fresh navigation (not a reload), reset the counter — the user came back
 *   deliberately, so previous crashes shouldn't suppress auto-resume.
 * - Auto-resume only while the crash counter is below MAX_LOAD_CRASHES.
 */
export function assessAutoResume(): AutoResumeAssessment {
	const crumb = readLoadBreadcrumb();
	const reload = wasReload();
	const crashed =
		reload && !!crumb && (crumb.phase === "loading" || crumb.phase === "ready");

	let crashCount: number;
	if (crashed) {
		crashCount = getCrashCount() + 1;
		setCrashCount(crashCount);
	} else if (!reload) {
		crashCount = 0;
		setCrashCount(0);
	} else {
		crashCount = getCrashCount();
	}

	const shouldAutoResume = !!crumb?.model && crashCount < MAX_LOAD_CRASHES;

	return {
		shouldAutoResume,
		model: crumb?.model ?? null,
		crashed,
		crashCount,
	};
}
