/**
 * GPU arbitration for the heavy WebGPU workers (talking portrait,
 * Chatterbox). Call acquire before loading a model; release in
 * `finally` when the job is done.
 *
 * This is a thin wrapper over the browser AI model manager
 * (lib/browser-ai/model-manager.ts). The manager's ledger counts each worker's
 * bytes, and its budget decides what gets unloaded to make room: the LLM is
 * no longer disposed unconditionally whenever a diffusion job starts (that
 * is how the Director's model used to disappear when a cloned-voice reply
 * played). It is evicted only when the budget says it does not fit beside the
 * incoming model and nothing is using it.
 *
 * ORT isolation still holds: a diffusion track (today only the talking
 * portrait; SD-Turbo's three were removed 2026-11-21) owns its worker and ORT
 * sessions, and at most one track is resident at a time.
 */

import {
	acquire,
	canAfford,
	getEntry,
	hasFamily,
	type Lease,
	noteLoaded,
	noteUnloaded,
	registerFamily,
} from "@/lib/browser-ai/model-manager";
import type { DownloadMode, DownloadTarget } from "@/lib/browser-ai/download-consent";
import { isRetryableSharedError, SharedModelError } from "@/lib/browser-ai/shared-models/protocol";
import { heldElsewhere, runShared } from "@/lib/browser-ai/shared-models/run";
import type { ModelFamily } from "@/lib/browser-ai/types";

export type BrowserAiOwner =
	| "talking-portrait"
	| "chatterbox"
	| "llm"
	| "export"
	| "none";

type UnloadFn = () => Promise<void> | void;

const unloaders = new Map<BrowserAiOwner, UnloadFn>();
const leases = new Map<BrowserAiOwner, Lease>();
let currentOwner: BrowserAiOwner = "none";

/** The owners whose workers must never be resident together (see the module comment). */
const DIFFUSION_TRACKS: ReadonlySet<BrowserAiOwner> = new Set<BrowserAiOwner>([
	"talking-portrait",
]);

/**
 * One copy per browser (lib/browser-ai/shared-models/): these tracks load in
 * one tab, and the others send their jobs there (runOnGpuTrack). A claim
 * here is a claim to load in this tab, so it is refused, before any handover,
 * when another tab holds the model; the job then goes to that tab.
 */
const SHARED_TRACKS: ReadonlySet<BrowserAiOwner> = new Set<BrowserAiOwner>([...DIFFUSION_TRACKS, "chatterbox"]);

/**
 * Jobs running on each owner's model in this tab. A claim this tab makes for
 * another tab's job waits for them rather than tearing the worker down
 * mid-job (that other tab only asked to use a model here); this tab's own
 * claims replace the owner at once, as they always have.
 */
const jobs = new Map<BrowserAiOwner, number>();
const jobWaiters = new Map<BrowserAiOwner, Array<() => void>>();

/** A job on `owner`'s model starts here (acquireBrowserAi does this). */
export function beginGpuJob(owner: BrowserAiOwner): void {
	jobs.set(owner, (jobs.get(owner) ?? 0) + 1);
}

/** The job is over: a handover waiting for it may proceed. */
export function endGpuJob(owner: BrowserAiOwner): void {
	const n = Math.max(0, (jobs.get(owner) ?? 0) - 1);
	if (n > 0) {
		jobs.set(owner, n);
		return;
	}
	jobs.delete(owner);
	for (const w of jobWaiters.get(owner)?.splice(0) ?? []) w();
}

function jobDone(owner: BrowserAiOwner): Promise<void> {
	if (!jobs.get(owner)) return Promise.resolve();
	return new Promise((resolve) => {
		const list = jobWaiters.get(owner) ?? [];
		list.push(resolve);
		jobWaiters.set(owner, list);
	});
}

