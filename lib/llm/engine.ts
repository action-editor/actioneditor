/**
 * llm-engine.ts — Singleton in-browser LLM engine with dual backend support.
 *
 * Manages the lifecycle of a local LLM running entirely in the user's browser
 * via WebGPU. Supports two backends:
 *
 *   1. wllama (default) — llama.cpp WebGPU, runs in Web Worker, supports any GGUF model
 *   2. WebLLM (fallback) — @mlc-ai/web-llm (TVM), supports pre-compiled MLC models
 *
 * The engine automatically falls back to the other backend if the primary fails.
 * Model preferences are persisted to the user's DB account.
 *
 * Usage:
 *   const engine = BrowserLLMEngine.getInstance();
 *   engine.setBackendAndModel('wllama', 'qwen3-0.6b');
 *   await engine.initialize((pct, msg) => console.log(pct, msg));
 *   const json = await engine.complete(prompt, { json: true });
 */

import type { LLMBackend, LLMBackendId, LLMBackendRef, CompletionOptions } from "./backends/types";
import "./backends/builtin-backends";
import {
	createLLMBackend,
	getLLMBackend,
	getRegisteredLLMModel,
	isBuiltinLLMBackendId,
	isPluginLLMBackendId,
	onLLMBackendsChanged,
} from "./backends/registry";
import { AiWindowBackend } from "./backends/ai-window-backend";
import { isAiWindowConnected } from "../browser-ai/ai-window";
import { DesktopLlamaBackend, desktopLlm } from "./backends/desktop-llama-backend";
import { MachineLlamaBackend, machineLlama } from "./backends/machine-llama-backend";
import { isRemoteLlmReady } from "./backends/remote-backend";
import { ClaudePlanBackend, claudePlan } from "./backends/claude-plan-backend";
import { isGpuLostError } from "./backends/answer-stall";
import {
	DEFAULT_BACKEND,
	DEFAULT_MODEL_ID,
	getModelById,
	getFallbackModel,
} from "./backends/model-catalog";
import type { TaskCategory } from "./backends/task-model-registry";

// ─── Re-exports for backward compatibility ──────────────────────────────────

export type { LLMBackendId, LLMBackendRef } from "./backends/types";
export { MODEL_CATALOG, getModelById, getModelsForBackend } from "./backends/model-catalog";
export type { ModelEntry } from "./backends/model-catalog";
export { DEFAULT_BACKEND, DEFAULT_MODEL_ID } from "./backends/model-catalog";

// Keep old type aliases for backward compat with ClipIdeasPanel
export type LLMModelId = string;

// Alias for backward compat
export { MODEL_CATALOG as AVAILABLE_MODELS } from "./backends/model-catalog";

// Re-export task model registry types for consumers
export type { TaskCategory } from "./backends/task-model-registry";
export {
	TASK_CATEGORIES,
	getTaskCategory,
	getCompatibleModels,
	resolveModelForTask,
	buildDefaultTaskPreferences,
} from "./backends/task-model-registry";
export type { TaskModelPreferences, TaskModelPreference } from "./backends/task-model-registry";

// ─── Worker-only task model overrides ────────────────────────────────────────
//
// The headless cloud worker (Salad) has a real GPU, so it can run a much larger
// model than a phone. These overrides let the worker force a high-quality model
// for specific task categories WITHOUT touching any real user's saved
// preferences or their devices — the map is process-local (in-memory) and is
// only ever populated by the worker boot code. If the override model fails to
// load (e.g. WebGPU unavailable), the engine degrades to `fallbackModelId`, and
// finally to the category default.

export interface WorkerTaskModelOverride {
	modelId: string;
	backendId: LLMBackendId;
	/** Reliable fallback if the primary (e.g. GPU/WebGPU) model can't load. */
	fallbackModelId?: string;
	fallbackBackendId?: LLMBackendId;
	/**
	 * Nothing stands in for it, the category's default included: when it cannot load, the job hears why.
	 * A `fallbackModelId` named beside it is still tried, and is then the only other one.
	 */
	noFallback?: boolean;
	/** Stops the load and every prompt asked of it: the cancel of the one job it is forced for. */
	signal?: AbortSignal;
	/** Hears that a prompt is being worked on (CompletionOptions.onWork): how that job shows it is slow, not stuck. */
	onWork?: () => void;
	/** Hears how each prompt ended, and "gone" when the model could not be loaded or its engine died. */
	onAnswer?: (how: "answered" | "failed" | "gone") => void;
	/** Why the job it is forced for must end instead of going on without its answers, or null (./workflow-writer.ts). */
	mustStop?: (nothingWritten?: boolean) => Error | null;
}

