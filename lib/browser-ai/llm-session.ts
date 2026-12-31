/**
 * The one way to get the browser LLM.
 *
 * `acquireLlm` resolves which model a task wants (see browser-ai-preference),
 * loads it through the model manager so the ledger counts it and the budget
 * can refuse or make room, and returns a lease. While the lease is held, no
 * other caller can swap the model: a request for a different model waits for
 * the holders to yield, or fails as "busy", instead of disposing a model
 * mid-generation (which is how the Director's model used to vanish when a
 * cloned-voice reply played).
 *
 * `withLlm` is acquire + work + release. `holdLlm` keeps a model warm while a
 * surface (the Director chat) is open, and lets go when something more
 * important needs the slot.
 *
 * A model that is not downloaded yet is never fetched without a yes: the load
 * asks first (download-consent.ts), idle work and `holdLlm` only load what is
 * already here, and the engine's own fallbacks may not start a download.
 *
 * When a person's own AI key answers the task (own-key-route.ts), the
 * lease loads nothing: no model, no budget, no download question. Its
 * `complete` sends the prompt to the key. Callers complete through the lease
 * (or `completeForTask` with their scope), never through the engine singleton,
 * so the same code runs on a device model or a key.
 */

import {
	BrowserLLMEngine,
	getWorkerTaskModel,
	isSaladWorkerPage,
	type ProgressCallback,
} from "../llm/engine";
import { getModelById } from "../llm/backends/model-catalog";
import type { TaskCategory } from "../llm/backends/task-model-registry";
import type { CompletionOptions, LLMBackendId, LLMBackendRef } from "../llm/backends/types";
import type { OwnKeyAnswer } from "../llm/own-keys/uses";
import {
	type LlmChoice,
	type LlmScope,
	type BrowserAiPreference,
	resolveLlmChoice,
	scopeDefault,
} from "./browser-ai-preference";
import {
	checkDownload,
	DOWNLOAD_WAIT_MESSAGE,
	type DownloadMode,
	type DownloadTarget,
	downloadAllowed,
	downloadConsentDeclined,
	isDownloadConsentError,
	llmDownloadTarget,
} from "./download-consent";
import { llmFamily, llmVariant } from "./families/llm";
import {
	type AcquireOptions,
	acquire,
	FamilyBusyError,
	getEntry,
	hasFamily,
	type Lease,
	registerFamily,
	subscribe,
	unload,
} from "./model-manager";
import {
	OWN_KEY_CONTEXT_SIZE,
	openOwnKeyRoute,
	ownKeyChoiceFor,
	ownKeyLeaseWanted,
} from "./own-key-route";
import type { LeasePriority } from "./types";

// The engine's own fallbacks (another model when this one cannot run) load
// only what is already here or what the person agreed to.
BrowserLLMEngine.setDownloadGuard((backendId, modelId) => {
	const target = llmDownloadTarget({ modelId, backendId });
	return target ? downloadAllowed(target) : Promise.resolve(true);
});

/** What a task's model is for, in the download question. */
export function downloadPurpose(scope: LlmScope): string {
	if (scope === "director") return "The AI Director uses it to answer you in this browser.";
	if (scope === "clipping") return "It finds clip ideas in this browser.";
	if (scope === "svgGraphics") return "It draws graphics in this browser.";
	return "It writes text for your videos in this browser.";
}

export interface AcquireLlmOptions {
	/** What the model is for; picks the override and the fallback. Default contentWriting. */
	task?: LlmScope;
	/** A specific model instead of the preference (the Director menu, "Load this model"). */
	modelId?: string;
	/** A built-in backend, or a registered one's `owner/name` when its model is the one named. */
	backendId?: LLMBackendRef;
	customGgufUrl?: string | null;
	priority?: LeasePriority;
	/** Keep the model resident until an explicit unload (the pin policy). */
	pin?: boolean;
	reason: string;
	onProgress?: ProgressCallback;
	signal?: AbortSignal;
	/** A higher-priority request wants another model; release when the current work ends. */
	onYield?: () => void;
	/** Load even if the crash guard blocked this model (an explicit click). */
	force?: boolean;
	/** Do not try the scope's default model when the chosen one fails. */
	noFallback?: boolean;
	/**
	 * A model that is not downloaded yet: "ask" shows its size and loads after a
	 * yes (the default), "never" fails without asking (the default at idle
	 * priority, and for holdLlm), "granted" when the person already agreed (the
	 * AI window loading for the tab that asked).
	 */
	download?: DownloadMode;
	/** What the model is for, one sentence in the question. Defaults by task. */
	purpose?: string;
}