/**
 * Other tabs' jobs this tab is running, by owner (serveOtherTab). A claim
 * made while one is in flight is taken for that job's, so it waits for a job
 * running here; a claim of this tab's own made meanwhile waits too, which is
 * only ever the safer of the two.
 */
const servingOtherTabs = new Map<BrowserAiOwner, number>();

/** Whether this tab is running another tab's job on `owner`'s model. */
function servingOtherTab(owner: BrowserAiOwner): boolean {
	return (servingOtherTabs.get(owner) ?? 0) > 0;
}

/** Run another tab's job on `owner`'s track: the clients' registerSharedTask handlers go through this. */
export async function serveOtherTab<T>(owner: BrowserAiOwner, job: () => Promise<T>): Promise<T> {
	servingOtherTabs.set(owner, (servingOtherTabs.get(owner) ?? 0) + 1);
	try {
		return await job();
	} finally {
		const n = (servingOtherTabs.get(owner) ?? 1) - 1;
		if (n > 0) servingOtherTabs.set(owner, n);
		else servingOtherTabs.delete(owner);
	}
}

/**
 * How long to wait for the outgoing owner to let go. Unloading means asking a
 * worker to tear down its ORT sessions, and a worker wedged inside a WebGPU call
 * never answers — awaiting it unbounded is how an MCP job sat at "Loading
 * model…" forever with no error to report. Past this we take the GPU anyway: a
 * leaked session is recoverable, a permanently unusable GPU is not.
 */
const UNLOAD_TIMEOUT_MS = 20_000;

/**
 * How long to wait for another claim to finish its own handover. Covers the
 * transition only, not the job that follows it.
 */
const ACQUIRE_TIMEOUT_MS = 60_000;

// ── The download question for a track's model ────────────────────────────────

/**
 * A track's model as this browser has it now, and what it is for
 * (lib/browser-ai/model-downloads.ts).
 */
export type GpuTrackDownload = () => Promise<{ target: DownloadTarget; purpose: string }>;

/**
 * The tracks whose model downloads are asked about here. runOnGpuTrack asks
 * in the tab where the job started, before the job goes to the tab holding the
 * model; acquireBrowserAi checks again, without asking, before a claim that
 * loads the model. None is registered today (SD-Turbo's were the only ones);
 * the talking portrait asks and checks in its own client, since its files sit
 * under a base each job may name.
 */
const trackDownloads = new Map<BrowserAiOwner, GpuTrackDownload>();

export function registerGpuTrackDownload(owner: BrowserAiOwner, download: GpuTrackDownload): void {
	trackDownloads.set(owner, download);
}

/** The track's own copy is loaded in this tab: a job on it downloads nothing. */
function residentHere(owner: BrowserAiOwner): boolean {
	const family = familyOf(owner);
	const e = family ? getEntry(family) : null;
	return !!e && !e.remote && e.state === "ready";
}

/**
 * Ask about `owner`'s model here, where the work started: "ask" (the default)
 * shows the question when the model is not in this browser, "never"
 * (background work) fails at once. Resolves with the model once it may load,
 * null when nothing is asked (no download registered for the track, or its
 * copy is loaded here); throws DownloadConsentError on a no.
 */
export async function checkGpuTrackDownload(
	owner: BrowserAiOwner,
	opts: { mode?: DownloadMode; signal?: AbortSignal; onProgress?: (data: unknown) => void } = {},
): Promise<DownloadTarget | null> {
	const download = trackDownloads.get(owner);
	if (!download || residentHere(owner)) return null;
	const [{ checkDownload, DOWNLOAD_WAIT_MESSAGE }, { target, purpose }] = await Promise.all([
		import("@/lib/browser-ai/download-consent"),
		download(),
	]);
	await checkDownload(target, {
		mode: opts.mode ?? "ask",
		purpose,
		signal: opts.signal,
		onAsk: () => opts.onProgress?.({ phase: "waiting", message: DOWNLOAD_WAIT_MESSAGE }),
	});
	return target;
}