const workerTaskModelOverrides = new Map<TaskCategory, WorkerTaskModelOverride>();

/** Force a model for a task category in this context only (worker use). */
export function setWorkerTaskModel(
	category: TaskCategory,
	override: WorkerTaskModelOverride,
): void {
	workerTaskModelOverrides.set(category, override);
}

/**
 * Force a model for these categories until the returned function is called. That puts back what was
 * forced before: a machine's page keeps its own choices (worker-boot.tsx) for the next job.
 */
export function forceWorkerTaskModel(categories: readonly TaskCategory[], override: WorkerTaskModelOverride): () => void {
	const before = categories.map((category) => [category, workerTaskModelOverrides.get(category)] as const);
	for (const category of categories) workerTaskModelOverrides.set(category, override);
	return () => {
		for (const [category, previous] of before) {
			if (previous) workerTaskModelOverrides.set(category, previous);
			else workerTaskModelOverrides.delete(category);
		}
	};
}

export function getWorkerTaskModel(
	category: TaskCategory,
): WorkerTaskModelOverride | undefined {
	return workerTaskModelOverrides.get(category);
}

export function isSaladWorkerPage(): boolean {
	return (
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker === true
	);
}

// ─── Types ───────────────────────────────────────────────────────────────────

export type LLMStatus = "unloaded" | "loading" | "ready" | "error" | "unsupported";

export type ProgressCallback = (progress: number, message: string) => void;

type StatusListener = (status: LLMStatus) => void;

/**
 * Signatures that mean the backend itself is unusable (its worker/engine is
 * gone), so the only recovery is loading a different backend.
 *
 * Everything else — context overflow, an empty result queue, a prompt the model
 * choked on — is a per-request failure. Those must NOT trigger a backend swap:
 * the swap disposes a working worker, and a caller that issues several requests
 * would have every failure racing to tear down the same one.
 */
const BACKEND_DEAD_SIGNATURES = [
	"worker not initialized",
	"worker disposed",
	"worker failed to load",
	"model not loaded",
	"not ready. call initialize",
	"engine not initialized",
];

function isBackendDeadError(message: string): boolean {
	const lower = message.toLowerCase();
	return BACKEND_DEAD_SIGNATURES.some((sig) => lower.includes(sig));
}

// ─── Engine ──────────────────────────────────────────────────────────────────

export class BrowserLLMEngine {
	private static instance: BrowserLLMEngine | null = null;

	private backend: LLMBackend | null = null;
	private _backendId: LLMBackendRef = DEFAULT_BACKEND;
	private _modelId: string = DEFAULT_MODEL_ID;
	private _customGgufUrl: string | null = null;
	private _status: LLMStatus = "unloaded";
	private _error: string | null = null;
	private _notice: string | null = null;
	private _requestedBackendId: LLMBackendRef = DEFAULT_BACKEND;
	private _requestedModelId: string = DEFAULT_MODEL_ID;
	/** The task category the engine is currently serving (null = manual/legacy). */
	private _activeTaskCategory: TaskCategory | null = null;
	/** Cached WebGPU availability from the last initialize() call. */
	private _webgpuAvailable: boolean | null = null;
	private initPromise: Promise<void> | null = null;
	/**
	 * Bumped whenever the requested model changes or the engine is disposed. A
	 * load that finishes under an older generation is stale: its backend is
	 * dropped and `initialize` loads what is wanted now, so the last request
	 * wins instead of a finished-but-wrong model reporting "ready".
	 */
	private loadGeneration = 0;
	private listeners = new Set<StatusListener>();
	/**
	 * Set while a mid-flight backend swap is running so concurrent request
	 * failures can't each start their own teardown of the same backend.
	 */
	private switchingBackend: Promise<string> | null = null;

	private constructor() {
		// A registered backend that leaves the registry (its plugin was switched
		// off) cannot answer any more: let go of its model instead of holding a
		// backend whose other end is gone. The saved choice stays; the next load
		// finds the backend missing and loads the default (_initializeWithFallback).
		onLLMBackendsChanged(() => {
			if (BrowserLLMEngine.instance !== this) return;
			if (this._status !== "ready" && this._status !== "loading") return;
			if (this.backend && BrowserLLMEngine.isUnregisteredPlugin(this.backend.name)) this.dispose();
		});
	}

