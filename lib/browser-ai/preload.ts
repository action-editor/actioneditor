/**
 * Two ways the LLM gets warm without anyone asking for it.
 *
 * Preload: on a capable, idle, visible desktop whose policy keeps models
 * around, load the primary writing model once its weights are already on the
 * device, so the first Generate or Director turn does not start with a load.
 * Never a download, never on mobile, never while anything heavy runs.
 *
 * Re-warm: an editor navigation still tears the page down (window.location
 * in the editor host), and the model with it. The crash guard's breadcrumbs
 * say what was resident; a clean navigation with an LLM crumb brings that
 * model back right away, since the user had it a second ago.
 *
 * `shouldPreload` and `shouldRewarm` are pure and unit-tested; the scheduler
 * around them is thin.
 */

import type { LoadCrumb } from "./crash-guard";
import type { DevicePolicy, PressureLevel } from "./types";

export const PRELOAD_IDLE_MS = 10_000;
export const PRELOAD_TICK_MS = 5_000;
export const REWARM_DELAY_MS = 1_500;

export interface PreloadContext {
	policy: DevicePolicy;
	preloadPref: "idle" | "off";
	isMobile: boolean;
	visible: boolean;
	/** The user has touched the page at least once this view. */
	interacted: boolean;
	idleMs: number;
	pressure: PressureLevel;
	/** The work gate has a heavy job running. */
	workBusy: boolean;
	/** Any family is loading or leased. */
	anyLeaseActive: boolean;
	/** An LLM is already resident (any variant). */
	llmLoaded: boolean;
	saveData: boolean;
	/** The primary model's weights are on the device; null = unknown. */
	cached: boolean | null;
	/** The crash guard has the primary blocked. */
	blocked: boolean;
	/** The budget can take the model without evicting anything. */
	affordable: boolean;
}

export interface PreloadDecision {
	ok: boolean;
	reason: string;
}

/**
 * What the warmers are doing right now, for the status card: a tab with no
 * model loaded should be able to say why, not just that nothing is there.
 */
export interface PreloadStatus {
	state: "waiting" | "loading" | "warm" | "failed";
	/** A `shouldPreload` reason, or the error / model for the other states. */
	reason: string;
	at: number;
}

let preloadStatus: PreloadStatus | null = null;
const preloadListeners = new Set<() => void>();

export function getPreloadStatus(): PreloadStatus | null {
	return preloadStatus;
}

export function subscribePreloadStatus(fn: () => void): () => void {
	preloadListeners.add(fn);
	return () => {
		preloadListeners.delete(fn);
	};
}

export function setPreloadStatus(next: Omit<PreloadStatus, "at"> | null): void {
	preloadStatus = next ? { ...next, at: Date.now() } : null;
	for (const fn of preloadListeners) fn();
}

const PRELOAD_REASON_TEXT: Record<string, string> = {
	"preload off": "off in your settings",
	"free policy": "off: this machine frees models aggressively",
	mobile: "off on phones",
	"save-data": "off while Data Saver is on",
	"already loaded": "a model is already loaded",
	blocked: "paused: this model crashed the tab recently",
	"cache unknown": "waiting: cannot tell whether the model is downloaded",
	"not cached": "waiting: the model is not downloaded yet (first use downloads it)",
	hidden: "waiting for this tab to be visible",
	"no interaction yet": "waiting for a first click or keypress",
	"input recent": `waiting for ${Math.round(PRELOAD_IDLE_MS / 1000)} s without input`,
	"work running": "waiting for the running job to finish",
	"lease active": "waiting: another model is loading or in use",
	"would evict": "waiting: loading it would push another model out",
};

/** One line for the status card. */
export function describePreloadStatus(status: PreloadStatus | null): string {
	if (!status) return "Idle preload: not started";
	if (status.state === "loading") return `Loading ${status.reason}…`;
	if (status.state === "warm") return `${status.reason} is warm`;
	if (status.state === "failed") return `Preload failed: ${status.reason}`;
	if (status.reason.startsWith("pressure ")) {
		return `Idle preload: waiting for memory pressure to ease (${status.reason.slice(9)})`;
	}
	return `Idle preload: ${PRELOAD_REASON_TEXT[status.reason] ?? status.reason}`;
}