/**
 * The check before a claim that loads `owner`'s model, which never asks: the
 * claim may be for another tab's job, and whoever started the work asked where
 * they are. A question about the model still open in this tab is waited for.
 */
async function guardGpuTrackDownload(owner: BrowserAiOwner): Promise<void> {
	const download = trackDownloads.get(owner);
	if (!download) return;
	const [{ guardDownload }, { target }] = await Promise.all([import("@/lib/browser-ai/download-consent"), download()]);
	await guardDownload(target);
}

/** A failure's words: a thrown error, or a track client's own `{ ok: false, message }`. */
function failureWords(outcome: unknown): string | null {
	if (outcome instanceof Error) return outcome.message;
	if (outcome && typeof outcome === "object" && (outcome as { ok?: unknown }).ok === false) {
		const message = (outcome as { message?: unknown }).message;
		return typeof message === "string" ? message : null;
	}
	return null;
}

/**
 * Run a job on `target`'s model, and once more when the tab holding the model
 * answered that this model "is not downloaded in this browser yet" while this
 * tab may load it: this tab's yes had not reached that tab when it looked (the
 * yes and the job travel on different channels). A no, and every other
 * failure, comes back as it is.
 */
export async function onceMoreIfAllowedHere<T>(
	target: DownloadTarget | null,
	signal: AbortSignal | undefined,
	run: () => Promise<T>,
): Promise<T> {
	if (!target) return run();
	const again = async (outcome: unknown): Promise<boolean> => {
		const words = failureWords(outcome);
		if (!words?.includes(`${target.label} is not downloaded`) || signal?.aborted) return false;
		const { downloadAllowed, downloadConsentDeclined } = await import("@/lib/browser-ai/download-consent");
		return downloadConsentDeclined(new Error(words)) === false && (await downloadAllowed(target));
	};
	let result: T;
	try {
		result = await run();
	} catch (err) {
		if (await again(err)) return run();
		throw err;
	}
	return (await again(result)) ? run() : result;
}

/** Raised when the GPU could not be claimed, so callers can say why. */
export class GpuBusyError extends Error {
	readonly owner: BrowserAiOwner;
	constructor(owner: BrowserAiOwner, message: string) {
		super(message);
		this.name = "GpuBusyError";
		this.owner = owner;
	}
}

/** Serializes handovers: two concurrent claims must not unload each other. */
let transition: Promise<void> = Promise.resolve();

/** Resolve with `onTimeout()` if `work` hasn't settled in `ms`. */
function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolve(onTimeout());
		}, ms);
		work.then(
			(v) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(v);
			},
			(e) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(e);
			},
		);
	});
}

function familyOf(owner: BrowserAiOwner): ModelFamily | null {
	switch (owner) {
		case "talking-portrait":
		case "chatterbox":
		case "llm":
			return owner;
		default:
			return null;
	}
}

/**
 * The worker clients register how to drop their model; that becomes the
 * family's `unload` in the manager, so a budget eviction and a track handover
 * run the same code. Families with a real loader (chatterbox, llm) keep theirs.
 */
export function registerBrowserAiUnloader(owner: BrowserAiOwner, unloadFn: UnloadFn): void {
	unloaders.set(owner, unloadFn);
	const family = familyOf(owner);
	if (!family || hasFamily(family)) return;
	registerFamily({
		family,
		singleVariant: true,
		unload: async () => {
			await unloadFn();
		},
		// One copy per browser: every job on these tracks goes through runOnGpuTrack.
		...(DIFFUSION_TRACKS.has(owner) ? { share: {} } : {}),
	});
}

/**
 * The owner's model went outside the manager: its worker crashed, its load
 * failed, or the client unloaded it directly. The ledger stops counting it and
 * its model lock goes, so the next tab to ask loads it.
 */
export function noteBrowserAiGone(owner: BrowserAiOwner): void {
	const family = familyOf(owner);
	if (family) noteUnloaded(family);
}