	/**
	 * The in-browser backends run in the isolated AI window while it is
	 * connected (lib/browser-ai/ai-window.ts): same engine, same ledger, but
	 * wllama gets threads and memory is measured. The GPU box is remote anyway.
	 */
	private static defaultBackendFactory(backendId: LLMBackendRef): LLMBackend {
		// A backend registered from outside is its own runtime: none of the
		// stand-ins below (Claude's plan, the desktop server, the AI window) wrap it.
		if (BrowserLLMEngine.isRegisteredPlugin(backendId)) return createLLMBackend(backendId);
		// From here the id is a built-in one (or a stray string, which is treated as it always was).
		// Not on the seam yet: which stand-in wraps which built-in is decided here by id,
		// keep in step with BUILTIN_LLM_BACKEND_IDS in backends/registry.ts.
		const id = backendId as LLMBackendId;
		// In the desktop app a GGUF model runs in the app's own llama-server
		// (all cores, the graphics chip), with wllama in the tab behind it.
		// In the Claude artifact nothing can be downloaded: Claude answers, on the person's own plan.
		if (id !== "remote" && claudePlan()) return new ClaudePlanBackend(id);
		if (id === "wllama" && desktopLlm()) return new DesktopLlamaBackend();
		// On a person's own machine with no graphics card, that machine's llama-server, the same way.
		if (id === "wllama" && machineLlama()) return new MachineLlamaBackend();
		if (id !== "remote" && isAiWindowConnected()) return new AiWindowBackend(id);
		// The registry (backends/registry.ts) holds the three built-ins; an id
		// nothing registered loads WebLLM, as the old three-way choice did.
		return createLLMBackend(getLLMBackend(id) ? id : "webllm");
	}

	/** An `owner/name` backend the registry holds. A stray string is not one: it loads as it always did. */
	private static isRegisteredPlugin(backendId: LLMBackendRef): boolean {
		return !isBuiltinLLMBackendId(backendId) && !!getLLMBackend(backendId);
	}

	/**
	 * An `owner/name` id nothing is registered under: a choice saved for a
	 * backend whose plugin is off now.
	 */
	private static isUnregisteredPlugin(backendId: LLMBackendRef): boolean {
		return !isBuiltinLLMBackendId(backendId) && isPluginLLMBackendId(backendId) && !getLLMBackend(backendId);
	}

	private static backendFactory = (backendId: LLMBackendRef): LLMBackend =>
		BrowserLLMEngine.defaultBackendFactory(backendId);

	/**
	 * Whether a model other than the one asked for may load: the fallbacks below
	 * swap in another model, which is another download. llm-session.ts installs
	 * the download rule (download-consent.ts); without it every fallback may run.
	 */
	private static downloadGuard: ((backendId: LLMBackendId, modelId: string) => Promise<boolean>) | null = null;

	static setDownloadGuard(guard: ((backendId: LLMBackendId, modelId: string) => Promise<boolean>) | null): void {
		BrowserLLMEngine.downloadGuard = guard;
	}

	private static async mayLoad(backendId: LLMBackendId, modelId: string): Promise<boolean> {
		const guard = BrowserLLMEngine.downloadGuard;
		if (!guard) return true;
		try {
			return await guard(backendId, modelId);
		} catch {
			return false;
		}
	}

	/** Tests swap in fake backends; `null` restores the real ones. */
	static _setBackendFactoryForTests(factory: ((backendId: LLMBackendRef) => LLMBackend) | null): void {
		BrowserLLMEngine.backendFactory = factory ?? ((backendId) => BrowserLLMEngine.defaultBackendFactory(backendId));
	}

	/** Tests start from a fresh singleton. */
	static _resetForTests(): void {
		BrowserLLMEngine.instance = null;
	}

	/** Get the singleton instance. */
	static getInstance(): BrowserLLMEngine {
		if (!BrowserLLMEngine.instance) {
			BrowserLLMEngine.instance = new BrowserLLMEngine();
		}
		return BrowserLLMEngine.instance;
	}

	// ── Public API ─────────────────────────────────────────────────────────