export function shouldPreload(ctx: PreloadContext): PreloadDecision {
	if (ctx.preloadPref === "off") return { ok: false, reason: "preload off" };
	if (ctx.policy === "free") return { ok: false, reason: "free policy" };
	if (ctx.isMobile) return { ok: false, reason: "mobile" };
	if (ctx.saveData) return { ok: false, reason: "save-data" };
	if (ctx.llmLoaded) return { ok: false, reason: "already loaded" };
	if (ctx.blocked) return { ok: false, reason: "blocked" };
	if (ctx.cached !== true) return { ok: false, reason: ctx.cached === null ? "cache unknown" : "not cached" };
	if (!ctx.visible) return { ok: false, reason: "hidden" };
	if (!ctx.interacted) return { ok: false, reason: "no interaction yet" };
	if (ctx.idleMs < PRELOAD_IDLE_MS) return { ok: false, reason: "input recent" };
	if (ctx.pressure !== "ok") return { ok: false, reason: `pressure ${ctx.pressure}` };
	if (ctx.workBusy) return { ok: false, reason: "work running" };
	if (ctx.anyLeaseActive) return { ok: false, reason: "lease active" };
	if (!ctx.affordable) return { ok: false, reason: "would evict" };
	return { ok: true, reason: "idle and cached" };
}

export interface RewarmContext {
	crashed: boolean;
	crumbs: LoadCrumb[];
	policy: DevicePolicy;
	isMobile: boolean;
	pressure: PressureLevel;
	blocked: (variant: string | null) => boolean;
}

/** The LLM variant to bring back after a navigation, or null. */
export function shouldRewarm(ctx: RewarmContext): { variant: string; reason: string } | null {
	if (ctx.crashed) return null;
	if (ctx.isMobile) return null;
	// A weak machine reloads only on an explicit action.
	if (ctx.policy === "free") return null;
	if (ctx.pressure === "critical") return null;
	const crumb = ctx.crumbs.find((c) => c.family === "llm" && c.phase === "ready" && c.variant);
	if (!crumb?.variant) return null;
	if (ctx.blocked(crumb.variant)) return null;
	return { variant: crumb.variant, reason: "resident before navigation" };
}

/**
 * Run both warmers in this realm. Idempotent per page; returns a stop.
 * `host` (the AI window) warms nothing: the tab decides what it holds.
 */