export function getBrowserAiOwner(): BrowserAiOwner {
	return currentOwner;
}

/** Dispose LLM WebGPU if present (safe no-op when unused). */
export async function disposeBrowserLlm(): Promise<void> {
	try {
		const { BrowserLLMEngine } = await import("@/lib/llm/engine");
		BrowserLLMEngine.getInstance().dispose();
	} catch {
		/* LLM module optional in some bundles */
	}
}

async function unloadOwner(outgoing: BrowserAiOwner, unloadTimeoutMs: number): Promise<void> {
	const prev = unloaders.get(outgoing);
	if (!prev) {
		console.warn(`[browser-ai] No unloader registered for ${outgoing}`);
		return;
	}
	try {
		await withTimeout(Promise.resolve(prev()), unloadTimeoutMs, () => {
			console.warn(
				`[browser-ai] ${outgoing} did not release the GPU within ${unloadTimeoutMs / 1000}s — taking it anyway`,
			);
		});
	} catch (err) {
		console.warn(`[browser-ai] Failed to unload ${outgoing}:`, err);
	}
	const family = familyOf(outgoing);
	if (family) noteUnloaded(family);
}

/** What a claim on `owner` hands over from: the current owner, when it is another. */
function outgoingFor(owner: BrowserAiOwner): BrowserAiOwner[] {
	return currentOwner !== "none" && currentOwner !== owner ? [currentOwner] : [];
}

/**
 * Make room for `owner` the way the old arbiter did, but only when the budget
 * says it is needed: the LLM goes if it would not fit beside the incoming
 * model and nothing holds a lease on it. A generation in flight is never cut
 * off; the diffusion job then runs over budget with a notice, which the user
 * can act on, instead of a silent eviction they cannot.
 */
async function makeRoomForDiffusion(owner: BrowserAiOwner, unloadTimeoutMs: number): Promise<void> {
	const family = familyOf(owner);
	if (!family) return;
	const llm = getEntry("llm");
	if (!llm || llm.state === "unloaded" || llm.leases > 0 || llm.pinned) return;
	const fit = canAfford(family, null);
	if (fit.ok && fit.wouldEvict.length === 0) return;
	// The dispose is bounded for the same reason the unloaders are: a backend
	// wedged inside a WebGPU call never answers.
	await withTimeout(disposeBrowserLlm(), unloadTimeoutMs, () => {
		console.warn("[browser-ai] LLM dispose timed out — continuing");
	});
	noteUnloaded("llm");
}

/**
 * Claim the GPU for heavy work. Hands over from the previous diffusion track
 * (terminating its worker), lets the budget decide about the LLM, and takes a
 * lease on the owner's family so the ledger counts it and nothing evicts it
 * mid-job.
 *
 * Every wait here is bounded. An unload that never answers is treated as gone; a
 * claim that still can't be made throws GpuBusyError, so the caller reports "the
 * GPU is busy" instead of hanging with nothing to show.
 */