export interface LlmLease {
	readonly engine: BrowserLLMEngine;
	readonly modelId: string;
	/** A built-in backend, or the `owner/name` of the registered backend the person picked. */
	readonly backendId: LLMBackendRef;
	readonly variant: string;
	/** True when a fallback loaded instead of the model asked for. */
	readonly fellBack: boolean;
	readonly released: boolean;
	release(): void;
	readonly lease: Lease;
	/**
	 * A person's own key answers this lease: nothing was loaded on the device,
	 * `engine` may be unloaded, `modelId` is the provider's model and `backendId`
	 * says "remote" (not on this device). `place` says where the key is kept: on
	 * the account, or in this browser's vault. Null for a model this device holds.
	 */
	readonly ownKey: OwnKeyAnswer | null;
	/** The answering model's context window: the device model's, or the key's. */
	readonly contextSize: number;
	/** One prompt, answered by whatever this lease holds: the device model or the key. */
	complete(prompt: string, options?: CompletionOptions): Promise<string>;
}

interface PreferenceSnapshot {
	pref: BrowserAiPreference | null;
	taskModelPreferences: Record<string, { modelId: string; backendId: LLMBackendId }> | null;
}

function ensureFamily(): void {
	if (!hasFamily("llm")) registerFamily(llmFamily);
}

/** The store is UI code; outside a page (worker boot, tests) there is no preference. */
async function readPreference(): Promise<PreferenceSnapshot> {
	if (typeof window === "undefined") return { pref: null, taskModelPreferences: null };
	try {
		const { useSettingsStore } = await import("@/packages/actioneditor-editor/stores/settings-store");
		const state = useSettingsStore.getState() as unknown as {
			browserAi?: BrowserAiPreference | null;
			taskModelPreferences?: PreferenceSnapshot["taskModelPreferences"];
		};
		return {
			pref: state.browserAi ?? null,
			taskModelPreferences: state.taskModelPreferences ?? null,
		};
	} catch {
		return { pref: null, taskModelPreferences: null };
	}
}

function taskCategory(scope: LlmScope | undefined): TaskCategory {
	return scope === "director" || !scope ? "contentWriting" : scope;
}

/**
 * The models to try, in order: the choice, the worker's fallback, the scope default (not with
 * `noDefault`: a model forced for one job has only the stand-in named beside it).
 *
 * A registered backend (a plugin's model) is in this list only as `chosen`,
 * when the person picked it. The fallbacks pushed after it are built-in
 * models, so a failed load never sends a prompt to a backend nobody chose.
 */
export function candidateChoices(
	scope: LlmScope,
	chosen: LlmChoice,
	opts: { noFallback?: boolean; workerFallback?: LlmChoice | null; noDefault?: boolean; salad?: boolean } = {},
): LlmChoice[] {
	const out: LlmChoice[] = [chosen];
	// Remote Qwen on the Salad worker, and SVG anywhere, must not fall through
	// to an in-Chrome model (that was the 40% "Drawing…" hang).
	const remoteOnly = chosen.backendId === "remote" && (opts.salad || scope === "svgGraphics");
	if (opts.noFallback || remoteOnly) return out;
	const push = (c: LlmChoice | null | undefined) => {
		if (c && !out.some((x) => x.modelId === c.modelId && x.backendId === c.backendId)) out.push(c);
	};
	push(opts.workerFallback);
	if (!opts.noDefault) push(scopeDefault(scope));
	return out;
}

function describe(choice: LlmChoice): string {
	return getModelById(choice.modelId)?.label ?? choice.modelId;
}

/**
 * Acquire, and once more after asking here when the load ran in another tab
 * and came back "not downloaded" without anyone being asked: that tab held
 * the model's claim (a warm-up that loads only what is here, a hidden
 * session, or its own question answered no), and the person waiting is in
 * this tab.
 */
async function acquireAskingHere(
	target: DownloadTarget | null,
	download: DownloadMode,
	opts: AcquireLlmOptions,
	scope: LlmScope,
	options: () => AcquireOptions,
): Promise<Lease> {
	try {
		return await acquire("llm", options());
	} catch (err) {
		if (!target || download !== "ask" || opts.signal?.aborted || downloadConsentDeclined(err) !== false) throw err;
		await checkDownload(target, {
			mode: "ask",
			purpose: opts.purpose ?? downloadPurpose(scope),
			signal: opts.signal,
			onAsk: () => opts.onProgress?.(0, DOWNLOAD_WAIT_MESSAGE),
		});
		return acquire("llm", options());
	}
}

let ownKeyLeaseSeq = 0;

