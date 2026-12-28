/**
 * The browser AI model manager: one ledger of what is resident in this realm,
 * leases that keep a family loaded while it is used, a budget that decides
 * what else may load, and eviction that frees idle families instead of
 * whatever happened to be loaded last.
 *
 * Budget, not ownership. Kokoro may sit beside the Director's LLM while both
 * fit; Chatterbox asks for room and gets it from whatever is idle. A family
 * with an open lease is never evicted. What happens on a decision depends on
 * the enforce mode: `observe` records what would have been done and loads
 * anyway, `soft` frees only idle work, `enforce` runs the full policy.
 *
 * Families register adapters (families/*.ts) that know how to load and unload;
 * a family may also register in tracking mode (the gpu-arbitration wrapper),
 * where the caller loads and tells the ledger afterwards.
 */

import { llmIdLabel } from "../llm/backends/own-models";
import {
	type Budget,
	type BudgetInputs,
	deriveBudget,
	idleTtlMs,
	isEvictable,
	planEviction,
	planPressureEviction,
	residentTotals,
} from "./budget";
import {
	assessCrashOnBoot,
	type CrashAssessment,
	blockFamily,
	blockedUntil,
	markLoadReady,
	markLoadStart,
	markPagehide,
	markUnloaded,
} from "./crash-guard";
import {
	type DeviceProbe,
	getDeviceProbe,
	knownVramBytes,
	subscribeDeviceProbe,
	updateRamSignals,
} from "./device-probe";
import { estimateFamilyBytes } from "./model-sizes";
import {
	getPressure,
	reportGpuError,
	setResidentBytesGetter,
	startPressureMonitor,
	subscribePressure,
} from "./pressure-monitor";
import { PROVEN_HOLD_MS, nextProvenCeiling } from "./ram-estimate";
import {
	broadcastRealm,
	countedRealmReports,
	forgetRealm,
	otherRealmReports,
	otherRealms,
	realmId,
	setLiveRealms,
	startRealmSync,
	subscribeRealms,
} from "./realm-sync";
import { isIgnoredHolder, setSharedBridge } from "./shared-models/bridge";
import { browserChannels, type HeldModelInfo, type HostHooks, SharedModelsHost } from "./shared-models/host";
import { browserLocks } from "./shared-models/locks";
import {
	isRetryableSharedError,
	type ModelBuild,
	modelKey,
	OTHER_TAB,
	type QueueInfo,
	SHARED_WORKER_NAME,
	SharedModelError,
} from "./shared-models/protocol";
import type { CallHandlers } from "./shared-models/rpc";
import { recordBrowserAiEvent } from "./telemetry";
import {
	type BrowserAiNotice,
	BudgetExceededError,
	type DevicePolicy,
	type EnforceMode,
	type EntryState,
	type FamilyEstimate,
	type LeasePriority,
	type LedgerEntry,
	MB,
	type ModelFamily,
	PRIORITY_RANK,
	type PressureLevel,
	formatBytes,
} from "./types";

// ─── Family adapters ─────────────────────────────────────────────────────────

export interface LoadProgress {
	loaded?: number;
	total?: number;
	/** 0..1 when the loader reports a fraction instead of bytes. */
	pct?: number;
	message?: string;
}

export interface FamilySpec {
	family: ModelFamily;
	/** One variant at a time: a second variant replaces the first (the LLM, Whisper). */
	singleVariant: boolean;
	estimate?: (
		variant: string | null,
		probe: DeviceProbe | null,
	) => FamilyEstimate;
	/** Absent for tracking-mode families: the caller loads and calls `noteLoaded`. */
	load?: (
		variant: string | null,
		opts: { onProgress: (p: LoadProgress) => void; signal?: AbortSignal },
	) => Promise<void>;
	unload?: () => Promise<void> | void;
	isLoaded?: (variant: string | null) => boolean;
	/**
	 * One copy per browser (shared-models/): the first realm to load a build
	 * holds it, and every other tab of this browser uses that copy instead of
	 * loading its own. Absent: each realm loads its own, as before. A family
	 * may only opt in once every entry point that runs its model either goes
	 * through `runShared` or uses the proxy `attachRemote` installs.
	 */
	share?: {
		/** False for a variant that holds nothing in this browser (a model on a server). Default: shared. */
		enabled?: (variant: string | null) => boolean;
		/** The build a variant loads: backend and dtype make different builds. Default: family + variant. */
		build?: (variant: string | null) => ModelBuild;
		/** Point this realm's client at the holder's copy (the LLM engine gets a proxy backend). */
		attachRemote?: (variant: string | null, remote: RemoteModel) => Promise<void> | void;
		/** Undo `attachRemote`. Called synchronously when the holder goes or a local load replaces it. */
		detachRemote?: () => void;
	};
}

/** What `attachRemote` gets: calls to the holder, and a way back when it goes. */
export interface RemoteModel {
	/** "another tab of this browser" or "this browser's shared AI worker". */
	readonly where: string;
	/** Run one of the family's registered tasks on the holder's copy. */
	call(task: string, payload: unknown, h?: CallHandlers & { priority?: LeasePriority; reason?: string }): Promise<unknown>;
	/** The holder closed or let the model go: load it here, or use the next holder. Resolves once routed. */
	reroute(): Promise<void>;
}

export interface AcquireOptions {
	variant?: string | null;
	reason: string;
	priority?: LeasePriority;
	pin?: boolean;
	signal?: AbortSignal;
	onProgress?: (p: LoadProgress) => void;
	/** Called when a higher-priority request wants this family's slot; release soon. */
	onYield?: () => void;
	/** A job pinned to this realm's own editor session: a light realm may still load for it. */
	sessionJob?: boolean;
	/** Load even if the crash guard blocked this variant (explicit user action). */
	force?: boolean;
	/**
	 * Run the model in this realm: load it here when no tab holds it, and throw
	 * a retryable SharedModelError ("not-holder") when another tab does, rather
	 * than attaching to that copy. For the local half of `runShared` and the
	 * holder's own leases for other tabs.
	 */
	sharedLocalOnly?: boolean;
	/**
	 * Runs before a load in this realm, never for a model already resident or
	 * loading: the download question (download-consent.ts). A throw ends the
	 * acquire with nothing loaded or switched out.
	 */
	beforeLoad?: () => Promise<void>;
}

export interface Lease {
	readonly id: number;
	readonly family: ModelFamily;
	readonly variant: string | null;
	readonly priority: LeasePriority;
	readonly released: boolean;
	release(): void;
}

export class FamilyBusyError extends Error {
	readonly family: ModelFamily;
	constructor(family: ModelFamily, message: string) {
		super(message);
		this.name = "FamilyBusyError";
		this.family = family;
	}
}

export class FamilyBlockedError extends Error {
	readonly family: ModelFamily;
	readonly until: number;
	constructor(family: ModelFamily, variant: string | null, until: number) {
		super(
			`${family}${variant ? ` (${variant})` : ""} crashed this browser recently and is paused until ${new Date(until).toLocaleTimeString()}. Choose a smaller model or try again later.`,
		);
		this.name = "FamilyBlockedError";
		this.family = family;
		this.until = until;
	}
}

interface InternalLease {
	id: number;
	family: ModelFamily;
	variant: string | null;
	priority: LeasePriority;
	onYield?: () => void;
	released: boolean;
}

interface Entry extends LedgerEntry {
	loadPromise: Promise<void> | null;
	loadVariant: string | null;
	leaseList: InternalLease[];
	/** Resolvers waiting for every lease to go, so a variant switch can proceed. */
	freeWaiters: Array<() => void>;
	/** Epoch ms the entry became ready, for the proven-ceiling hold timer. */
	readyAt: number | null;
	/** Load progress for everyone waiting on this load, not only the realm call that started it. */
	progressListeners: Set<(p: LoadProgress) => void>;
	/** Set while this realm uses another realm's copy instead of its own. */
	shared: RemoteRoute | null;
}

interface RemoteRoute {
	key: string;
	holder: string;
	where: "tab" | "worker";
	/** The lease the holder keeps for this realm while this realm has leases open. */
	leaseId: string | null;
	opening: Promise<void> | null;
	/** The first acquire's attach, which concurrent acquires join. */
	attaching: Promise<void> | null;
}

/** A call this realm sent to another realm's copy, for the status surfaces. */
export interface RemoteCall {
	id: number;
	family: ModelFamily;
	variant: string | null;
	task: string;
	where: "tab" | "worker";
	queue: QueueInfo | null;
	since: number;
}