	get status(): LLMStatus { return this._status; }
	get modelId(): string { return this._modelId; }
	/**
	 * The backend in use. With a registered backend selected this holds its
	 * `owner/name` (the same value as `backendRef`); the type stays the built-in
	 * ids because the callers that still read it (the AI window's messages, the
	 * worker) hold built-ins only. Read `backendRef` wherever a registered
	 * backend can be loaded.
	 */
	get backendId(): LLMBackendId { return this._backendId as LLMBackendId; }
	/** The backend in use: a built-in id, or the `owner/name` of a registered one (backends/registry.ts). */
	get backendRef(): LLMBackendRef { return this._backendId; }
	get error(): string | null { return this._error; }
	get customGgufUrl(): string | null { return this._customGgufUrl; }
	/** The task category the engine is currently serving (null = manual/legacy). */
	get activeTaskCategory(): TaskCategory | null { return this._activeTaskCategory; }

	/**
	 * Short, human-readable note when the engine had to self-heal at load time —
	 * e.g. it fell back from wllama to WebLLM, or swapped an f16 model to f32 for
	 * a GPU without `shader-f16`. Null when the requested config loaded as-is.
	 */
	get notice(): string | null { return this._notice; }

	/** Active model's context window size in tokens. Falls back to 4096 for unknown models. */
	get contextSize(): number {
		// A registered backend's model is its own, even when its id is also a catalog id.
		if (!isBuiltinLLMBackendId(this._backendId)) {
			const declared = getRegisteredLLMModel(this._backendId, this._modelId)?.contextTokens;
			if (declared) return declared;
			if (getLLMBackend(this._backendId)) return 4096;
		}
		const entry = getModelById(this._modelId);
		return entry?.contextSize ?? 4096;
	}

	/** Check if WebGPU is available in this browser. */
	async isWebGPUAvailable(): Promise<boolean> {
		if (typeof navigator === "undefined") return false;
		if (!("gpu" in navigator)) return false;
		try {
			const adapter = await (
				navigator as unknown as {
					gpu: { requestAdapter: () => Promise<unknown | null> };
				}
			).gpu.requestAdapter();
			return adapter != null;
		} catch {
			return false;
		}
	}

	/** wllama runs on CPU via WASM (SIMD) — it does NOT need WebGPU. */
	private isWasmAvailable(): boolean {
		return typeof WebAssembly !== "undefined";
	}

	/**
	 * Detect mobile devices (phones/tablets). Mobile GPUs — especially inside an
	 * iframe webview — crash the renderer under WebGPU LLM workloads, which mobile
	 * Safari recovers from by silently reloading the page (wiping the in-memory
	 * model). So on mobile we keep everything on the CPU/WASM (wllama) path and
	 * never use the WebGPU-only WebLLM backend. Desktop is unaffected.
	 */
	private isMobileDevice(): boolean {
		if (typeof navigator === "undefined") return false;
		const ua = navigator.userAgent || "";
		if (/Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(ua)) return true;
		// iPadOS 13+ reports a desktop UA but exposes touch points.
		const maxTouch = (navigator as unknown as { maxTouchPoints?: number }).maxTouchPoints ?? 0;
		if (/Macintosh/i.test(ua) && maxTouch > 1) return true;
		return false;
	}

	/**
	 * Whether a given backend can run in this environment.
	 * - wllama: CPU WASM, available on essentially any modern browser.
	 * - webllm: requires WebGPU, and is disabled on mobile because running it
	 *   (main-thread WebGPU) crashes/reloads phones. Forcing it unsupported here
	 *   makes both the up-front swap and the fallback guard route mobile to
	 *   wllama-CPU instead.
	 */
	private async isBackendSupported(backendId: LLMBackendRef): Promise<boolean> {
		// A registered backend is its own runtime (a server, another engine): what
		// it needs is not WebGPU or WASM to this code. It says so by failing to
		// initialize, and the load falls back as it does for any backend.
		if (BrowserLLMEngine.isRegisteredPlugin(backendId)) return true;
		if (backendId === "wllama") return this.isWasmAvailable();
		if (backendId === "remote") return isRemoteLlmReady();
		if (this.isMobileDevice()) return false;
		return await this.isWebGPUAvailable();
	}