export function startLlmWarmers(opts: { host?: boolean } = {}): () => void {
	if (typeof window === "undefined" || opts.host) return () => {};
	let stopped = false;
	const stops: Array<() => void> = [];
	let interacted = false;
	let lastInput = Date.now();
	const onInput = () => {
		interacted = true;
		lastInput = Date.now();
	};
	const events = ["pointerdown", "keydown", "wheel", "touchstart"];
	for (const ev of events) window.addEventListener(ev, onInput, { passive: true });
	stops.push(() => {
		for (const ev of events) window.removeEventListener(ev, onInput);
	});

	void (async () => {
		const [manager, probeMod, pressure, gate, session, crash, cache, prefMod, familyMod] = await Promise.all([
			import("./model-manager"),
			import("./device-probe"),
			import("./pressure-monitor"),
			import("./work-gate"),
			import("./llm-session"),
			import("./crash-guard"),
			import("./cache-tools"),
			import("./browser-ai-preference"),
			import("./families/llm"),
		]);
		if (stopped) return;
		const probe = await probeMod.getDeviceProbe().catch(() => null);
		if (stopped || !probe) return;
		const saveData = !!(navigator as unknown as { connection?: { saveData?: boolean } }).connection?.saveData;

		const readPref = async () => {
			try {
				const { useSettingsStore } = await import("@/packages/actioneditor-editor/stores/settings-store");
				const s = useSettingsStore.getState();
				return { pref: s.browserAi, taskModelPreferences: s.taskModelPreferences };
			} catch {
				return { pref: null, taskModelPreferences: null };
			}
		};

		// Re-warm first: the user just navigated with a model loaded.
		const boot = manager.getBootAssessment();
		const rewarm = boot
			? shouldRewarm({
					crashed: boot.crashed,
					crumbs: boot.crumbs,
					policy: manager.getPolicy(),
					isMobile: probe.isMobile,
					pressure: pressure.getPressure(),
					blocked: (v) => crash.isBlocked("llm", v),
				})
			: null;
		if (rewarm) {
			const parsed = familyMod.parseLlmVariant(rewarm.variant);
			if (parsed?.backendId) {
				await new Promise((r) => setTimeout(r, REWARM_DELAY_MS));
				if (stopped) return;
				try {
					const lease = await session.acquireLlm({
						modelId: parsed.modelId,
						backendId: parsed.backendId,
						customGgufUrl: parsed.customGgufUrl,
						priority: "idle",
						reason: "re-warm after navigation",
						noFallback: true,
						// Only what is already downloaded: a re-warm is nobody's yes to a download.
						download: "never",
					});
					lease.release();
				} catch {
					/* the next real request loads it */
				}
			}
		}

		// Preload: once per page view, when the idle conditions hold.
		let done = false;
		let busy = false;
		let cachedFor: string | null = null;
		let cached: boolean | null = null;
		const tick = async () => {
			if (done || busy || stopped) return;
			busy = true;
			try {
				const { pref, taskModelPreferences } = await readPref();
				const choice = prefMod.resolveLlmChoice("contentWriting", { pref, taskModelPreferences });
				const variant = familyMod.llmVariant(choice.backendId, choice.modelId, choice.customGgufUrl);
				if (cachedFor !== variant) {
					cached = await cache.isLlmCached(choice);
					cachedFor = variant;
				}
				const snap = manager.getSnapshot();
				const llm = snap.entries.find((e) => e.family === "llm");
				const decision = shouldPreload({
					policy: manager.getPolicy(),
					preloadPref: pref?.preload ?? "idle",
					isMobile: probe.isMobile,
					visible: typeof document !== "undefined" && !document.hidden,
					interacted,
					idleMs: Date.now() - lastInput,
					pressure: pressure.getPressure(),
					workBusy: gate.isWorkBusy(),
					anyLeaseActive: snap.entries.some((e) => e.leases > 0 || e.state === "loading"),
					llmLoaded: !!llm && (llm.state === "ready" || llm.state === "loading"),
					saveData,
					cached,
					blocked: crash.isBlocked("llm", variant),
					affordable: (() => {
						// `wouldEvict` is the list of models that would go; an empty list
						// is still truthy, which is how this stayed false on every device.
						const a = manager.canAfford("llm", variant);
						return a.ok && a.wouldEvict.length === 0;
					})(),
				});
				if (!decision.ok) {
					setPreloadStatus({ state: "waiting", reason: decision.reason });
					return;
				}
				done = true;
				const label = choice.modelId;
				setPreloadStatus({ state: "loading", reason: label });
				try {
					const lease = await session.acquireLlm({
						task: "contentWriting",
						priority: "idle",
						reason: "preload",
						noFallback: true,
						download: "never",
					});
					lease.release();
					setPreloadStatus({ state: "warm", reason: label });
				} catch (err) {
					// A preload that failed is just not warm; the card says why.
					setPreloadStatus({
						state: "failed",
						reason: err instanceof Error ? err.message : String(err),
					});
				}
			} finally {
				busy = false;
			}
		};
		const timer = setInterval(() => void tick(), PRELOAD_TICK_MS);
		stops.push(() => clearInterval(timer));
	})();

	return () => {
		stopped = true;
		for (const fn of stops.splice(0)) fn();
	};
}