export async function acquireBrowserAi(
	owner: BrowserAiOwner,
	opts: {
		timeoutMs?: number;
		unloadTimeoutMs?: number;
		/** The claim is for another tab's job (a task its holder runs): it waits for a job running here. */
		forOtherTab?: boolean;
	} = {},
): Promise<void> {
	if (owner === "none") return;

	const unloadTimeoutMs = opts.unloadTimeoutMs ?? UNLOAD_TIMEOUT_MS;
	// A caller that gives up waiting must not silently become the owner later,
	// and a wait of its own ends with it (`wake`), so later claims are not held.
	const claim = { abandoned: false, wake: () => {} };
	const forOtherTab = opts.forOtherTab ?? servingOtherTab(owner);

	const family = familyOf(owner);
	const shared = SHARED_TRACKS.has(owner);

	// A claim that loads a track's model goes ahead only when its files are
	// here or someone said yes: in this tab, or in the tab whose job this is (a
	// question still open here is waited for). Checked before the queue, so an
	// open question neither runs down the claim's timeout nor holds the claims
	// behind it. Not with no page (a test, a worker), nor when the copy here is
	// loaded, nor when another tab holds the model and the job goes there.
	if (
		typeof window !== "undefined" &&
		trackDownloads.has(owner) &&
		!residentHere(owner) &&
		!(shared && family && (await heldElsewhere(family, null)))
	) {
		await guardGpuTrackDownload(owner);
	}

	const handover = async () => {
		// Another tab of this browser holds the model: the job runs there, and
		// nothing here is handed over or loaded (runOnGpuTrack retries it there).
		// Asked in turn, so claims still hand over in the order they were made.
		if (shared && family && (await heldElsewhere(family, null))) {
			throw new SharedModelError("not-holder", `${owner} is loaded in another tab of this browser.`);
		}
		// The previous owner's worker is torn down, as before: two ORT tracks on
		// the GPU at once is a guaranteed OOM. Only the LLM is now a budget call.
		// Another tab's job lets a job running here finish first.
		const busy = forOtherTab ? outgoingFor(owner).filter((o) => jobs.get(o)) : [];
		if (busy.length > 0) {
			const running = Promise.all(busy.map(jobDone));
			await new Promise<void>((resolve) => {
				claim.wake = resolve;
				void running.then(() => resolve());
			});
			if (claim.abandoned) return;
		}
		await takeOver();
	};

	/** Unload what goes out, make room, then become the owner and lease its family. */
	const takeOver = async () => {
		for (const outgoing of outgoingFor(owner)) {
			leases.get(outgoing)?.release();
			leases.delete(outgoing);
			await unloadOwner(outgoing, unloadTimeoutMs);
		}

		if (DIFFUSION_TRACKS.has(owner) || owner === "chatterbox") {
			await makeRoomForDiffusion(owner, unloadTimeoutMs);
		}

		if (claim.abandoned) return;
		currentOwner = owner;

		if (family && hasFamily(family) && !leases.has(owner)) {
			// A shared track loads here only when no tab holds it: the lease claims
			// its model lock, or says which tab has it.
			const spec = { reason: "gpu-arbitration", priority: "interactive" as const, sharedLocalOnly: shared };
			let told = false;
			try {
				// Chatterbox and the LLM have real loaders; their clients call this
				// around their own load, so the ledger is told rather than asked.
				const entry = getEntry(family);
				const tracking = owner !== "chatterbox" && owner !== "llm";
				if (tracking) {
					leases.set(owner, await acquire(family, spec));
				} else if (!entry || entry.state === "unloaded") {
					noteLoaded(family, null);
					told = true;
					leases.set(owner, await acquire(family, { ...spec, variant: entry?.variant ?? null }));
				} else {
					leases.set(owner, await acquire(family, { ...spec, variant: entry.variant }));
				}
			} catch (err) {
				if (isRetryableSharedError(err)) {
					// Another tab took the model between the look and the claim: nothing loads here.
					if (told) noteUnloaded(family);
					if (currentOwner === owner) currentOwner = "none";
					throw err;
				}
				// The budget refused or the family is blocked. The job proceeds as it
				// always has; the ledger just has nothing to count for it.
				console.warn(`[browser-ai] ${owner} is running outside the budget:`, err);
			}
		}
		// A caller that gave up runs no job, so none is counted for it.
		if (!claim.abandoned) beginGpuJob(owner);
	};

	// Queue behind any handover already in flight, then run ours. The chain is
	// advanced regardless of outcome so one failure can't wedge every later claim.
	const queued = transition.then(handover, handover);
	transition = queued.catch(() => {});

	const timeoutMs = opts.timeoutMs ?? ACQUIRE_TIMEOUT_MS;
	let timedOut = false;
	await withTimeout(queued, timeoutMs, () => {
		timedOut = true;
	});
	if (timedOut) {
		claim.abandoned = true;
		claim.wake();
		throw new GpuBusyError(
			currentOwner,
			`The GPU is still busy with ${currentOwner} after ${Math.round(timeoutMs / 1000)}s. Wait for that to finish (or close the panel running it) and try again.`,
		);
	}
}