/** A lease that loaded nothing: the key answers for as long as it is held. */
function ownKeyLease(scope: LlmScope, choice: OwnKeyAnswer, priority: LeasePriority): LlmLease {
	const route = openOwnKeyRoute(scope, choice);
	let released = false;
	const release = () => {
		released = true;
		route.close();
	};
	const variant = `ownkey:${choice.provider}:${choice.model}`;
	const lease: Lease = {
		id: -++ownKeyLeaseSeq,
		family: "llm",
		variant,
		priority,
		get released() {
			return released;
		},
		release,
	};
	return {
		engine: BrowserLLMEngine.getInstance(),
		modelId: choice.model,
		backendId: "remote",
		variant,
		fellBack: false,
		get released() {
			return released;
		},
		release,
		lease,
		ownKey: choice,
		contextSize: OWN_KEY_CONTEXT_SIZE,
		complete: (prompt, options) => route.complete(prompt, options),
	};
}

/**
 * A lease on a person's own key for this task, or null when no key answers it.
 * Never loads or asks about a model: for the places that only use a model
 * that is already loaded, which a key always is. `ask`: a person just pressed
 * the button this runs for, so a locked key on this device asks for the master
 * password. Without it a locked device key is passed over.
 */
export async function acquireOwnKeyLlm(
	task: LlmScope,
	signal?: AbortSignal,
	opts: { ask?: boolean } = {},
): Promise<LlmLease | null> {
	if (!ownKeyLeaseWanted(task)) return null;
	const choice = await ownKeyChoiceFor(task, { ask: opts.ask === true, signal });
	if (signal?.aborted) throw new Error("Stopped");
	return choice ? ownKeyLease(task, choice, "interactive") : null;
}

/** Load (or join) the model a task wants and hold it. */
export async function acquireLlm(opts: AcquireLlmOptions): Promise<LlmLease> {
	try {
		return await acquireWanted(opts);
	} catch (err) {
		// The one job a model is forced for here hears that there is none.
		const forced = opts.modelId ? undefined : getWorkerTaskModel(taskCategory(opts.task));
		if (!(opts.signal ?? forced?.signal)?.aborted) forced?.onAnswer?.("gone");
		throw err;
	}
}

async function acquireWanted(opts: AcquireLlmOptions): Promise<LlmLease> {
	const scope: LlmScope = opts.task ?? "contentWriting";
	// The Claude artifact: Claude answers, never a downloaded model.
	await (await import("@/lib/llm/backends/claude-plan-backend")).requireClaudeInArtifact(15_000, opts.signal);
	// A person's own key first, before any model is resolved, asked about or
	// counted: a phone that can load nothing still does this work through a key.
	// A key kept on this device may be locked. Work a person started asks for the
	// master password, exactly where it would ask about a download; anything else
	// passes the locked key over and goes on as it does without one.
	if (ownKeyLeaseWanted(scope, opts)) {
		const ask = (opts.download ?? (opts.priority === "idle" ? "never" : "ask")) === "ask";
		const choice = await ownKeyChoiceFor(scope, { ask, signal: opts.signal });
		if (opts.signal?.aborted) throw new Error("Stopped");
		if (choice) return ownKeyLease(scope, choice, opts.priority ?? "interactive");
	}
	ensureFamily();
	const category = taskCategory(scope);
	const snapshot = await readPreference();
	const workerOverride = getWorkerTaskModel(category);
	// A model forced for one job stops with that job.
	if (workerOverride?.signal && !opts.signal) opts = { ...opts, signal: workerOverride.signal };
	const explicit: Partial<LlmChoice> | null = opts.modelId
		? { modelId: opts.modelId, backendId: opts.backendId, customGgufUrl: opts.customGgufUrl }
		: workerOverride
			? { modelId: workerOverride.modelId, backendId: workerOverride.backendId }
			: null;
	const chosen = resolveLlmChoice(scope, {
		pref: snapshot.pref,
		taskModelPreferences: snapshot.taskModelPreferences,
		explicit,
	});
	const forced = !opts.modelId && workerOverride?.noFallback === true;
	const candidates = candidateChoices(scope, chosen, {
		noFallback: opts.noFallback || (forced && !workerOverride?.fallbackModelId),
		noDefault: forced,
		salad: isSaladWorkerPage(),
		workerFallback: workerOverride?.fallbackModelId
			? {
					modelId: workerOverride.fallbackModelId,
					backendId: workerOverride.fallbackBackendId ?? "wllama",
				}
			: null,
	});

	const engine = BrowserLLMEngine.getInstance();
	const download: DownloadMode = opts.download ?? (opts.priority === "idle" ? "never" : "ask");
	// A load that moves is work too: a first download may take longer than a stuck job is given.
	let loadAt = "";
	const onLoad: ProgressCallback = (pct, message) => {
		if (`${pct} ${message}` !== loadAt) workerOverride?.onWork?.();
		loadAt = `${pct} ${message}`;
		opts.onProgress?.(pct, message);
	};
	let firstError: unknown = null;
	for (let i = 0; i < candidates.length; i++) {
		const choice = candidates[i];
		if (opts.signal?.aborted) throw new Error("Stopped");
		const variant = llmVariant(choice.backendId, choice.modelId, choice.customGgufUrl);
		const target = llmDownloadTarget(choice);
		try {
			if (i > 0) opts.onProgress?.(0, `Falling back to ${describe(choice)}…`);
			const lease = await acquireAskingHere(target, download, opts, scope, () => ({
				variant,
				reason: opts.reason,
				priority: opts.priority ?? "interactive",
				pin: opts.pin,
				signal: opts.signal,
				onYield: opts.onYield,
				force: opts.force,
				beforeLoad: target
					? () =>
							checkDownload(target, {
								mode: download,
								purpose: opts.purpose ?? downloadPurpose(scope),
								signal: opts.signal,
								onAsk: () => opts.onProgress?.(0, DOWNLOAD_WAIT_MESSAGE),
							})
					: undefined,
				onProgress: (p) => {
					if (typeof p.pct === "number") onLoad(p.pct, p.message ?? "Loading model…");
					else if (p.message) onLoad(0, p.message);
				},
			}));
			engine.setActiveTaskCategory(category);
			return {
				engine,
				modelId: choice.modelId,
				backendId: choice.backendId,
				variant,
				fellBack: i > 0,
				get released() {
					return lease.released;
				},
				release: () => lease.release(),
				lease,
				ownKey: null,
				get contextSize() {
					return engine.contextSize;
				},
				complete: (prompt, options) => engine.complete(prompt, options),
			};
		} catch (err) {
			if (opts.signal?.aborted) throw err;
			// Busy is busy: another model is working; a different fallback would not help.
			if (err instanceof FamilyBusyError) throw err;
			// Not downloaded, and no yes for it: another model would be another download.
			if (isDownloadConsentError(err)) throw err;
			// Blocked (crashed recently), over budget (a smaller fallback may fit
			// where the chosen one did not) or failed to load: try the next candidate.
			firstError ??= err;
		}
	}
	throw firstError instanceof Error ? firstError : new Error(String(firstError ?? "The model failed to load"));
}