export interface SharingSnapshot {
	/** This realm's id in the shared-models layer. */
	self: string;
	/** Models this realm holds for the browser, with other tabs' demand. */
	held: HeldModelInfo[];
	/** Calls this realm is waiting on in another tab or the shared worker. */
	calls: RemoteCall[];
}

/** Another realm of this browser that counts toward the shared budget, with what it holds. */
export interface OtherRealmView {
	id: string;
	kind: "tab" | "worker";
	ramBytes: number;
	vramBytes: number;
	models: Array<{ family: string; variant: string | null; ramBytes: number; vramBytes: number; state: string }>;
}

export interface ManagerSnapshot {
	entries: LedgerEntry[];
	budget: Budget | null;
	policy: DevicePolicy;
	mode: EnforceMode;
	pressure: PressureLevel;
	resident: { ramBytes: number; vramBytes: number };
	scratchBytes: number;
	otherRealms: { ramBytes: number; vramBytes: number; count: number };
	realmPolicy: "normal" | "light";
	notices: BrowserAiNotice[];
	/** Null when sharing is off here (no Web Locks or BroadcastChannel, or switched off). */
	sharing?: SharingSnapshot | null;
	/** The other tabs (and the shared worker) counted in `otherRealms`, model by model. */
	others?: OtherRealmView[];
}

// ─── State ───────────────────────────────────────────────────────────────────

const specs = new Map<ModelFamily, FamilySpec>();
const entries = new Map<ModelFamily, Entry>();
const scratch = new Map<string, number>();
const listeners = new Set<(snap: ManagerSnapshot) => void>();
const noticeListeners = new Set<(n: BrowserAiNotice) => void>();
const notices: BrowserAiNotice[] = [];
let budget: Budget | null = null;
let probeRef: DeviceProbe | null = null;
let mode: EnforceMode = "observe";
let realmPolicy: "normal" | "light" = "normal";
let configOverrides: Partial<
	Pick<
		BudgetInputs,
		| "ramBudgetOverride"
		| "vramBudgetOverride"
		| "learnedRamBytes"
		| "learnedVramBytes"
		| "policyOverride"
	>
> = {};
let nextLeaseId = 1;
let started = false;
const stopFns: Array<() => void> = [];
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let holdTimer: ReturnType<typeof setInterval> | null = null;
let provenBytes: number | null = null;
/** What the crash guard found on boot; the warmers read it (preload.ts). */
let bootAssessment: CrashAssessment | null = null;
/** One copy of each model per browser (shared-models/). Null when off. */
let sharedHost: SharedModelsHost | null = null;
let sharedStarting: Promise<SharedModelsHost | null> | null = null;
const remoteCalls = new Map<number, RemoteCall>();
let nextRemoteCallId = 1;
/** How often a realm re-reads which realms are alive (their presence locks). */
const LIVENESS_MS = 15_000;

/** Light realms (hidden editor-session iframes) may not load anything larger than this unless for their own session. */
export const LIGHT_REALM_MAX_BYTES = 200 * MB;
const MAX_NOTICES = 20;
const SWEEP_MS = 30_000;
/** Pressure critical frees this share of the budget. */
const CRITICAL_FREE_SHARE = 0.25;
/** How long a yield request waits for idle holders to release. */
const YIELD_WAIT_MS = 30_000;

function killSwitchOn(): boolean {
	return (
		typeof process !== "undefined" &&
		process.env?.PUBLIC_BROWSER_AI_MANAGER === "off"
	);
}

function now(): number {
	return Date.now();
}

function entryFor(family: ModelFamily): Entry {
	let e = entries.get(family);
	if (!e) {
		e = {
			family,
			variant: null,
			state: "unloaded",
			ramBytes: 0,
			vramBytes: 0,
			measured: false,
			lastUsed: 0,
			pinned: false,
			leases: 0,
			priority: "idle",
			error: null,
			loadStartedAt: null,
			loadPromise: null,
			loadVariant: null,
			leaseList: [],
			freeWaiters: [],
			readyAt: null,
			progressListeners: new Set(),
			shared: null,
		};
		const entry = e;
		// Read fresh wherever the entry is judged (isEvictable, the snapshot).
		Object.defineProperty(entry, "sharing", {
			get: () => sharingFor(entry),
			enumerable: true,
			configurable: true,
		});
		entries.set(family, e);
	}
	return e;
}

function publicEntry(e: Entry): LedgerEntry {
	const {
		loadPromise: _lp,
		loadVariant: _lv,
		leaseList: _ll,
		freeWaiters: _fw,
		readyAt: _ra,
		progressListeners: _pl,
		shared,
		...rest
	} = e;
	return { ...rest, remote: shared ? { holder: shared.holder, where: shared.where } : null };
}

function emit(): void {
	emitLocal();
	broadcastRealm();
}

/**
 * Tell this realm's listeners only. Another realm's report lands here: when it
 * also broadcast this realm's figures (which had not changed), every report
 * answered every other, an endless loop between two tabs (about 20,000 reports
 * a second each, growing) and a storm that froze three.
 */
function emitLocal(): void {
	const snap = getSnapshot();
	for (const fn of listeners) {
		try {
			fn(snap);
		} catch {
			/* ignore */
		}
	}
}

function notice(n: Omit<BrowserAiNotice, "at">): void {
	const full: BrowserAiNotice = { ...n, at: now() };
	notices.push(full);
	if (notices.length > MAX_NOTICES)
		notices.splice(0, notices.length - MAX_NOTICES);
	for (const fn of noticeListeners) {
		try {
			fn(full);
		} catch {
			/* ignore */
		}
	}
}

function gpuUsable(): boolean {
	return !!probeRef?.webgpu && !probeRef.webgpu.software;
}

function estimateFor(
	family: ModelFamily,
	variant: string | null,
): FamilyEstimate {
	const spec = specs.get(family);
	if (spec?.estimate) {
		try {
			return spec.estimate(variant, probeRef);
		} catch {
			/* fall back to the table */
		}
	}
	return estimateFamilyBytes(family, variant, { gpu: gpuUsable() });
}

function recomputeBudget(): void {
	if (!probeRef) return;
	budget = deriveBudget({
		ram: probeRef.ramEstimate,
		isMobile: probeRef.isMobile,
		tier: probeRef.tier,
		gpu: probeRef.webgpu
			? {
					class: probeRef.webgpu.gpuClass,
					maxBufferSize: probeRef.webgpu.limits.maxBufferSize,
					knownVramBytes: knownVramBytes(probeRef),
				}
			: null,
		...configOverrides,
	});
	emit();
}

// ─── Public configuration ────────────────────────────────────────────────────

export function registerFamily(spec: FamilySpec): void {
	specs.set(spec.family, spec);
	entryFor(spec.family);
}

export function hasFamily(family: ModelFamily): boolean {
	return specs.has(family);
}

export function setEnforceMode(next: EnforceMode): void {
	mode = next;
	emit();
}

export function getEnforceMode(): EnforceMode {
	return killSwitchOn() ? "observe" : mode;
}

/** Hidden session realms are `light`: see LIGHT_REALM_MAX_BYTES. */
export function setRealmPolicy(policy: "normal" | "light"): void {
	realmPolicy = policy;
}

export function configureBudget(overrides: typeof configOverrides): void {
	configOverrides = { ...configOverrides, ...overrides };
	recomputeBudget();
}

export function getBudget(): Budget | null {
	return budget;
}

/** A notice from a sibling module (the AI window link) that has no ledger entry of its own. */
export function _noticeFromOutside(n: Omit<BrowserAiNotice, "at">): void {
	notice(n);
}

export function getBootAssessment(): CrashAssessment | null {
	return bootAssessment;
}

export function getPolicy(): DevicePolicy {
	return budget?.policy ?? "balanced";
}

/**
 * Boot the manager in this realm: probe, pressure monitor, realm sync, crash
 * assessment, sweeper. Idempotent; returns a stop function.
 */