	/**
	 * Set the backend and model to use.
	 * If the engine is already loaded with a different config, it will be disposed.
	 * `backendId` is a built-in id or the `owner/name` of a registered backend
	 * (backends/registry.ts); the model id means whatever that backend takes.
	 */
	setBackendAndModel(
		backendId: LLMBackendRef,
		modelId: string,
		customGgufUrl?: string | null,
	): void {
		const changed =
			this._backendId !== backendId ||
			this._modelId !== modelId ||
			this._customGgufUrl !== (customGgufUrl ?? null);

		if (!changed && this._status === "ready") return;

		this._backendId = backendId;
		this._modelId = modelId;
		this._customGgufUrl = customGgufUrl ?? null;

		if (this._status === "ready" && changed) {
			this.dispose();
		} else if (this._status === "loading" && changed) {
			// The load in flight is for the old model. `initialize` notices the
			// generation moved, disposes that backend when it lands, and loads this one.
			this.loadGeneration++;
		}
	}

	/**
	 * Use the copy of the model another tab of this browser holds
	 * (lib/browser-ai/shared-models/): `backend` is a proxy and nothing loads
	 * here. Only the model manager calls this, on an unloaded engine.
	 */
	attachSharedBackend(
		backend: LLMBackend,
		backendId: LLMBackendRef,
		modelId: string,
		customGgufUrl: string | null,
	): void {
		this.loadGeneration++;
		if (this.backend && this.backend !== backend) this.backend.dispose().catch(() => {});
		this.backend = backend;
		this._backendId = backendId;
		this._modelId = modelId;
		this._customGgufUrl = customGgufUrl;
		this._error = null;
		this._notice = backend.notice ?? null;
		this.setStatus("ready");
	}

	/** True while completions go to another tab's copy. */
	get usesSharedBackend(): boolean {
		return (this.backend as { shared?: unknown } | null)?.shared === true;
	}

	/** The task category this load serves. Set by lib/browser-ai/llm-session.ts. */
	setActiveTaskCategory(category: TaskCategory | null): void {
		this._activeTaskCategory = category;
	}

	/** Legacy setter for backward compat. */
	setModel(modelId: string): void {
		const entry = getModelById(modelId);
		if (entry) {
			this.setBackendAndModel(entry.backend, modelId);
		} else {
			// Assume it's a custom GGUF URL or legacy MLC ID
			if (modelId.endsWith("-MLC")) {
				this.setBackendAndModel("webllm", modelId);
			} else {
				this.setBackendAndModel("wllama", modelId, modelId.startsWith("https://") ? modelId : undefined);
			}
		}
	}

	/**
	 * Initialize the LLM engine. Downloads the model on first run,
	 * subsequent loads use the browser cache.
	 *
	 * If the selected backend fails, automatically tries the fallback.
	 */
	async initialize(onProgress?: ProgressCallback): Promise<void> {
		if (this._status === "ready") return;
		if (this.initPromise) return this.initPromise;

		// The promise is set before the first await, so two callers in the same
		// tick share one load instead of each starting a backend.
		this.initPromise = (async () => {
			if (this._backendId !== "remote" && !BrowserLLMEngine.isRegisteredPlugin(this._backendId)) {
				// Gate per-backend, not globally: wllama runs on CPU (WASM) and must work
				// without WebGPU (e.g. iOS < 18, older Android). Only require WebGPU when
				// neither backend can run — wllama with WASM keeps the feature alive on
				// CPU-only devices. The fallback chain in _initializeWithFallback handles
				// swapping a WebGPU-only selection (webllm) to wllama-CPU at load time.
				const wasmOk = this.isWasmAvailable();
				const webgpuOk = await this.isWebGPUAvailable();
				this._webgpuAvailable = webgpuOk;
				if (!wasmOk && !webgpuOk) {
					this.setStatus("unsupported");
					this._error =
						"This browser can't run in-browser AI (no WebAssembly or WebGPU).";
					throw new Error(this._error);
				}
			}
			for (;;) {
				const gen = this.loadGeneration;
				try {
					await this._initializeWithFallback(onProgress, gen);
				} catch (err) {
					// A stale load's failure says nothing about the model wanted now.
					if (gen === this.loadGeneration) throw err;
				}
				if (gen === this.loadGeneration) return;
				// dispose() during the load means "stop", not "load the next one".
				if (this._status === "unloaded") {
					throw new Error("The model was unloaded while it was loading.");
				}
			}
		})();
		try {
			await this.initPromise;
		} finally {
			this.initPromise = null;
		}
	}