/** Acquire, run, release. The lease outlives the work only if `fn` leaks it. */
export async function withLlm<T>(
	opts: AcquireLlmOptions,
	fn: (lease: LlmLease) => Promise<T>,
): Promise<T> {
	const lease = await acquireLlm(opts);
	try {
		return await fn(lease);
	} finally {
		lease.release();
	}
}

export interface LlmHold {
	release(): void;
	/** Resolves when the model is ready, or rejects when it could not load. */
	readonly ready: Promise<void>;
}

/**
 * Keep a model warm while a surface is open. A background lease: a request for
 * another model at interactive priority asks it to yield, and it does, so the
 * user's explicit action always wins. Errors are swallowed; a surface that
 * only wanted the model warm has nothing to do about a failed preload. It
 * warms only a model that is already downloaded: opening a surface is not a
 * yes to a download.
 */
export function holdLlm(opts: Omit<AcquireLlmOptions, "priority" | "onYield">): LlmHold {
	let lease: LlmLease | null = null;
	let released = false;
	const release = () => {
		released = true;
		lease?.release();
		lease = null;
	};
	const ready = acquireLlm({
		...opts,
		download: opts.download ?? "never",
		priority: "background",
		onYield: release,
	})
		.then((l) => {
			if (released) {
				l.release();
				return;
			}
			lease = l;
		})
		.catch(() => {
			/* a warm-up that failed is just not warm */
		});
	return { release, ready };
}

export interface CurrentLlm {
	status: BrowserLLMEngine["status"];
	modelId: string;
	/** A built-in backend, or a registered one's `owner/name`: that model is not on this device. */
	backendId: LLMBackendRef;
	leases: number;
	pinned: boolean;
}

export function currentLlm(): CurrentLlm {
	const engine = BrowserLLMEngine.getInstance();
	const entry = getEntry("llm");
	return {
		status: engine.status,
		modelId: engine.modelId,
		backendId: engine.backendRef,
		leases: entry?.leases ?? 0,
		pinned: entry?.pinned ?? false,
	};
}

/**
 * The user changed a model. Nothing holds the current one: unload it so the
 * next acquire loads the new choice. Something does: leave it, and unload once
 * the last lease goes, so a running generation is never cut off. Returns
 * whether the switch happened now.
 */
export async function switchLlmModel(): Promise<boolean> {
	ensureFamily();
	const entry = getEntry("llm");
	if (!entry || entry.state === "unloaded") return true;
	if (entry.leases === 0) {
		await unload("llm", { force: false });
		return true;
	}
	let done = false;
	const stop = subscribe((snap) => {
		if (done) return;
		const e = snap.entries.find((x) => x.family === "llm");
		if (e && e.leases === 0) {
			done = true;
			stop();
			void unload("llm", { force: false });
		}
	});
	return false;
}