export function startBrowserAiManager(): () => void {
	if (typeof window === "undefined" || started)
		return () => stopBrowserAiManager();
	started = true;

	const crash = assessCrashOnBoot();
	bootAssessment = crash;
	if (crash.crashed) {
		recordBrowserAiEvent({
			type: "unexpected-reload",
			family: crash.suspect?.family,
			variant: crash.suspect?.variant ?? null,
			bytes: crash.residentBytes,
			detail: { crumbs: crash.crumbs.length },
		});
		if (crash.suspect) {
			blockFamily(crash.suspect.family, crash.suspect.variant);
			notice({
				kind: "crash",
				family: crash.suspect.family,
				variant: crash.suspect.variant,
				message: `Your browser ran out of memory loading ${crash.suspect.family}${crash.suspect.variant ? ` (${crash.suspect.variant})` : ""}. It is paused for a day; a smaller model will be used instead.`,
			});
		}
		if (crash.residentBytes > 0) {
			provenBytes = nextProvenCeiling(provenBytes, {
				kind: "crash",
				residentBytes: crash.residentBytes,
			});
			updateRamSignals({ provenBytes });
		}
	}

	const onPagehide = () => markPagehide();
	window.addEventListener("pagehide", onPagehide);
	stopFns.push(() => window.removeEventListener("pagehide", onPagehide));

	stopFns.push(startPressureMonitor());
	setResidentBytesGetter(() => {
		const t = residentTotals([...entries.values()]);
		return t.ramBytes + t.vramBytes;
	});
	stopFns.push(() => setResidentBytesGetter(null));

	stopFns.push(
		subscribePressure((level) => {
			recordBrowserAiEvent({ type: "pressure", to: level });
			if (level === "critical") onCriticalPressure();
			emit();
		}),
	);

	stopFns.push(
		startRealmSync(() => {
			const t = residentTotals([...entries.values()]);
			return {
				ramBytes: t.ramBytes + scratchTotal(),
				vramBytes: t.vramBytes,
				pressure: getPressure(),
				ready: [...entries.values()]
					.filter((e) => e.state === "ready" && !e.shared)
					.map((e) => `${e.family}:${e.variant ?? ""}`),
				locks: !!sharedHost?.active,
				kind: "tab",
				models: [...entries.values()]
					.filter((e) => !e.shared && (e.state === "ready" || e.state === "loading" || e.state === "evicting"))
					.map((e) => ({
						family: e.family,
						variant: e.variant,
						ramBytes: e.ramBytes,
						vramBytes: e.vramBytes,
						state: e.state,
					})),
			};
		}),
	);
	stopFns.push(subscribeRealms(emitLocal));
	stopFns.push(startSharing());

	stopFns.push(
		subscribeDeviceProbe((p) => {
			probeRef = p;
			recomputeBudget();
		}),
	);
	void getDeviceProbe()
		.then((p) => {
			recordBrowserAiEvent({
				type: "probe",
				detail: {
					ram: p.ramEstimate.bytes,
					ramSource: p.ramEstimate.source,
					deviceMemoryGb: p.deviceMemoryGb,
					heapLimit: p.heap?.limitBytes ?? null,
					cores: p.cores,
					tier: p.tier,
					gpu: p.webgpu
						? {
								class: p.webgpu.gpuClass,
								description: p.webgpu.description,
								maxBufferSize: p.webgpu.limits.maxBufferSize,
								maxStorageBufferBindingSize:
									p.webgpu.limits.maxStorageBufferBindingSize,
								f16: p.webgpu.f16,
								software: p.webgpu.software,
							}
						: null,
					renderer: p.renderer,
					isolated: p.crossOriginIsolated,
					wasm: p.wasm,
					isMobile: p.isMobile,
					budget: budget
						? {
								ram: budget.ramBytes,
								vram: budget.vramBytes,
								policy: budget.policy,
							}
						: null,
				},
			});
		})
		.catch(() => {});

	sweepTimer = setInterval(sweepIdle, SWEEP_MS);
	holdTimer = setInterval(recordHeld, PROVEN_HOLD_MS);
	stopFns.push(() => {
		if (sweepTimer) clearInterval(sweepTimer);
		if (holdTimer) clearInterval(holdTimer);
		sweepTimer = null;
		holdTimer = null;
	});

	return () => stopBrowserAiManager();
}

export function stopBrowserAiManager(): void {
	for (const fn of stopFns.splice(0)) {
		try {
			fn();
		} catch {
			/* ignore */
		}
	}
	started = false;
}

// ─── One copy per browser (shared-models/) ───────────────────────────────────

function sharingSwitchedOff(): boolean {
	return typeof process !== "undefined" && process.env?.PUBLIC_BROWSER_AI_SHARING === "off";
}

/**
 * Take this realm's presence lock and open its inbox, then keep the shared
 * budget honest: every LIVENESS_MS, which realms are alive by their locks.
 * Without Web Locks or BroadcastChannel nothing starts and every realm loads
 * its own models, as before.
 */
function startSharing(): () => void {
	if (sharingSwitchedOff()) return () => {};
	const locks = browserLocks();
	const channels = browserChannels();
	if (!locks || !channels) return () => {};
	const host = new SharedModelsHost({ tabId: realmId, locks, channels });
	host.setHooks(hostHooks());
	let stopped = false;
	let liveTimer: ReturnType<typeof setInterval> | null = null;
	// Chrome froze this page in the background, or woke it (Page Lifecycle events).
	const onFreeze = () => host.setFrozen(true);
	const onResume = () => host.setFrozen(false);
	const doc = typeof document !== "undefined" && typeof document.addEventListener === "function" ? document : null;
	doc?.addEventListener("freeze", onFreeze);
	doc?.addEventListener("resume", onResume);
	const readLiveness = () => {
		if (!sharedHost) return;
		const at = Date.now();
		void sharedHost
			.liveTabs()
			.then((tabs) => setLiveRealms(tabs, at))
			.catch(() => {});
	};
	sharedStarting = host
		.start()
		.then((ok) => {
			if (!ok || stopped) {
				if (ok) host.stop();
				return null;
			}
			sharedHost = host;
			readLiveness();
			liveTimer = setInterval(readLiveness, LIVENESS_MS);
			// Report at once that this realm's figures go by its lock.
			emit();
			return host;
		})
		.catch(() => null);
	return () => {
		stopped = true;
		doc?.removeEventListener("freeze", onFreeze);
		doc?.removeEventListener("resume", onResume);
		if (liveTimer) clearInterval(liveTimer);
		liveTimer = null;
		if (sharedHost === host) {
			for (const e of entries.values()) if (e.shared) detachRemote(e);
			sharedHost = null;
			setLiveRealms(null);
		}
		host.stop();
		sharedStarting = null;
	};
}

/** What the host borrows from the manager: leases for other tabs, and news about holders. */
function hostHooks(): HostHooks {
	return {
		// A lease this realm holds on its own copy for another tab: a queued task, or that tab's open lease.
		leaseForRemote: async (asked, askedVariant, o) => {
			// Families that share one build share this copy: the lease is on the
			// one resident here, and the task switches tracks itself, so the one it switches to is
			// counted only once the one going out is gone (not both at once).
			const { family, variant } = (o.key && !residentHere(asked) && residentOn(o.key)) || { family: asked, variant: askedVariant };
			const lease = await acquire(family, {
				variant,
				reason: o.reason,
				priority: o.priority,
				signal: o.signal,
				onProgress: o.onProgress,
				onYield: o.onYield,
				sharedLocalOnly: true,
			});
			const e = entries.get(family);
			return {
				release: () => lease.release(),
				bytes: e ? { ramBytes: e.ramBytes, vramBytes: e.vramBytes } : undefined,
			};
		},
		holderGone: (holder) => onHolderGone(holder),
		yieldRequested: (holder, leaseId) => onYieldRequested(holder, leaseId),
		describe: (family, variant) => labelFor(family, variant),
		changed: () => emit(),
	};
}

async function sharedReady(): Promise<SharedModelsHost | null> {
	if (sharedHost) return sharedHost;
	if (!sharedStarting) return null;
	return sharedStarting;
}

/** The shared-models host of this realm, when sharing is on. */
export function getSharedHost(): SharedModelsHost | null {
	return sharedHost;
}

/** Resolves to the host once sharing has started here (null when it is off). */
export function sharedHostReady(): Promise<SharedModelsHost | null> {
	return sharedReady();
}

/** The lock key of a family's build, or null when the family is not shared. */
export function sharedKeyFor(family: ModelFamily, variant: string | null): string | null {
	const spec = specs.get(family);
	if (!spec?.share) return null;
	if (spec.share.enabled && !spec.share.enabled(variant)) return null;
	const build = spec.share.build?.(variant) ?? { family, variant };
	return modelKey(build);
}