	/**
	 * Ensure the correct model for a task category is loaded.
	 *
	 * If the needed model is already active → no-op (fast path).
	 * If a different model is loaded → dispose + load the correct one.
	 * Handles fallback chain on load failure.
	 *
	 * This is the preferred entry point for all task consumers — they declare
	 * their category and the engine handles model selection, loading, and
	 * fallback automatically.
	 */
	/**
	 * @deprecated Use `acquireLlm` / `withLlm` from lib/browser-ai/llm-session.ts,
	 * which hold a lease for the duration of the work so a concurrent request
	 * cannot swap the model out from under a running generation. This loads
	 * through the same path and releases the lease at once.
	 */
	async ensureModelForTask(
		category: TaskCategory,
		onProgress?: ProgressCallback,
	): Promise<void> {
		const { acquireLlm } = await import("../browser-ai/llm-session");
		const lease = await acquireLlm({
			task: category,
			reason: `ensureModelForTask:${category}`,
			priority: "interactive",
			onProgress,
		});
		lease.release();
	}

	/**
	 * Run a chat completion. The engine must be initialized first.
	 */
	async complete(
		prompt: string,
		options?: CompletionOptions,
	): Promise<string> {
		// The job this page's model is forced for was cancelled: no further prompt of its runs.
		const forced = this._activeTaskCategory ? workerTaskModelOverrides.get(this._activeTaskCategory) : undefined;
		const stop = options?.signal ?? forced?.signal;
		if (stop) options = { ...options, signal: stop };
		if (forced?.onWork && !options?.onWork) options = { ...options, onWork: forced.onWork };
		try {
			const answer = await this._answer(prompt, options);
			forced?.onAnswer?.("answered");
			return answer;
		} catch (err) {
			if (!stop?.aborted) forced?.onAnswer?.(isBackendDeadError(err instanceof Error ? err.message : String(err)) ? "gone" : "failed");
			throw err;
		}
	}

	private async _answer(prompt: string, options?: CompletionOptions): Promise<string> {
		if (this._status !== "ready" || !this.backend) {
			throw new Error("LLM engine not ready. Call initialize() first.");
		}

		const backendAtRequest = this._backendId;
		const backendObj = this.backend;

		try {
			return await backendObj.complete(prompt, options);
		} catch (err) {
			if (options?.signal?.aborted) throw err;
			// Another tab's copy: that tab heals its own backend, and the proxy
			// re-routes when the tab is gone. A swap here would load a second copy.
			if ((backendObj as { shared?: unknown }).shared === true) throw err;
			// A registered backend's failure is its own, in its own words. Nothing
			// here reads those words to reload it or to swap in another model: the
			// person picked this backend, and only they change it.
			if (!isBuiltinLLMBackendId(backendObj.name)) throw err;
			// If inference crashes, check if it's a recoverable error
			console.error(`[LLM Engine] ${this._backendId} inference failed:`, err);

			const errMsg = err instanceof Error ? err.message : String(err);

			// Per-request failures (context overflow, an empty completion queue, a
			// prompt the model choked on) do NOT mean the backend is broken. Swapping
			// backends here would dispose a perfectly good worker — and when a caller
			// fans out several requests, every failure would race to tear down the
			// same worker. Re-throw and let the caller decide (skip/retry the item).
			// The GPU device went: load the same model on a fresh one and ask once more.
			if (isGpuLostError(errMsg) && this._backendId === backendAtRequest) {
				console.warn("[LLM Engine] the GPU device was lost; reloading the model and asking again", err);
				this.dispose();
				await this.initialize();
				if (this._status !== "ready" || !this.backend) throw err;
				return await this.backend.complete(prompt, options);
			}

			if (!isBackendDeadError(errMsg)) {
				throw err;
			}

			// The backend itself is gone (worker terminated, model unloaded) — a swap
			// is the only way forward. Coalesce concurrent attempts onto one swap.
			// The swap is another model: only one that is downloaded or agreed to.
			const fallbackModel = getFallbackModel(this._modelId);
			if (
				fallbackModel &&
				fallbackModel.backend !== this._backendId &&
				(await BrowserLLMEngine.mayLoad(fallbackModel.backend, fallbackModel.id))
			) {
				try {
					if (this.switchingBackend) {
						// Another caller is already swapping — ride along.
						await this.switchingBackend;
					} else if (this._backendId !== backendAtRequest) {
						// A swap already completed while this request was in flight. The
						// current backend is healthy; retrying on it is enough. Starting
						// another swap here would bounce straight back to the dead one.
					} else {
						console.warn(`[LLM Engine] Attempting fallback to ${fallbackModel.backend}…`);
						this.switchingBackend = this._switchToBackend(
							fallbackModel.backend,
							fallbackModel.id,
							undefined,
							this.loadGeneration,
						)
							.then(() => {
								// Update stored IDs so we stay on the fallback for future calls
								this._backendId = fallbackModel.backend;
								this._modelId = fallbackModel.id;
								this._customGgufUrl = null;
								return fallbackModel.backend;
							})
							.finally(() => {
								this.switchingBackend = null;
							});
						await this.switchingBackend;
					}
					if (this._status !== "ready" || !this.backend) {
						throw err;
					}
					return await this.backend.complete(prompt, options);
				} catch (fallbackErr) {
					console.error("[LLM Engine] Fallback also failed:", fallbackErr);
					// Restore ready status if possible so subsequent calls can retry
					if (this.backend) {
						this.setStatus("ready");
					} else {
						this.setStatus("error");
						this._error = errMsg;
					}
				}
			}

			throw err;
		}
	}