/**
 * The job is done. The worker stays resident; the ledger keeps counting it and the budget may evict
 * it later through the registered unloader.
 */
export async function releaseBrowserAi(owner: BrowserAiOwner): Promise<void> {
	leases.get(owner)?.release();
	leases.delete(owner);
	if (currentOwner === owner) {
		currentOwner = "none";
	}
	endGpuJob(owner);
}

/** This tab's calls to another tab's copy, by owner, so a client's own abort reaches them. */
const callsElsewhere = new Map<BrowserAiOwner, Set<AbortController>>();

/** Stop this tab's jobs for `owner` that run on another tab's copy (the client's abort calls this). */
export function abortGpuTrackCalls(owner: BrowserAiOwner): void {
	for (const c of callsElsewhere.get(owner) ?? []) c.abort();
}

/**
 * Run one job on a shared track where its model is: on the tab of this
 * browser that holds it, or here (loading it) when none does. `local` is the
 * client's own job, which claims the GPU with acquireBrowserAi; the tab that
 * holds the model runs the same `local` for this tab through the task the
 * client registered. `failed` turns an error from the sharing layer (the
 * other tab went silent, the call was stopped) into the client's result; a
 * client that throws its errors leaves it out.
 *
 * A track with its download registered (registerGpuTrackDownload) asks about
 * it here first, in the tab the work started in, before the job goes to
 * whichever tab holds the model; a no ends the job with the question's
 * answer, through `failed` when the client gave one.
 */
export async function runOnGpuTrack<T>(o: {
	owner: "talking-portrait" | "chatterbox";
	task: string;
	payload: unknown;
	local: () => Promise<T>;
	signal?: AbortSignal;
	reason: string;
	onProgress?: (data: unknown) => void;
	failed?: (message: string, aborted: boolean) => T;
	/** The download question: "ask" (the default) for work a person started, "never" for background work. */
	download?: DownloadMode;
}): Promise<T> {
	const ctl = new AbortController();
	const forward = () => ctl.abort();
	if (o.signal?.aborted) ctl.abort();
	else o.signal?.addEventListener("abort", forward, { once: true });
	const calls = callsElsewhere.get(o.owner) ?? new Set<AbortController>();
	callsElsewhere.set(o.owner, calls);
	calls.add(ctl);
	try {
		const target = trackDownloads.has(o.owner)
			? await checkGpuTrackDownload(o.owner, { mode: o.download, signal: ctl.signal, onProgress: o.onProgress })
			: null;
		return await onceMoreIfAllowedHere(target, ctl.signal, () =>
			runShared<T>({
				family: o.owner,
				variant: null,
				task: o.task,
				payload: o.payload,
				local: o.local,
				signal: ctl.signal,
				priority: "interactive",
				reason: o.reason,
				onProgress: o.onProgress,
			}),
		);
	} catch (err) {
		if (!o.failed) throw err;
		return o.failed(err instanceof Error ? err.message : String(err), ctl.signal.aborted);
	} finally {
		calls.delete(ctl);
		o.signal?.removeEventListener("abort", forward);
	}
}

/** A real WebGPU adapter, as the shared device probe sees it (software adapters are "no"). */
export async function isWebGpuAvailable(): Promise<boolean> {
	try {
		const { getDeviceProbe } = await import("@/lib/browser-ai/device-probe");
		const probe = await getDeviceProbe();
		return !!probe.webgpu && !probe.webgpu.software;
	} catch {
		return false;
	}
}