function whereOf(holder: string): "tab" | "worker" {
	return otherRealmReports().some((r) => r.realmId === holder && r.kind === "worker") ? "worker" : "tab";
}

function whereName(where: "tab" | "worker"): string {
	return where === "worker" ? SHARED_WORKER_NAME : OTHER_TAB;
}

function sharingFor(e: Entry): LedgerEntry["sharing"] {
	const host = sharedHost;
	if (!host || e.shared || !specs.get(e.family)?.share) return null;
	// Families that share one build share its lock: the one resident here is the copy other tabs use.
	if (e.state !== "ready" && e.state !== "loading" && e.state !== "evicting") return null;
	const key = sharedKeyFor(e.family, e.variant);
	if (!key || !host.holds(key)) return null;
	const info = host.heldModels().find((m) => m.key === key);
	if (!info) return null;
	return {
		tabs: info.tabs,
		queued: info.queued,
		running: info.running,
		leases: info.proxyLeases,
		keptForOthers: host.busyForOthers(key),
	};
}

/**
 * Decide where a shared family's request runs, before the local acquire:
 * here (this realm holds the build, or claims it now because nobody does) or
 * on the realm that holds it (attach, returning a lease on that copy).
 * `claimed` is a lock this call took, which goes back if the load here does
 * not happen.
 */
async function routeShared(
	family: ModelFamily,
	opts: AcquireOptions,
): Promise<{ lease: Lease | null; claimed: string | null }> {
	const spec = specs.get(family);
	const variant = opts.variant ?? null;
	const key = spec?.share ? sharedKeyFor(family, variant) : null;
	// Not shared, or this variant holds nothing in the browser (a server model).
	// An attached copy of another variant gives way through the local switch.
	if (!spec || !key) return { lease: null, claimed: null };
	const host = await sharedReady();
	if (!host) return { lease: null, claimed: null };
	const e = entryFor(family);
	// A route to this build that is no longer true (its holder went): forget it before loading here.
	const dropStale = () => {
		if (e.shared?.key === key) detachRemote(e);
	};
	for (let attempt = 0; attempt < 6; attempt++) {
		if (opts.signal?.aborted) throw new Error("Stopped");
		if (host.holds(key)) {
			dropStale();
			return { lease: null, claimed: null };
		}
		const { held, holder } = await host.whoHolds(key);
		// A holder this realm stopped trusting (the shared AI worker went silent): load here, as before sharing.
		if (held && isIgnoredHolder(holder)) return { lease: null, claimed: null };
		if (held && holder && opts.sharedLocalOnly) {
			throw new SharedModelError("not-holder", `${labelFor(family, variant)} is loaded in ${whereName(whereOf(holder))}.`);
		}
		if (held && holder) {
			try {
				return { lease: await attachRemote(e, spec, variant, key, holder, opts), claimed: null };
			} catch (err) {
				if (isRetryableSharedError(err)) continue;
				throw err;
			}
		}
		if (held) {
			// Held by a realm whose presence this query did not show yet.
			await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
			continue;
		}
		// Nobody holds it: claim before loading, so no other tab starts the same load.
		const lock = await host.claim(key, family, variant);
		if (lock) {
			dropStale();
			return { lease: null, claimed: key };
		}
	}
	// No settled holder after several tries: load here, as before sharing.
	console.warn(`[browser-ai] could not find the tab holding ${key}; loading it here`);
	return { lease: null, claimed: null };
}

/** Use the copy `holder` has: drop what this realm has resident for the family, lease it there, point the client at it. */
async function attachRemote(
	e: Entry,
	spec: FamilySpec,
	variant: string | null,
	key: string,
	holder: string,
	opts: AcquireOptions,
): Promise<Lease> {
	const priority = opts.priority ?? "interactive";
	const s0 = e.shared;
	if (s0 && s0.key === key && s0.holder === holder) {
		if (s0.attaching) await s0.attaching;
		if (e.shared !== s0) throw new SharedModelError("not-holder", "The other tab let the model go.");
		if (!s0.leaseId) {
			try {
				await openRemoteLease(e, s0, priority, opts);
			} catch (err) {
				if (e.shared === s0 && isRetryableSharedError(err)) detachRemote(e);
				throw err;
			}
		}
		return grantLease(e, variant, priority, opts);
	}
	// The same build at a holder that went: re-point, the leases stay.
	if (e.shared?.key === key) detachRemote(e);
	// What this realm has resident for the family goes first, as for a variant switch.
	if (e.state === "ready" || e.state === "loading" || e.shared) {
		if (e.leases > 0) {
			const holderPriority = highestPriority(e.leaseList, "idle");
			if (PRIORITY_RANK[priority] <= PRIORITY_RANK[holderPriority]) {
				throw new FamilyBusyError(
					e.family,
					`${e.family} is busy with ${e.variant ?? "another model"} (${e.leases} active). Wait for it to finish.`,
				);
			}
			const freed = await waitForFree(e, YIELD_WAIT_MS);
			if (!freed) throw new FamilyBusyError(e.family, `${e.family} is still busy with ${e.variant ?? "another model"}.`);
		}
		if (e.loadPromise) await e.loadPromise.catch(() => {});
		await unloadEntry(e, `use the copy in ${whereName(whereOf(holder))}`);
	}
	const s: RemoteRoute = { key, holder, where: whereOf(holder), leaseId: null, opening: null, attaching: null };
	e.shared = s;
	e.state = "loading";
	e.variant = variant;
	e.ramBytes = 0;
	e.vramBytes = 0;
	e.measured = true;
	e.error = null;
	e.loadStartedAt = now();
	e.priority = priority;
	emit();
	s.attaching = (async () => {
		await openRemoteLease(e, s, priority, opts);
		if (e.shared !== s) throw new SharedModelError("not-holder", "The other tab let the model go.");
		await spec.share?.attachRemote?.(variant, remoteModelFor(e.family));
	})();
	try {
		await s.attaching;
	} catch (err) {
		if (e.shared === s) detachRemote(e);
		throw err;
	} finally {
		s.attaching = null;
	}
	e.state = "ready";
	e.readyAt = now();
	sharedHost?.watch(holder);
	recordBrowserAiEvent({
		type: "load",
		family: e.family,
		variant,
		bytes: 0,
		durationMs: e.loadStartedAt ? now() - e.loadStartedAt : undefined,
		detail: { shared: s.where, priority, reason: opts.reason },
	});
	emit();
	return grantLease(e, variant, priority, opts);
}

/** Ask the holder to keep a lease for this realm (loading it there, with progress, if it is still loading). */
async function openRemoteLease(e: Entry, s: RemoteRoute, priority: LeasePriority, opts: AcquireOptions): Promise<void> {
	if (s.leaseId) return;
	if (s.opening) return s.opening;
	const host = sharedHost;
	if (!host) throw new SharedModelError("not-holder", "Sharing stopped in this tab.");
	s.opening = (async () => {
		const res = (await host.call(
			s.holder,
			{
				key: s.key,
				family: e.family,
				variant: e.variant,
				task: "@lease.open",
				payload: { key: s.key, family: e.family, variant: e.variant, priority, reason: opts.reason },
				priority,
				reason: opts.reason,
			},
			{
				signal: opts.signal,
				onProgress: (p) => {
					const prog = p as LoadProgress;
					opts.onProgress?.(prog);
					for (const fn of e.progressListeners) fn(prog);
				},
			},
		)) as { leaseId?: string } | null;
		const leaseId = res?.leaseId ?? null;
		if (e.shared !== s) {
			if (leaseId) closeRemoteLease(s.holder, s.key, leaseId);
			throw new SharedModelError("not-holder", "The other tab let the model go.");
		}
		s.leaseId = leaseId;
	})();
	try {
		await s.opening;
	} finally {
		s.opening = null;
	}
}

function closeRemoteLease(holder: string, key: string, leaseId: string): void {
	const host = sharedHost;
	if (!host) return;
	const parsed = key.split("|")[0] as ModelFamily;
	void host
		.call(
			holder,
			{
				key,
				family: parsed,
				variant: null,
				task: "@lease.close",
				payload: { leaseId },
				priority: "background",
			},
			{ timeoutMs: 30_000 },
		)
		.catch(() => {});
}

