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

import { createStallWatch, describeLoadError, loadStallMessage } from "./load-stall";
import type { LLMBackend, ProgressCallback, CompletionOptions } from "./types";
import { getModelById, wllamaCpuNeedsSmallMemory } from "./model-catalog";
import { absoluteAssetUrl, assetOrigin, assetUrl, versionedAsset } from "../../storage/asset-url";
import { threadsFor } from "../../browser-ai/ai-window-protocol";
import { wasmMemory64Supported } from "../../browser-ai/device-probe";

/** Auto-incrementing request ID for matching Worker responses. */
let nextRequestId = 1;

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
	private loadedModelId: string | null = null;
	/**
	 * Rejectors for in-flight completions. Terminating the worker would
	 * otherwise leave their promises pending forever, silently stalling callers
	 * (e.g. the clip-detection chunk loop) instead of surfacing an error.
	 */
	private pending = new Map<number, (err: Error) => void>();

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
		if (this.worker && this.loadedModelId === modelId) return;

		// Clean up previous worker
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

		// Spawn the Worker.
		// IMPORTANT: We construct the URL dynamically to prevent a bundler
		// from transforming `new Worker(...)` into code that accesses
		// `document.baseURI` — which crashes in iframe contexts with
		// "document is not defined".
		const origin = typeof window !== "undefined" ? window.location.origin : self.location.origin;
		// The worker script is always this app's own file (a browser refuses a
		// worker from another origin). With an asset origin set, what it loads
		// (the wllama module and both wasm builds) comes from there.
		const workerUrl = new URL(versionedAsset("/wllama/llm-worker.js"), origin).href;
		// Vendored by scripts/sync-extension-assets.mjs. Same origin, so the CPU
		// fallback never reaches for jsdelivr.
		const compat = {
			worker: absoluteAssetUrl("/wllama/compat/wllama.js", origin),
			wasm: absoluteAssetUrl("/wllama/compat/wllama.wasm", origin),
		};
		try {
			this.worker = new Worker(/* webpackIgnore: true */ workerUrl, { type: "module" });
		} catch (workerErr) {
			console.warn("[wllama] Direct Worker construction failed, trying Blob fallback:", workerErr);
			// Fallback: some environments (strict CSP, embedding iframes) block direct
			// Worker construction. Create a thin Blob-URL worker that imports the real script.
			const blob = new Blob(
				[`import "${workerUrl}";`],
				{ type: "application/javascript" },
			);
			this.worker = new Worker(URL.createObjectURL(blob), { type: "module" });
		}

		// Wait for init to complete
		await new Promise<void>((resolve, reject) => {
			// A download into a full disk neither finishes nor fails: the worker
			// goes quiet. A load with no progress for LOAD_STALL_MS is ended here
			// with the reason, so nothing sits on "loading" for good.
			const watch = createStallWatch(Date.now());
			const watchTimer = setInterval(() => {
				if (!watch.stalled(Date.now())) return;
				clearInterval(watchTimer);
				this.worker?.removeEventListener("message", handler);
				this.worker?.removeEventListener("error", errorHandler);
				this.worker?.terminate();
				this.worker = null;
				reject(new Error(loadStallMessage(modelEntry?.label, modelEntry?.sizeLabel)));
			}, 5_000);
			const handler = (e: MessageEvent) => {
				const { type, progress, message } = e.data;
				if (type === "progress") {
					watch.progress(progress, message, Date.now());
					onProgress?.(progress, message);
				} else if (type === "init-done") {
					clearInterval(watchTimer);
					this.worker!.removeEventListener("message", handler);
					this.worker!.removeEventListener("error", errorHandler);
					this.loadedModelId = modelId;
					onProgress?.(1, "Model ready");
					resolve();
				} else if (type === "error") {
					clearInterval(watchTimer);
					this.worker!.removeEventListener("message", handler);
					this.worker!.removeEventListener("error", errorHandler);
					if (e.data.stack) {
						console.error("[wllama] Worker init error:", e.data.stack);
					}
					reject(new Error(describeLoadError(String(message ?? ""), modelEntry?.label, modelEntry?.sizeLabel)));
				}
			};

			// Catch Worker-level errors (script 404, CSP block, syntax error)
			// Without this, the init promise would hang forever.
			const errorHandler = (e: ErrorEvent) => {
				clearInterval(watchTimer);
				this.worker!.removeEventListener("message", handler);
				this.worker!.removeEventListener("error", errorHandler);
				reject(new Error(`wllama worker failed to load: ${e.message || "unknown error"}`));
			};

			this.worker!.addEventListener("message", handler);
			this.worker!.addEventListener("error", errorHandler);
			if (signal) {
				const onAbort = () => {
					clearInterval(watchTimer);
					this.worker?.removeEventListener("message", handler);
					this.worker?.removeEventListener("error", errorHandler);
					// The download is inside the worker; ending the worker ends it.
					this.worker?.terminate();
					this.worker = null;
					reject(new Error("Stopped"));
				};
				if (signal.aborted) {
					onAbort();
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			}
			this.worker!.postMessage({
				type: "init",
				wasmPath: assetUrl("/wllama/wllama.wasm"),
				...(assetOrigin() ? { assets: assetOrigin() } : {}),
				modelUrl: ggufUrl,
				// A vision model's projector: the catalog entry names it.
				...(modelEntry?.mmprojUrl ? { mmprojUrl: modelEntry.mmprojUrl } : {}),
				config: {
					n_ctx: contextSize,
					n_gpu_layers: hasWebGPU ? 99 : 0,
					compat,
					...mobileMemoryConfig,
				},
			});
		});
	}

	async complete(
		prompt: string,
		options?: CompletionOptions,
	): Promise<string> {
		if (!this.worker) {
			throw new Error("wllama: Worker not initialized. Call initialize() first.");
		}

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
				this.pending.delete(requestId);
			};
			const handler = (e: MessageEvent) => {
				if (e.data.requestId !== requestId) return;

				if (e.data.type === "result") {
					settle();
					resolve(e.data.content);
				} else if (e.data.type === "error") {
					settle();
					reject(new Error(e.data.message));
				} else if (e.data.type === "working") {
					options?.onWork?.();
				}
			};

			this.pending.set(requestId, (err) => {
				settle();
				reject(err);
			});
			if (options?.signal) {
				const onAbort = () => {
					settle();
					worker.postMessage({ type: "abort", requestId });
					reject(new Error("Stopped"));
				};
				if (options.signal.aborted) {
					onAbort();
					return;
				}
				options.signal.addEventListener("abort", onAbort, { once: true });
			}

			worker.addEventListener("message", handler);
			const images = options?.images?.filter((b) => b.byteLength > 0) ?? [];
			this.worker!.postMessage(
				{
					type: "complete",
					requestId,
					messages,
					options: {
						maxTokens: options?.maxTokens ?? 2048,
						temperature: options?.temperature ?? 0.3,
						json: options?.json ?? false,
						...(options?.schema ? { schema: options.schema } : {}),
						thinking: options?.thinking === true,
					},
					...(images.length ? { images } : {}),
				},
				images,
			);
		});
	}

	async dispose(): Promise<void> {
		if (this.worker) {
			try {
				this.worker.postMessage({ type: "dispose" });
				// Give it a moment to clean up, then terminate
				await new Promise((r) => setTimeout(r, 200));
			} catch { /* */ }
			this.worker.terminate();
			this.worker = null;
			this.loadedModelId = null;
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
