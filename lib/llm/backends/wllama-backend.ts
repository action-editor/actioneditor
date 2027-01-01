/**
 * wllama-backend.ts — llama.cpp WebGPU backend via @wllama/wllama.
 *
 * Runs ALL inference inside a dedicated Web Worker (public/wllama/llm-worker.js)
 * so the main thread never blocks. The UI stays responsive during generation.
 *
 * Key advantages over WebLLM:
 * - Inference runs in a Web Worker (never blocks UI thread)
 * - Supports any GGUF model from HuggingFace
 * - Custom WGSL shaders for WebGPU — faster prefill & decode
 * - Automatic model caching in browser
 *
 * All processing is 100% local in the browser.
 */

import { createAnswerWatch, isGpuLostError, ModelGoneError, modelGoneMessage, type ModelRunsOn } from "./answer-stall";
import { createStallWatch, describeLoadError, loadStallMessage } from "./load-stall";
import type { LLMBackend, ProgressCallback, CompletionOptions } from "./types";
import { getModelById, type ModelEntry, needsGraphicsCard, wllamaCpuNeedsSmallMemory } from "./model-catalog";
import { absoluteAssetUrl, assetUrl, versionedAsset } from "../../storage/asset-url";
import { threadsFor } from "../../browser-ai/ai-window-protocol";
import { isWebGpuUsable, wasmMemory64Supported } from "../../browser-ai/device-probe";

/** Auto-incrementing request ID for matching Worker responses. */
let nextRequestId = 1;

/** How often a model that owes something is looked at. */
const LOOK_EVERY_MS = 5_000;

const UNLOADED = "The model was unloaded while it was loading.";

/** What the worker is told to load, kept for the day it has to load it again. */
interface LoadOrder {
	modelId: string;
	entry: ModelEntry | undefined;
	message: Record<string, unknown>;
	runsOn: ModelRunsOn;
}

/**
 * wllama's WebGPU build is compiled against JSPI (`WebAssembly.Suspending`)
 * and Memory64. A browser with a WebGPU adapter but without either still runs
 * the model, but through wllama's compat build on the CPU. Probe both so the
 * tier picker can say "CPU, slower" up front instead of after a 3 GB download.
 */
export function wllamaGpuWasmSupported(): boolean {
	if (typeof WebAssembly === "undefined") return false;
	const wasm = WebAssembly as unknown as { Suspending?: unknown };
	if (typeof wasm.Suspending !== "function") return false;
	return wasmMemory64Supported();
}

let persistAsked: Promise<boolean> | null = null;

/** navigator.storage.persist() once per page, never throwing; false where it is not offered. */
export function requestPersistentStorage(): Promise<boolean> {
	if (persistAsked) return persistAsked;
	persistAsked = (async () => {
		try {
			const storage = typeof navigator !== "undefined" ? navigator.storage : undefined;
			if (!storage || typeof storage.persist !== "function") return false;
			if (typeof storage.persisted === "function" && (await storage.persisted())) return true;
			return await storage.persist();
		} catch {
			return false;
		}
	})();
	return persistAsked;
}

export class WllamaBackend implements LLMBackend {
	readonly name = "wllama" as const;
	private worker: Worker | null = null;
	/** The model this backend answers with, set once it has loaded. It outlives the worker: a model that stopped answering is loaded again. */
	private order: LoadOrder | null = null;
	/** A load under way: `end` settles it when the worker is taken from under it. */
	private loading: { done: Promise<void>; end: (err: Error) => void } | null = null;
	/** Counts the unloads: a load that sees it move before its worker is up goes no further. */
	private unloads = 0;
	/**
	 * Rejectors for in-flight completions, in the order the worker takes them.
	 * Terminating the worker would otherwise leave their promises pending
	 * forever, silently stalling callers (e.g. the clip-detection chunk loop)
	 * instead of surfacing an error.
	 */
	private pending = new Map<number, (err: Error) => void>();
	/** Looks after the worker while any of them is open. */
	private watch: { timer: ReturnType<typeof setInterval>; follow: ReturnType<typeof createAnswerWatch> } | null = null;

	/** Set at load when the model runs on the CPU although a GPU adapter exists. */
	notice: string | null = null;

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