/** Stop using the holder's copy. Synchronous so a re-route that follows sees an unloaded entry. */
function detachRemote(e: Entry): void {
	const s = e.shared;
	if (!s) return;
	e.shared = null;
	if (s.leaseId) closeRemoteLease(s.holder, s.key, s.leaseId);
	try {
		specs.get(e.family)?.share?.detachRemote?.();
	} catch (err) {
		console.warn(`[browser-ai] detach ${e.family} failed:`, err);
	}
	e.state = "unloaded";
	e.variant = null;
	e.ramBytes = 0;
	e.vramBytes = 0;
	e.measured = false;
	e.readyAt = null;
	e.error = null;
	if (![...entries.values()].some((x) => x.shared?.holder === s.holder)) sharedHost?.unwatch(s.holder);
	emit();
}

function onHolderGone(holder: string): void {
	forgetRealm(holder);
	for (const e of entries.values()) {
		if (e.shared?.holder === holder) detachRemote(e);
	}
}

function onYieldRequested(holder: string, leaseId: string): void {
	for (const e of entries.values()) {
		if (e.shared?.holder !== holder || e.shared.leaseId !== leaseId) continue;
		for (const l of [...e.leaseList]) {
			try {
				l.onYield?.();
			} catch {
				/* ignore */
			}
		}
	}
}

/** The handle a family's proxy uses to reach the copy this realm is attached to. */
function remoteModelFor(family: ModelFamily): RemoteModel {
	// The variant this proxy serves. The holder's lock going free detaches the
	// entry (and clears its variant) before a failed call asks to re-route, so
	// the re-route cannot read it from the entry.
	let servedVariant: string | null = entries.get(family)?.variant ?? null;
	return {
		get where() {
			const s = entries.get(family)?.shared;
			return whereName(s?.where ?? "tab");
		},
		call: (task, payload, h = {}) => {
			const e = entries.get(family);
			const s = e?.shared;
			if (!e || !s) {
				return Promise.reject(new SharedModelError("not-holder", "This tab no longer uses another tab's copy."));
			}
			servedVariant = e.variant ?? servedVariant;
			return callTracked(
				s.holder,
				{
					key: s.key,
					family,
					variant: e.variant,
					task,
					payload,
					priority: h.priority ?? e.priority,
					reason: h.reason,
				},
				h,
			);
		},
		reroute: async () => {
			const e = entries.get(family);
			const variant = e?.variant ?? servedVariant;
			if (e?.shared) detachRemote(e);
			const lease = await acquire(family, {
				variant,
				reason: "the tab holding the model closed",
				priority: "interactive",
			});
			lease.release();
		},
	};
}

/**
 * A call to another realm's copy, listed for the status surfaces while it
 * waits or runs. A silent holder is said in a notice too, so the person sees
 * which tab to wake.
 */
export async function callTracked(
	holder: string,
	req: {
		key: string;
		family: ModelFamily;
		variant: string | null;
		task: string;
		payload: unknown;
		priority: LeasePriority;
		reason?: string;
	},
	h: CallHandlers = {},
): Promise<unknown> {
	const host = sharedHost;
	if (!host) throw new SharedModelError("not-holder", "Sharing stopped in this tab.");
	const id = nextRemoteCallId++;
	const call: RemoteCall = {
		id,
		family: req.family,
		variant: req.variant,
		task: req.task,
		where: whereOf(holder),
		queue: null,
		since: now(),
	};
	remoteCalls.set(id, call);
	emit();
	try {
		return await host.call(holder, req, {
			...h,
			onQueue: (q) => {
				call.queue = q;
				emit();
				h.onQueue?.(q);
			},
		});
	} catch (err) {
		if (err instanceof SharedModelError && err.code === "holder-silent") {
			notice({ kind: "shared", family: req.family, variant: req.variant, message: err.message });
		}
		throw err;
	} finally {
		remoteCalls.delete(id);
		emit();
	}
}

// The shared runner (shared-models/run.ts) reaches the manager through this,
// so clients bundled without the manager stay free of its imports.
setSharedBridge({ sharedKeyFor, sharedHostReady, callTracked, acquire });

/** This realm's own copy of `family` is resident or loading (not another tab's copy). */
function residentHere(family: ModelFamily): boolean {
	const e = entries.get(family);
	return !!e && !e.shared && (e.state === "ready" || e.state === "loading");
}

/** The family resident (or loading) here on the build `key` names, if any. */
function residentOn(key: string): { family: ModelFamily; variant: string | null } | null {
	for (const e of entries.values()) {
		if (residentHere(e.family) && sharedKeyFor(e.family, e.variant) === key) return { family: e.family, variant: e.variant };
	}
	return null;
}

/** Build keys whose lock stays here through a handover between the families that share it, by count. */
const claimHolds = new Map<string, number>();

/**
 * Whether this realm still uses the build `key` names, so its lock stays:
 * another family resident, loading or unloading on it (families that share
 * one build share its lock), or a handover between them
 * under way (holdSharedClaim). `except` is the family letting go.
 */
function keyUsedHere(key: string, except: ModelFamily | null): boolean {
	if ((claimHolds.get(key) ?? 0) > 0) return true;
	for (const e of entries.values()) {
		if (e.family === except || e.shared) continue;
		if (e.state !== "ready" && e.state !== "loading" && e.state !== "evicting") continue;
		if (sharedKeyFor(e.family, e.variant) === key) return true;
	}
	return false;
}

/**
 * Keep this realm's lock on `family`'s build through a handover between the
 * families that share it. Between the one going out
 * unloading and the one coming in being counted nothing here is resident on
 * it; the lock going then would let another tab load a second copy in the
 * gap. Returns the end of the hold, after which the lock goes if nothing here
 * uses the build. A no-op where this realm does not hold it.
 */
export function holdSharedClaim(family: ModelFamily, variant: string | null = null): () => void {
	const key = sharedKeyFor(family, variant);
	if (!key || !sharedHost?.holds(key)) return () => {};
	claimHolds.set(key, (claimHolds.get(key) ?? 0) + 1);
	let ended = false;
	return () => {
		if (ended) return;
		ended = true;
		const n = (claimHolds.get(key) ?? 1) - 1;
		if (n > 0) claimHolds.set(key, n);
		else claimHolds.delete(key);
		releaseClaimIfIdle(key);
	};
}

/** Let go of a lock this realm took for a load that did not happen (or held through a handover that loaded nothing). */
function releaseClaimIfIdle(key: string): void {
	const host = sharedHost;
	if (!host?.holds(key) || keyUsedHere(key, null)) return;
	host.release(key);
}

/** This realm let a model go: so does its lock (with the last family here on its build), and the next tab to ask loads it. */
function releaseHeld(family: ModelFamily, variant: string | null): void {
	const host = sharedHost;
	const key = sharedKeyFor(family, variant);
	if (host && key && host.holds(key) && !keyUsedHere(key, family)) host.release(key);
}

// ─── Acquire / release ───────────────────────────────────────────────────────

function scratchTotal(): number {
	let n = 0;
	for (const b of scratch.values()) n += b;
	return n;
}

function highestPriority(
	list: InternalLease[],
	fallback: LeasePriority,
): LeasePriority {
	let best: LeasePriority = fallback;
	let bestRank = -1;
	for (const l of list) {
		if (PRIORITY_RANK[l.priority] > bestRank) {
			bestRank = PRIORITY_RANK[l.priority];
			best = l.priority;
		}
	}
	return list.length === 0 ? fallback : best;
}

async function unloadEntry(
	e: Entry,
	reason: string,
	by?: { family: ModelFamily; reason: string },
): Promise<void> {
	if (e.shared) {
		// Another realm's copy: let go of it there; nothing is resident here.
		detachRemote(e);
		return;
	}
	if (e.state === "unloaded") return;
	const spec = specs.get(e.family);
	const bytes = e.ramBytes + e.vramBytes;
	const variant = e.variant;
	e.state = "evicting";
	emit();
	try {
		await Promise.resolve(spec?.unload?.());
	} catch (err) {
		console.warn(`[browser-ai] unload ${e.family} failed:`, err);
	}
	e.state = "unloaded";
	e.ramBytes = 0;
	e.vramBytes = 0;
	e.measured = false;
	e.variant = null;
	e.readyAt = null;
	e.error = null;
	markUnloaded(e.family, variant);
	releaseHeld(e.family, variant);
	recordBrowserAiEvent({
		type: by ? "evict" : "unload",
		family: e.family,
		variant,
		bytes,
		by,
		detail: { reason },
	});
	emit();
}