	/** Subscribe to status changes. Returns unsubscribe function. */
	subscribe(listener: StatusListener): () => void {
		this.listeners.add(listener);
		listener(this._status);
		return () => this.listeners.delete(listener);
	}

	/** Release the engine and free GPU memory. */
	dispose(): void {
		this.loadGeneration++;
		if (this.backend) {
			this.backend.dispose().catch(() => {});
			this.backend = null;
		}
		this.setStatus("unloaded");
		this._error = null;
		this._notice = null;
	}

	// ── Internals ──────────────────────────────────────────────────────────

	private async _initializeWithFallback(
		onProgress: ProgressCallback | undefined,
		gen: number,
	): Promise<void> {
		const fresh = () => gen === this.loadGeneration;
		// Remember what the user actually asked for so we can describe any
		// self-healing (fallback / variant swap) afterwards.
		this._requestedBackendId = this._backendId;
		this._requestedModelId = this._modelId;
		this._notice = null;

		// Remote Qwen on the Salad worker, and SVG anywhere, must not fall through
		// to an in-Chrome backend: that was the 40% SVG "Drawing…" hang.
		const remoteOnly =
			this._backendId === "remote" &&
			(isSaladWorkerPage() || this._activeTaskCategory === "svgGraphics");

		// A choice saved for a registered backend that is gone (its plugin was
		// switched off): load the default model instead, and say so in the notice,
		// as for any other switch. Never the other way round: nothing below, and
		// nothing in the catalog it reads, swaps a built-in for a registered backend.
		if (BrowserLLMEngine.isUnregisteredPlugin(this._backendId)) {
			if (!(await BrowserLLMEngine.mayLoad(DEFAULT_BACKEND, DEFAULT_MODEL_ID))) {
				this._error = `The AI model "${this._modelId}" is not available: the plugin that offers it is switched off. Pick another model.`;
				this.setStatus("error");
				throw new Error(this._error);
			}
			if (!fresh()) return;
			console.warn(`[LLM Engine] ${this._backendId} is not registered — using ${DEFAULT_BACKEND} / ${DEFAULT_MODEL_ID}…`);
			this._backendId = DEFAULT_BACKEND;
			this._modelId = DEFAULT_MODEL_ID;
			this._customGgufUrl = null;
		}

		// If the selected backend can't run here (e.g. webllm selected but no
		// WebGPU), switch to a supported fallback up front so we don't pay a
		// guaranteed failure first. We keep _requestedBackendId/_requestedModelId
		// as captured above, so _buildNotice still reports the switch. Failures
		// are handled by the shared try/catch below.
		const primarySupported = await this.isBackendSupported(this._backendId);
		if (!remoteOnly && !primarySupported) {
			const fb = getFallbackModel(this._modelId);
			if (
				fb &&
				fb.backend !== this._backendId &&
				(await this.isBackendSupported(fb.backend)) &&
				(await BrowserLLMEngine.mayLoad(fb.backend, fb.id))
			) {
				console.warn(
					`[LLM Engine] ${this._backendId} unsupported here — using ${fb.backend} / ${fb.id}…`,
				);
				this._backendId = fb.backend;
				this._modelId = fb.id;
			}
		}

		// Try primary backend
		try {
			await this._switchToBackend(this._backendId, this._modelId, onProgress, gen);
			if (fresh()) this._notice = this._buildNotice();
			return;
		} catch (primaryErr) {
			if (!fresh()) throw primaryErr;
			console.error(`[LLM Engine] Primary backend (${this._backendId}) failed:`, primaryErr);

			if (remoteOnly) {
				this._error = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
				this.setStatus("error");
				throw primaryErr;
			}

			// Try fallback (only if it can actually run here, and is downloaded or agreed to)
			const fallbackModel = getFallbackModel(this._modelId);
			if (
				fallbackModel &&
				fallbackModel.backend !== this._backendId &&
				(await this.isBackendSupported(fallbackModel.backend)) &&
				(await BrowserLLMEngine.mayLoad(fallbackModel.backend, fallbackModel.id))
			) {
				console.warn(`[LLM Engine] Falling back to ${fallbackModel.backend} / ${fallbackModel.id}…`);
				onProgress?.(0, `Falling back to ${fallbackModel.label}…`);

				try {
					await this._switchToBackend(fallbackModel.backend, fallbackModel.id, onProgress, gen);
					if (!fresh()) return;
					// Update stored IDs to reflect the fallback
					this._backendId = fallbackModel.backend;
					this._modelId = fallbackModel.id;
					this._notice = this._buildNotice();
					return;
				} catch (fallbackErr) {
					if (!fresh()) throw fallbackErr;
					console.error("[LLM Engine] Fallback also failed:", fallbackErr);
					// Both backends failed — surface a combined message naming both
					// failures so users see the real blocker, not just the primary.
					const primaryMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
					const fallbackMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
					this._error =
						`Both LLM backends failed. ` +
						`${this._requestedBackendId} (${this._requestedModelId}): ${primaryMsg} | ` +
						`${fallbackModel.backend} (${fallbackModel.id}): ${fallbackMsg}`;
					this.setStatus("error");
					throw new Error(this._error);
				}
			}

			// No usable fallback — surface the primary error.
			this._error = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
			this.setStatus("error");
			throw primaryErr;
		}
	}