	/**
	 * Detect mobile devices (phones/tablets). On mobile we deliberately avoid
	 * WebGPU layer offload: even when `requestAdapter()` succeeds (iOS 18+
	 * Safari, most Android Chrome), llama.cpp-WASM GPU offload on mobile GPUs —
	 * especially inside an iframe webview — frequently crashes the GPU/WebContent
	 * process the instant the model finishes loading. Safari reacts by silently
	 * reloading the page, which wipes the in-memory model. CPU/WASM inference is
	 * slower but reliable, so we force it on mobile.
	 */
	private isMobile(): boolean {
		if (typeof navigator === "undefined") return false;
		const ua = navigator.userAgent || "";
		if (/Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(ua)) return true;
		// iPadOS 13+ reports a desktop UA but exposes touch points.
		const maxTouch = (navigator as unknown as { maxTouchPoints?: number }).maxTouchPoints ?? 0;
		if (/Macintosh/i.test(ua) && maxTouch > 1) return true;
		return false;
	}

	async initialize(
		modelId: string,
		onProgress?: ProgressCallback,
		/** Stops the load: the worker (and the download inside it) is ended. */
		signal?: AbortSignal,
	): Promise<void> {
		// If already loaded with same model, skip
		if (this.worker && this.order?.modelId === modelId) return;

		// Clean up previous worker
		const unloads = this.unloads + 1;
		await this.dispose();

		onProgress?.(0, "Starting inference worker…");

		// The weights live in OPFS (the worker's wllama cache). A best-effort
		// origin is the first one Chrome evicts under disk pressure, which threw
		// away the 2.6 GB picture model between checks; ask for persistent
		// storage (only a window can) before the worker writes it.
		void requestPersistentStorage();

		// Resolve model URL
		const modelEntry = getModelById(modelId);
		let ggufUrl: string;

		if (modelEntry?.ggufUrl) {
			ggufUrl = modelEntry.ggufUrl;
		} else if (modelId.startsWith("https://")) {
			ggufUrl = modelId;
		} else {
			throw new Error(`Unknown model ID: ${modelId}. Provide a GGUF URL or use a cataloged model.`);
		}

		// Determine WebGPU availability for n_gpu_layers. On mobile we force
		// CPU-only (n_gpu_layers = 0): mobile GPU offload via llama.cpp-WASM
		// routinely crashes the renderer at load completion, causing the page to
		// reload and the model to appear "not loaded" (see isMobile()).
		const isMobile = this.isMobile();
		const gpuAdapter = !isMobile && (await this.isWebGPUAvailable());
		// The GPU build only loads with JSPI + Memory64; wllama otherwise swaps in
		// its CPU build on its own. Say so rather than letting a slow run look
		// like a hang, and keep n_gpu_layers honest.
		const hasWebGPU = gpuAdapter && wllamaGpuWasmSupported();
		// Said before the download: it was picked where there was a card, or by an AI app.
		if (!hasWebGPU && modelEntry && needsGraphicsCard(modelEntry)) {
			throw new Error(`${modelEntry.label} is too large to run without a graphics card, and this browser cannot use one. Choose a smaller model.`);
		}
		this.notice =
			gpuAdapter && !hasWebGPU
				? "Running on CPU: this browser has WebGPU but not the JSPI/Memory64 WebAssembly features the GPU build needs. Chrome or Edge 129+ runs it on the GPU."
				: null;
		// The KV cache grows with n_ctx and is a primary driver of memory use.
		// Cap the context window on mobile to keep the footprint well under the
		// renderer's memory limit (a big contributor to the load-completion crash
		// that reloads the page). Desktop keeps the model's full context window.
		const MOBILE_MAX_CTX = 1024;
		const modelCtx = modelEntry?.contextSize ?? 4096;
		const contextSize = isMobile ? Math.min(modelCtx, MOBILE_MAX_CTX) : modelCtx;

		// On mobile (esp. iOS WKWebViews, which have a low per-process
		// memory ceiling) the peak WASM allocation at load completion — model
		// weights + KV cache + compute buffers — can trip an iOS memory jettison
		// that silently reloads the page. Shrink the non-weight memory: smaller
		// batch buffers, quantized (q8_0) KV cache (~half the size of f16), and a
		// single thread. Desktop keeps wllama's defaults for full throughput.
		// Threads: a phone stays on one; an isolated realm (the AI window) gets
		// one per core up to eight; the embed has no SharedArrayBuffer, so wllama
		// keeps its single-threaded default there (threadsFor returns null).
		const threads = threadsFor({
			cores: typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 4 : 4,
			isolated: (globalThis as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated === true,
			isMobile,
		});
		// A 3B+ model on the CPU fits the 4 GiB WebAssembly heap only with these too.
		const smallMemory = isMobile || (!hasWebGPU && wllamaCpuNeedsSmallMemory(modelId));
		const mobileMemoryConfig = {
			...(smallMemory
				? {
						n_batch: 256,
						n_ubatch: 256,
						cache_type_k: "q8_0",
						cache_type_v: "q8_0",
					}
				: {}),
			...(threads !== null ? { n_threads: threads } : {}),
		};

		const origin = typeof window !== "undefined" ? window.location.origin : self.location.origin;
		// Vendored by scripts/sync-extension-assets.mjs. Same origin, so the CPU
		// fallback never reaches for jsdelivr.
		const compat = {
			worker: absoluteAssetUrl("/wllama/compat/wllama.js", origin),
			wasm: absoluteAssetUrl("/wllama/compat/wllama.wasm", origin),
		};
		const order: LoadOrder = {
			modelId,
			entry: modelEntry,
			runsOn: !hasWebGPU ? "processor" : (await isWebGpuUsable()) ? "chip" : "software-chip",
			message: {
				type: "init",
				wasmPath: assetUrl("/wllama/wllama.wasm"),
				modelUrl: ggufUrl,
				// A vision model's projector: the catalog entry names it.
				...(modelEntry?.mmprojUrl ? { mmprojUrl: modelEntry.mmprojUrl } : {}),
				config: {
					n_ctx: contextSize,
					n_gpu_layers: hasWebGPU ? 99 : 0,
					// llama.cpp's WebGPU code gives up when one piece of a prompt takes
					// over 30 seconds to read. In pieces of 512 tokens any long prompt broke
					// a model read at under 17 tokens a second; in pieces of 128 it is under
					// 5, for 3 to 7% of the speed. Measured on text only: a picture model
					// reads its pictures in the same pieces and keeps the default.
					...(hasWebGPU && !modelEntry?.mmprojUrl ? { n_batch: 128 } : {}),
					compat,
					...mobileMemoryConfig,
				},
			},
		};
		if (unloads !== this.unloads) throw new Error(UNLOADED);
		for (let tries = 0; ; ) {
			try {
				await this.load(order, onProgress, signal);
				break;
			} catch (err) {
				// Its files are here and it stood still while it started: once more, as for a question.
				if (!(err instanceof ModelGoneError) || signal?.aborted) throw err;
				if (++tries === 2) throw new Error(modelGoneMessage(modelEntry?.label, null));
			}
		}
		this.order = order;
	}

	/** Start a worker and load the model in it. */
	private load(order: LoadOrder, onProgress?: ProgressCallback, signal?: AbortSignal): Promise<void> {
		const modelEntry = order.entry;
		// Spawn the Worker.
		// IMPORTANT: We construct the URL dynamically to prevent a bundler
		// from transforming `new Worker(...)` into code that accesses
		// `document.baseURI` — which crashes in iframe contexts with
		// "document is not defined".
		const origin = typeof window !== "undefined" ? window.location.origin : self.location.origin;
		let worker: Worker;
		// The worker script is always this app's own file (a browser refuses a
		// worker from another origin), and so is the wllama module it loads. With an
		// asset origin set, both wasm builds come from there.
		const workerUrl = new URL(versionedAsset("/wllama/llm-worker.js"), origin).href;
		try {
			worker = new Worker(/* webpackIgnore: true */ workerUrl, { type: "module" });
		} catch (workerErr) {
			console.warn("[wllama] Direct Worker construction failed, trying Blob fallback:", workerErr);
			// Fallback: some environments (strict CSP, embedding iframes) block direct
			// Worker construction. Create a thin Blob-URL worker that imports the real script.
			const blob = new Blob(
				[`import "${workerUrl}";`],
				{ type: "application/javascript" },
			);
			worker = new Worker(URL.createObjectURL(blob), { type: "module" });
		}
		this.worker = worker;
		// Whatever it says, it lives. Heard for every question in it, one that was cancelled included.
		worker.addEventListener("message", (e: MessageEvent) => {
			if (this.worker !== worker) return;
			if (e.data.type === "pulse") this.watch?.follow.pulse(e.data.calculating === true);
			else this.watch?.follow.step();
		});

		// Wait for init to complete
		let over = false;
		let end: (err: Error) => void = () => {};
		const done = new Promise<void>((resolve, reject) => {
			// A download into a full disk neither finishes nor fails: the worker
			// goes quiet. A load with no progress for LOAD_STALL_MS is ended here
			// with the reason, so nothing sits on "loading" for good. After the
			// download the model is started, which can stand still like an answer.
			const watch = createStallWatch(Date.now());
			const starting = createAnswerWatch(order.runsOn, Date.now());
			// Over, one way or the other. A stop ends the load alone: the job that brought the model in
			// can be cancelled long after, with the model in use by others.
			const settle = () => {
				over = true;
				this.loading = null;
				clearInterval(watchTimer);
				signal?.removeEventListener("abort", onAbort);
				worker.removeEventListener("message", handler);
				worker.removeEventListener("error", errorHandler);
			};
			end = (err) => {
				settle();
				reject(err);
			};
			const watchTimer = setInterval(() => {
				const now = Date.now();
				if (!watch.downloaded()) starting.step();
				if (watch.stalled(now)) {
					settle();
					this.stopWorker();
					reject(new Error(loadStallMessage(modelEntry?.label, modelEntry?.sizeLabel)));
				} else if (starting.stuck(now)) {
					settle();
					this.stopWorker();
					reject(new ModelGoneError(false));
				}
			}, LOOK_EVERY_MS);
			const handler = (e: MessageEvent) => {
				const { type, progress, message } = e.data;
				if (type === "progress") {
					watch.progress(progress, message, Date.now());
					starting.step();
					onProgress?.(progress, message);
				} else if (type === "working") {
					starting.step();
				} else if (type === "pulse") {
					starting.pulse(e.data.calculating === true);
				} else if (type === "init-done") {
					settle();
					onProgress?.(1, "Model ready");
					resolve();
				} else if (type === "error") {
					settle();
					this.stopWorker();
					if (e.data.stack) {
						console.error("[wllama] Worker init error:", e.data.stack);
					}
					reject(new Error(describeLoadError(String(message ?? ""), modelEntry?.label, modelEntry?.sizeLabel)));
				}
			};

			// Catch Worker-level errors (script 404, CSP block, syntax error)
			// Without this, the init promise would hang forever.
			const errorHandler = (e: ErrorEvent) => {
				settle();
				this.stopWorker();
				reject(new Error(`wllama worker failed to load: ${e.message || "unknown error"}`));
			};
			const onAbort = () => {
				settle();
				// The download is inside the worker; ending the worker ends it.
				this.worker?.terminate();
				this.worker = null;
				reject(new Error("Stopped"));
			};

			worker.addEventListener("message", handler);
			worker.addEventListener("error", errorHandler);
			if (signal?.aborted) {
				onAbort();
				return;
			}
			signal?.addEventListener("abort", onAbort, { once: true });
			worker.postMessage(order.message);
		});
		if (!over) this.loading = { done, end };
		return done;
	}

	/** Let go of the worker with the model in it, also when it no longer listens. */
	private stopWorker(): void {
		const worker = this.worker;
		this.worker = null;
		if (!worker) return;
		// The model runs in a worker inside this one: it is told to end that first, so two copies are never held.
		worker.postMessage({ type: "end" });
		setTimeout(() => worker.terminate(), 200);
	}

	/** Load the model that was given up on again, once for all who wait for it. A stop ends the wait, not the load. */
	private async loadAgain(signal?: AbortSignal): Promise<void> {
		const order = this.order;
		if (!order) throw new Error("wllama: Worker not initialized. Call initialize() first.");
		const load = this.loading?.done ?? this.load(order);
		if (!signal) return load;
		let stop = () => {};
		const stopped = new Promise<never>((_, reject) => {
			stop = () => reject(new Error("Stopped"));
			if (signal.aborted) stop();
			signal.addEventListener("abort", stop, { once: true });
		});
		try {
			await Promise.race([load, stopped]);
		} finally {
			signal.removeEventListener("abort", stop);
			load.catch(() => {});
		}
	}

	/** The model answers nothing any more: every open question hears it, and the next one asked loads the model again. */
	private giveUp(at?: { requestId: number; reason: string }): void {
		console.warn("[wllama] the model stopped answering; it is loaded again for the next question", at?.reason ?? "");
		this.stopWorker();
		const open = [...this.pending];
		this.pending.clear();
		this.lookAfter();
		for (const [i, [id, reject]] of open.entries()) {
			const mine = at ? id === at.requestId : i === 0;
			reject(new ModelGoneError(!mine, mine ? (at?.reason ?? null) : null));
		}
	}

	/** Keep an eye on the model for as long as it owes an answer, and no longer. */
	private lookAfter(): void {
		if (this.pending.size === 0) {
			if (this.watch) clearInterval(this.watch.timer);
			this.watch = null;
			return;
		}
		if (this.watch) return;
		const follow = createAnswerWatch(this.order?.runsOn ?? "processor", Date.now());
		const timer = setInterval(() => {
			if (follow.stuck(Date.now())) this.giveUp();
		}, LOOK_EVERY_MS);
		this.watch = { timer, follow };
	}

	async complete(
		prompt: string,
		options?: CompletionOptions,
	): Promise<string> {
		if (!this.order) {
			throw new Error("wllama: Worker not initialized. Call initialize() first.");
		}
		// An answer comes or fails, whatever the graphics chip does: a model that stands still is
		// loaded again and asked once more.
		for (let tries = 0, again = false; ; again = true) {
			try {
				while (!this.worker || this.loading) await this.loadAgain(options?.signal);
				if (again) options?.onReload?.(false);
				return await this.ask(prompt, options);
			} catch (err) {
				if (!(err instanceof ModelGoneError) || !this.order || options?.signal?.aborted) throw err;
				if (!err.inLine && ++tries === 2) throw new Error(modelGoneMessage(this.order.entry?.label, err.reason));
				options?.onReload?.(true);
			}
		}
	}

	private ask(prompt: string, options?: CompletionOptions): Promise<string> {
		const messages: Array<{ role: "system" | "user"; content: string }> = [];

		if (options?.systemPrompt) {
			messages.push({ role: "system", content: options.systemPrompt });
		}
		messages.push({ role: "user", content: prompt });

		const requestId = nextRequestId++;

		return new Promise<string>((resolve, reject) => {
			const worker = this.worker!;
			const settle = () => {
				worker.removeEventListener("message", handler);
				options?.signal?.removeEventListener("abort", onAbort);
				this.pending.delete(requestId);
				this.lookAfter();
			};
			const onAbort = () => {
				settle();
				worker.postMessage({ type: "abort", requestId });
				reject(new Error("Stopped"));
			};
			const handler = (e: MessageEvent) => {
				if (e.data.requestId !== requestId) return;

				if (e.data.type === "result") {
					settle();
					if (e.data.timings) options?.onTimings?.(e.data.timings);
					resolve(e.data.content);
				} else if (e.data.type === "error") {
					const message = String(e.data.message);
					// Its program ended, or the graphics chip lost all it held: this worker answers nothing more.
					const chipReset = isGpuLostError(message);
					if (e.data.ended === true || chipReset) {
						this.giveUp({ requestId, reason: chipReset ? "the graphics chip was reset" : message });
						return;
					}
					settle();
					reject(new Error(message));
				} else if (e.data.type === "working") {
					options?.onWork?.();
				}
			};

			this.pending.set(requestId, (err) => {
				settle();
				reject(err);
			});
			if (options?.signal?.aborted) {
				onAbort();
				return;
			}
			options?.signal?.addEventListener("abort", onAbort, { once: true });
			this.lookAfter();

			worker.addEventListener("message", handler);
			// Copies go: the pictures may have to be shown again.
			const images = options?.images?.filter((b) => b.byteLength > 0).map((b) => b.slice(0)) ?? [];
			worker.postMessage(
				{
					type: "complete",
					requestId,
					messages,
					options: {
						maxTokens: options?.maxTokens ?? 2048,
						temperature: options?.temperature ?? 0.3,
						json: options?.json ?? false,
						...(options?.schema ? { schema: options.schema } : {}),
						...(options?.beginning ? { beginning: options.beginning } : {}),
						thinking: options?.thinking === true,
					},
					...(images.length ? { images } : {}),
				},
				images,
			);
		});
	}

	async dispose(): Promise<void> {
		this.unloads++;
		this.order = null;
		const worker = this.worker;
		this.worker = null;
		this.loading?.end(new Error(UNLOADED));
		if (worker) {
			try {
				worker.postMessage({ type: "dispose" });
				// Give it a moment to clean up, then terminate
				await new Promise((r) => setTimeout(r, 200));
			} catch { /* */ }
			worker.terminate();
		}
		if (this.pending.size > 0) {
			const rejectors = [...this.pending.values()];
			this.pending.clear();
			for (const rejectPending of rejectors) {
				rejectPending(new Error("wllama: worker disposed before the request completed"));
			}
		}
	}
}