async function waitForFree(e: Entry, ms: number): Promise<boolean> {
	if (e.leases === 0) return true;
	return new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => {
			e.freeWaiters = e.freeWaiters.filter((w) => w !== done);
			resolve(false);
		}, ms);
		const done = () => {
			clearTimeout(timer);
			resolve(true);
		};
		// Registered before the holders are asked, because a holder that releases
		// synchronously inside onYield would otherwise fire the waiters before this
		// one existed.
		e.freeWaiters.push(done);
		for (const l of [...e.leaseList]) {
			try {
				l.onYield?.();
			} catch {
				/* ignore */
			}
		}
		if (e.leases === 0) done();
	});
}

/**
 * Make a family resident and hold it. The returned lease must be released in
 * a `finally`; the family stays loaded afterwards until the budget or the
 * idle sweeper needs the space.
 *
 * A shared family (`FamilySpec.share`) is loaded once per browser: when
 * another tab holds the build, the lease is on that copy and nothing loads
 * here (see routeShared).
 */
export async function acquire(
	family: ModelFamily,
	opts: AcquireOptions,
): Promise<Lease> {
	const routed = await routeShared(family, opts);
	if (routed.lease) return routed.lease;
	try {
		return await acquireLocal(family, opts);
	} catch (err) {
		// The lock taken for a load that did not happen goes back, so another tab may load it.
		if (routed.claimed) releaseClaimIfIdle(routed.claimed);
		throw err;
	}
}