	/**
	 * Build a short note describing any self-healing that happened at load time,
	 * comparing what the user requested against what actually loaded (backend
	 * fallback and/or a backend-reported variant swap like f16 -> f32).
	 */
	private _buildNotice(): string | null {
		const parts: string[] = [];

		if (this._backendId !== this._requestedBackendId) {
			const requestedLabel = getModelById(this._requestedModelId)?.label ?? this._requestedModelId;
			const activeLabel = getModelById(this._modelId)?.label ?? this._modelId;
			parts.push(
				`Switched from ${requestedLabel} to ${activeLabel} (${this._backendId}) for compatibility.`,
			);
		}

		// Backend-reported note (e.g. WebLLM f16 -> f32 variant swap).
		const backendNotice = this.backend?.notice ?? null;
		if (backendNotice) parts.push(backendNotice);

		// wllama running without WebGPU = CPU inference, which is noticeably
		// slower. Let the user know so slow generation isn't mistaken for a hang.
		// On mobile we deliberately force CPU (see isMobileDevice / wllama-backend)
		// even when a GPU adapter exists, so surface the note there too.
		const wllamaOnCpu =
			this._backendId === "wllama" &&
			(this._webgpuAvailable === false || this.isMobileDevice());
		if (wllamaOnCpu) {
			parts.push("Running on CPU (no WebGPU) — generation will be slower.");
		}

		return parts.length > 0 ? parts.join(" ") : null;
	}

	private async _switchToBackend(
		backendId: LLMBackendRef,
		modelId: string,
		onProgress: ProgressCallback | undefined,
		gen: number,
	): Promise<void> {
		// Clean up old backend
		if (this.backend) {
			await this.backend.dispose().catch(() => {});
			this.backend = null;
		}

		this.setStatus("loading");
		this._error = null;

		// Resolve effective model ID (might be a custom GGUF URL)
		const effectiveModelId =
			this._customGgufUrl && backendId === "wllama"
				? this._customGgufUrl
				: modelId;

		// Create backend
		const backend = BrowserLLMEngine.backendFactory(backendId);
		this.backend = backend;

		await backend.initialize(effectiveModelId, onProgress);
		if (gen !== this.loadGeneration) {
			// Someone asked for a different model (or an unload) while this one was
			// loading. It is the wrong model now: free it and leave `initialize` to
			// load the current request.
			await backend.dispose().catch(() => {});
			if (this.backend === backend) this.backend = null;
			return;
		}
		this.setStatus("ready");
	}

	private setStatus(status: LLMStatus): void {
		this._status = status;
		for (const listener of this.listeners) {
			try { listener(status); } catch { /* */ }
		}
	}
}