async function acquireLocal(
	family: ModelFamily,
	opts: AcquireOptions,
): Promise<Lease> {
	const priority = opts.priority ?? "interactive";
	const variant = opts.variant ?? null;
	const spec = specs.get(family);
	const e = entryFor(family);
	const effectiveMode = getEnforceMode();
	if (opts.signal?.aborted) throw new Error("Stopped");

	// A variant that crashed this browser recently is not loaded again without a
	// deliberate click.
	const blockedTill = opts.force ? null : blockedUntil(family, variant);
	if (blockedTill !== null && !(e.state === "ready" && e.variant === variant)) {
		notice({
			kind: "blocked",
			family,
			variant,
			message: new FamilyBlockedError(family, variant, blockedTill).message,
		});
		throw new FamilyBlockedError(family, variant, blockedTill);
	}

	const sameVariant = (v: string | null) =>
		v === variant || (!spec?.singleVariant && v !== null && variant === null);

	// A load is coming: ask first when it is a download. The answer can take a
	// while, so it comes before anything resident is asked to make way.
	if (
		opts.beforeLoad &&
		!(e.state === "ready" && sameVariant(e.variant)) &&
		!(e.state === "loading" && sameVariant(e.loadVariant))
	) {
		await opts.beforeLoad();
		if (opts.signal?.aborted) throw new Error("Stopped");
	}

	// Fast path: already resident with these weights.
	if (e.state === "ready" && sameVariant(e.variant)) {
		return grantLease(e, variant, priority, opts);
	}
	// Join a load already in flight for these weights.
	if (e.state === "loading" && e.loadPromise && sameVariant(e.loadVariant)) {
		const onJoinProgress = opts.onProgress;
		if (onJoinProgress) e.progressListeners.add(onJoinProgress);
		try {
			await e.loadPromise;
		} finally {
			if (onJoinProgress) e.progressListeners.delete(onJoinProgress);
		}
		// The await moved the state on; TypeScript still sees the "loading" narrowing.
		const settled = e.state as EntryState;
		if (settled !== "ready") throw new Error(e.error ?? `${family} failed to load`);
		return grantLease(e, variant, priority, opts);
	}

	// A different variant is resident. Ask its holders to yield and wait; a
	// holder that will not let go wins, because it is running right now.
	if ((e.state === "ready" || e.state === "loading") && spec?.singleVariant) {
		if (e.leases > 0) {
			const holderPriority = highestPriority(e.leaseList, "idle");
			if (PRIORITY_RANK[priority] <= PRIORITY_RANK[holderPriority]) {
				throw new FamilyBusyError(
					family,
					`${family} is busy with ${e.variant ?? "another model"} (${e.leases} active). Wait for it to finish.`,
				);
			}
			const freed = await waitForFree(e, YIELD_WAIT_MS);
			if (!freed) {
				throw new FamilyBusyError(
					family,
					`${family} is still busy with ${e.variant ?? "another model"}.`,
				);
			}
		}
		if (e.loadPromise) await e.loadPromise.catch(() => {});
		await unloadEntry(e, `switch to ${variant ?? "default"}`);
	}

	// Budget.
	const est = estimateFor(family, variant);
	if (
		realmPolicy === "light" &&
		!opts.sessionJob &&
		est.ramBytes + est.vramBytes > LIGHT_REALM_MAX_BYTES
	) {
		throw new BudgetExceededError(
			family,
			est.ramBytes + est.vramBytes,
			[],
			`${family} is too large for a background editor tab; it runs in the main tab instead.`,
		);
	}
	if (budget) {
		const others = otherRealms();
		const plan = planEviction({
			entries: [...entries.values()].map(publicEntry),
			family,
			variant,
			needRamBytes: Math.max(est.ramBytes, est.peakRamBytes ?? 0),
			needVramBytes: est.vramBytes,
			priority,
			budget,
			otherRealmsRamBytes: others.ramBytes + scratchTotal(),
			otherRealmsVramBytes: others.vramBytes,
			pressure: getPressure(),
		});
		if (plan.evict.length > 0 || !plan.ok || plan.overBudget) {
			recordBrowserAiEvent({
				type: "decision",
				family,
				variant,
				bytes: est.ramBytes + est.vramBytes,
				detail: {
					mode: effectiveMode,
					ok: plan.ok,
					overBudget: plan.overBudget,
					evict: plan.evict.map((x) => `${x.family}:${x.variant ?? ""}`),
					blockedBy: plan.blockedBy.map(
						(x) => `${x.family}:${x.variant ?? ""}`,
					),
					shortRam: plan.shortRamBytes,
					shortVram: plan.shortVramBytes,
					priority,
					reason: opts.reason,
				},
			});
		}
		if (effectiveMode !== "observe") {
			const toEvict =
				effectiveMode === "soft"
					? plan.evict.filter((x) => x.priority === "idle")
					: plan.evict;
			for (const victim of toEvict) {
				const ve = entries.get(victim.family);
				if (!ve || !isEvictable(ve)) continue;
				await unloadEntry(ve, "make room", { family, reason: opts.reason });
				notice({
					kind: "evicted",
					family: victim.family,
					variant: victim.variant,
					by: { family, reason: opts.reason },
					message: `Unloaded ${labelFor(victim.family, victim.variant)} (${formatBytes(victim.ramBytes + victim.vramBytes)}) to make room for ${labelFor(family, variant)}.`,
				});
			}
			if (effectiveMode === "enforce" && !plan.ok) {
				throw new BudgetExceededError(
					family,
					est.ramBytes + est.vramBytes,
					plan.blockedBy.map((b) => ({
						family: b.family,
						variant: b.variant,
						bytes: b.ramBytes + b.vramBytes,
					})),
				);
			}
			if (plan.overBudget) {
				notice({
					kind: "over-budget",
					family,
					variant,
					message: `${labelFor(family, variant)} is loading beyond this device's memory budget (${formatBytes(budget.ramBytes)}). Close other AI work if the tab slows down.`,
				});
			}
		}
	}

	// Load.
	e.state = "loading";
	e.variant = variant;
	e.loadVariant = variant;
	e.ramBytes = est.ramBytes;
	e.vramBytes = est.vramBytes;
	e.measured = false;
	e.error = null;
	e.loadStartedAt = now();
	e.priority = priority;
	markLoadStart(family, variant, est.ramBytes + est.vramBytes);
	emit();

	const onProgress = (p: LoadProgress) => {
		if (
			typeof p.total === "number" &&
			p.total > 0 &&
			p.total !== e.ramBytes + e.vramBytes
		) {
			// Downloads report weight bytes; resident memory is at least that. Keep the
			// larger of the table figure and the measured download so the ledger never
			// understates a model because its runtime overhead is not in the file.
			const measured = Math.max(p.total, est.ramBytes + est.vramBytes);
			if (gpuUsable() && est.vramBytes > 0) {
				e.vramBytes = measured - est.ramBytes;
			} else {
				e.ramBytes = measured - est.vramBytes;
			}
			e.measured = true;
		}
		opts.onProgress?.(p);
		// Realm calls and other tabs that joined this load see it too.
		for (const fn of e.progressListeners) {
			try {
				fn(p);
			} catch {
				/* a listener's problem */
			}
		}
	};

	const run = async () => {
		if (spec?.load) {
			await spec.load(variant, { onProgress, signal: opts.signal });
		}
		// Tracking-mode families settle through noteLoaded(); a spec without load
		// is "ready" as far as the ledger is concerned once acquire returns.
	};
	e.loadPromise = run();
	try {
		await e.loadPromise;
		e.state = "ready";
		e.readyAt = now();
		e.error = null;
		markLoadReady(family, variant, e.ramBytes + e.vramBytes);
		recordBrowserAiEvent({
			type: "load",
			family,
			variant,
			bytes: e.ramBytes + e.vramBytes,
			durationMs: e.loadStartedAt ? now() - e.loadStartedAt : undefined,
			detail: { measured: e.measured, priority, reason: opts.reason },
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		// A load the person stopped did not fail: nothing to show as an error, nothing to report.
		const stopped = opts.signal?.aborted === true;
		e.state = stopped ? "unloaded" : "error";
		e.error = stopped ? null : message;
		e.ramBytes = 0;
		e.vramBytes = 0;
		markUnloaded(family, variant);
		releaseHeld(family, variant);
		if (stopped) {
			e.variant = null;
			e.measured = false;
			emit();
			throw err;
		}
		const gpu = reportGpuError(family, err);
		recordBrowserAiEvent({
			type: gpu ? "gpu-oom" : "load-failed",
			family,
			variant,
			bytes: est.ramBytes + est.vramBytes,
			durationMs: e.loadStartedAt ? now() - e.loadStartedAt : undefined,
			detail: { message: message.slice(0, 300) },
		});
		if (gpu) {
			notice({
				kind: "gpu-oom",
				family,
				variant,
				message: `The GPU ran out of memory loading ${labelFor(family, variant)}.`,
			});
			const t = residentTotals([...entries.values()]);
			provenBytes = nextProvenCeiling(provenBytes, {
				kind: "oom",
				residentBytes: t.ramBytes + t.vramBytes + est.ramBytes + est.vramBytes,
			});
			updateRamSignals({ provenBytes });
		}
		emit();
		throw err;
	} finally {
		e.loadPromise = null;
		e.loadVariant = null;
	}
	emit();
	return grantLease(e, variant, priority, opts);
}

function grantLease(
	e: Entry,
	variant: string | null,
	priority: LeasePriority,
	opts: AcquireOptions,
): Lease {
	const internal: InternalLease = {
		id: nextLeaseId++,
		family: e.family,
		variant,
		priority,
		onYield: opts.onYield,
		released: false,
	};
	e.leaseList.push(internal);
	e.leases = e.leaseList.length;
	e.priority = highestPriority(e.leaseList, priority);
	e.lastUsed = now();
	if (opts.pin) e.pinned = true;
	emit();
	const lease: Lease = {
		id: internal.id,
		family: e.family,
		variant,
		priority,
		get released() {
			return internal.released;
		},
		release: () => releaseInternal(e, internal),
	};
	return lease;
}

function releaseInternal(e: Entry, lease: InternalLease): void {
	if (lease.released) return;
	lease.released = true;
	e.leaseList = e.leaseList.filter((l) => l.id !== lease.id);
	e.leases = e.leaseList.length;
	e.lastUsed = now();
	if (e.leases === 0) {
		e.priority = lease.priority;
		for (const w of e.freeWaiters.splice(0)) w();
		// The holder keeps a lease for this realm only while this realm has one open.
		const s = e.shared;
		if (s?.leaseId) {
			closeRemoteLease(s.holder, s.key, s.leaseId);
			s.leaseId = null;
		}
	} else {
		e.priority = highestPriority(e.leaseList, lease.priority);
	}
	emit();
}

/** Tracking-mode families report that their own loader finished. */
export function noteLoaded(
	family: ModelFamily,
	variant: string | null,
	bytes?: Partial<FamilyEstimate>,
): void {
	const e = entryFor(family);
	const est = estimateFor(family, variant);
	e.state = "ready";
	e.variant = variant;
	e.ramBytes = bytes?.ramBytes ?? est.ramBytes;
	e.vramBytes = bytes?.vramBytes ?? est.vramBytes;
	e.measured = !!bytes;
	e.readyAt = now();
	e.lastUsed = now();
	e.error = null;
	markLoadReady(family, variant, e.ramBytes + e.vramBytes);
	emit();
}

/**
 * A client reports that its model is gone: it unloaded itself, its worker
 * crashed, or its load failed. The ledger stops counting it and the model
 * lock goes, so the next tab to ask loads it. A no-op while the manager is
 * itself loading the family (the load's own outcome settles the ledger and
 * the lock) or unloading it (its unload calls the client, which reports
 * back), and for an entry attached to another tab's copy (nothing here went).
 */
export function noteUnloaded(family: ModelFamily): void {
	const e = entries.get(family);
	if (!e || e.state === "unloaded" || e.state === "loading" || e.state === "evicting" || e.shared) return;
	const variant = e.variant;
	const bytes = e.ramBytes + e.vramBytes;
	e.state = "unloaded";
	e.variant = null;
	e.ramBytes = 0;
	e.vramBytes = 0;
	e.measured = false;
	e.readyAt = null;
	markUnloaded(family, variant);
	releaseHeld(family, variant);
	recordBrowserAiEvent({
		type: "unload",
		family,
		variant,
		bytes,
		detail: { reason: "self" },
	});
	emit();
}

/** Replace the table figure with a measurement. */
export function noteMeasured(
	family: ModelFamily,
	bytes: Partial<FamilyEstimate>,
): void {
	const e = entries.get(family);
	if (!e) return;
	if (typeof bytes.ramBytes === "number") e.ramBytes = bytes.ramBytes;
	if (typeof bytes.vramBytes === "number") e.vramBytes = bytes.vramBytes;
	e.measured = true;
	emit();
}

export function pin(family: ModelFamily, pinned = true): void {
	const e = entryFor(family);
	e.pinned = pinned;
	emit();
}

/** Unload a family now. Refuses while leases are open unless `force`. */
export async function unload(
	family: ModelFamily,
	opts: { force?: boolean; reason?: string } = {},
): Promise<void> {
	const e = entries.get(family);
	if (!e || e.state === "unloaded") return;
	if (e.leases > 0 && !opts.force) {
		throw new FamilyBusyError(
			family,
			`${family} is in use (${e.leases} active).`,
		);
	}
	if (e.loadPromise) await e.loadPromise.catch(() => {});
	e.pinned = false;
	await unloadEntry(e, opts.reason ?? "user");
}

/**
 * Let a family go now if nothing uses it: no lease here and no other tab's
 * recent work on this realm's copy (that copy stays for them; the idle
 * sweeper frees it later). For a model a job opens and was used to close
 * when the job ended. True when it unloaded.
 */
export async function unloadIfIdle(family: ModelFamily, reason = "job done"): Promise<boolean> {
	const e = entries.get(family);
	if (!e || e.state !== "ready" || e.shared || !isEvictable(e)) return false;
	await unloadEntry(e, reason);
	return true;
}

/** Free idle, unpinned families until `untilFreeBytes` is released (or all are gone). */
export async function evictIdle(
	opts: { untilFreeBytes?: number; reason?: string } = {},
): Promise<number> {
	const victims = planPressureEviction(
		[...entries.values()].map(publicEntry),
		opts.untilFreeBytes ?? Number.POSITIVE_INFINITY,
	);
	let freed = 0;
	for (const v of victims) {
		const e = entries.get(v.family);
		if (!e || !isEvictable(e)) continue;
		freed += e.ramBytes + e.vramBytes;
		await unloadEntry(e, opts.reason ?? "evict idle");
	}
	return freed;
}

/** Would this load fit, and what would have to go? Never loads anything. */
export function canAfford(
	family: ModelFamily,
	variant: string | null = null,
	priority: LeasePriority = "interactive",
): {
	ok: boolean;
	wouldEvict: LedgerEntry[];
	blockedBy: LedgerEntry[];
	overBudget: boolean;
	estimate: FamilyEstimate;
} {
	const est = estimateFor(family, variant);
	const e = entries.get(family);
	if (e && e.state === "ready" && e.variant === variant) {
		return {
			ok: true,
			wouldEvict: [],
			blockedBy: [],
			overBudget: false,
			estimate: est,
		};
	}
	if (!budget)
		return {
			ok: true,
			wouldEvict: [],
			blockedBy: [],
			overBudget: false,
			estimate: est,
		};
	if (getEnforceMode() === "observe") {
		return {
			ok: true,
			wouldEvict: [],
			blockedBy: [],
			overBudget: false,
			estimate: est,
		};
	}
	const others = otherRealms();
	const plan = planEviction({
		entries: [...entries.values()].map(publicEntry),
		family,
		variant,
		needRamBytes: Math.max(est.ramBytes, est.peakRamBytes ?? 0),
		needVramBytes: est.vramBytes,
		priority,
		budget,
		otherRealmsRamBytes: others.ramBytes + scratchTotal(),
		otherRealmsVramBytes: others.vramBytes,
		pressure: getPressure(),
	});
	return {
		ok: plan.ok,
		wouldEvict: plan.evict,
		blockedBy: plan.blockedBy,
		overBudget: plan.overBudget,
		estimate: est,
	};
}

/** Count a transient buffer (decoded audio, a frame pool) against the budget while it lives. */
export function scratchBytes(label: string, bytes: number): () => void {
	scratch.set(label, (scratch.get(label) ?? 0) + Math.max(0, bytes));
	emit();
	let done = false;
	return () => {
		if (done) return;
		done = true;
		const cur = scratch.get(label) ?? 0;
		const next = cur - Math.max(0, bytes);
		if (next <= 0) scratch.delete(label);
		else scratch.set(label, next);
		emit();
	};
}

// ─── Sweeps ──────────────────────────────────────────────────────────────────

function sweepIdle(): void {
	const policy = getPolicy();
	const effectiveMode = getEnforceMode();
	const t = now();
	for (const e of entries.values()) {
		if (!isEvictable(e) || e.state !== "ready") continue;
		const ttl = idleTtlMs(policy, e.ramBytes + e.vramBytes);
		if (ttl === null || t - e.lastUsed < ttl) continue;
		recordBrowserAiEvent({
			type: "decision",
			family: e.family,
			variant: e.variant,
			bytes: e.ramBytes + e.vramBytes,
			detail: {
				mode: effectiveMode,
				idleTtl: ttl,
				idleMs: t - e.lastUsed,
				policy,
			},
		});
		if (effectiveMode === "observe") continue;
		void unloadEntry(e, "idle").then(() =>
			notice({
				kind: "evicted",
				family: e.family,
				message: `Unloaded ${labelFor(e.family, e.variant)} after ${Math.round(ttl / 60_000)} min idle.`,
			}),
		);
	}
}

function onCriticalPressure(): void {
	const victims = planPressureEviction(
		[...entries.values()].map(publicEntry),
		budget ? budget.ramBytes * CRITICAL_FREE_SHARE : Number.POSITIVE_INFINITY,
	);
	recordBrowserAiEvent({
		type: "decision",
		detail: {
			mode: getEnforceMode(),
			pressure: "critical",
			evict: victims.map((v) => `${v.family}:${v.variant ?? ""}`),
		},
	});
	notice({
		kind: "pressure",
		message: "This tab is low on memory. Idle AI models are being unloaded.",
	});
	if (getEnforceMode() === "observe") return;
	for (const v of victims) {
		const e = entries.get(v.family);
		if (e && isEvictable(e)) void unloadEntry(e, "pressure critical");
	}
}

let lastHeldBytes = 0;

function recordHeld(): void {
	if (getPressure() !== "ok") return;
	const t = residentTotals([...entries.values()]);
	const resident = t.ramBytes + t.vramBytes;
	if (resident <= 0) return;
	const n = now();
	const oldestReady = Math.min(
		...[...entries.values()]
			.filter((e) => e.state === "ready" && e.readyAt)
			.map((e) => e.readyAt as number),
	);
	if (!Number.isFinite(oldestReady) || n - oldestReady < PROVEN_HOLD_MS) return;
	const next = nextProvenCeiling(provenBytes, {
		kind: "held",
		residentBytes: resident,
		heldMs: n - oldestReady,
		pressure: "ok",
	});
	if (next !== null && next !== provenBytes) {
		provenBytes = next;
		updateRamSignals({ provenBytes });
	}
	if (resident > lastHeldBytes) {
		lastHeldBytes = resident;
		recordBrowserAiEvent({
			type: "held",
			bytes: resident,
			durationMs: n - oldestReady,
		});
	}
}

// ─── Read side ───────────────────────────────────────────────────────────────

export function getSnapshot(): ManagerSnapshot {
	const list = [...entries.values()].map(publicEntry);
	const others = otherRealms();
	return {
		entries: list,
		budget,
		policy: getPolicy(),
		mode: getEnforceMode(),
		pressure: getPressure(),
		resident: residentTotals(list),
		scratchBytes: scratchTotal(),
		otherRealms: {
			ramBytes: others.ramBytes,
			vramBytes: others.vramBytes,
			count: others.count,
		},
		realmPolicy,
		notices: notices.slice(),
		sharing: sharedHost
			? {
					self: sharedHost.tabId,
					held: sharedHost.heldModels(),
					calls: [...remoteCalls.values()].map((c) => ({ ...c })),
				}
			: null,
		others: countedRealmReports().map((r) => ({
			id: r.realmId,
			kind: r.kind ?? "tab",
			ramBytes: r.ramBytes,
			vramBytes: r.vramBytes,
			models: r.models ?? [],
		})),
	};
}

export function getEntry(family: ModelFamily): LedgerEntry | null {
	const e = entries.get(family);
	return e ? publicEntry(e) : null;
}

export function subscribe(fn: (snap: ManagerSnapshot) => void): () => void {
	listeners.add(fn);
	try {
		fn(getSnapshot());
	} catch {
		/* ignore */
	}
	return () => listeners.delete(fn);
}

export function subscribeNotices(fn: (n: BrowserAiNotice) => void): () => void {
	noticeListeners.add(fn);
	return () => noticeListeners.delete(fn);
}

export function getNotices(): BrowserAiNotice[] {
	return notices.slice();
}

export function labelFor(family: ModelFamily, variant: string | null): string {
	const names: Partial<Record<ModelFamily, string>> = {
		llm: "the AI model",
		kokoro: "Kokoro voice",
		whisper: "Whisper transcription",
		chatterbox: "Chatterbox voice clone",
		"talking-portrait": "talking portrait",
		clip: "CLIP vision",
		"text-embed": "meaning search",
		tesseract: "OCR",
		ffmpeg: "video tools",
		translate: "translation",
		nudenet: "nudity check",
		speakers: "who-is-talking voices",
		detector: "object detection",
		dino: "scene look",
		"face-embed": "faces",
		ocr: "on-screen text",
		"mediapipe-segmenter": "background removal",
		"mediapipe-pose": "pose",
	};
	const base = names[family] ?? family;
	if (family === "llm" && variant) {
		const id = variant.includes(":")
			? variant.slice(variant.indexOf(":") + 1)
			: variant;
		return llmIdLabel(id);
	}
	// A build named "repo@backend:dtype" (the speech families): the model's own name and where it runs.
	const at = variant ? variant.lastIndexOf("@") : -1;
	if (variant && at > 0 && family !== "llm") {
		const repo = variant.slice(0, at);
		return `${base} (${repo.slice(repo.lastIndexOf("/") + 1)}, ${variant.slice(at + 1).split(":")[0]})`;
	}
	return variant && family !== "llm" ? `${base} (${variant})` : base;
}

/** Test hook: wipe every entry, spec and listener. */
export function _resetManagerForTests(): void {
	stopBrowserAiManager();
	specs.clear();
	entries.clear();
	scratch.clear();
	listeners.clear();
	noticeListeners.clear();
	notices.splice(0);
	budget = null;
	probeRef = null;
	mode = "observe";
	realmPolicy = "normal";
	configOverrides = {};
	provenBytes = null;
	lastHeldBytes = 0;
	sharedHost = null;
	sharedStarting = null;
	remoteCalls.clear();
	claimHolds.clear();
}

/** Test hook: run the shared-models layer on a host built from fakes (null turns it off). */
export function _setSharedHostForTests(host: SharedModelsHost | null): void {
	sharedHost = host;
	sharedStarting = host ? Promise.resolve(host) : null;
	host?.setHooks(hostHooks());
}

/** Test hook: install a budget without probing. */
export function _setBudgetForTests(
	b: Budget | null,
	probe: DeviceProbe | null = null,
): void {
	budget = b;
	probeRef = probe;
}
