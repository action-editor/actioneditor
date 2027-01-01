/**
 * LLM Backend interface — abstracts over different in-browser LLM engines.
 *
 * Each backend implementation wraps a specific runtime (wllama/WebLLM)
 * but exposes the same API so consumers don't need to know which is active.
 */

// ─── Types ───────────────────────────────────────────────────────────────────

/** The built-in backends. Everything the engine persists and falls back between is one of these. */
export type LLMBackendId = "wllama" | "webllm" | "remote";
export type BuiltinLLMBackendId = LLMBackendId;

/** A backend registered from outside (registry.ts): `owner/name`. */
export type PluginLLMBackendId = `${string}/${string}`;

/** Any id the registry can hold: a built-in or a namespaced one. */
export type LLMBackendRef = LLMBackendId | PluginLLMBackendId;

export type ProgressCallback = (progress: number, message: string) => void;

/** The engine's own count and clock of one answer (llama.cpp's `timings`). */
export interface CompletionTimings {
	/** Tokens of the question it read, without the ones it still knew, and the time that took. */
	prompt_n?: number;
	prompt_ms?: number;
	/** Tokens it wrote, and the time that took. */
	predicted_n?: number;
	predicted_ms?: number;
}

export interface CompletionOptions {
	/** Legacy hint that the prompt asks for JSON. Prefer `schema`. */
	json?: boolean;
	maxTokens?: number;
	temperature?: number;
	systemPrompt?: string;
	/**
	 * What the prompt begins with, word for word, when the questions after it begin so too. wllama reads
	 * it on its own once, and goes on from there each time (public/wllama/llm-worker.js, readBeginning).
	 */
	beginning?: string;
	/**
	 * A JSON Schema the decoder must satisfy. wllama hands it to llama.cpp,
	 * which compiles it to a grammar; WebLLM compiles it in its own grammar
	 * engine; llama-server on the box takes it as `response_format`. The prompt
	 * must still say "Reply with JSON only": JSON mode without that streams
	 * whitespace up to `maxTokens` on some models.
	 */
	schema?: Record<string, unknown>;
	/**
	 * Let a thinking model (Qwen 3.x) reason before it answers. Off by default:
	 * every structured call wants the answer, not the trace.
	 */
	thinking?: boolean;
	/**
	 * Encoded pictures (JPEG/PNG bytes) for a vision model loaded with its
	 * projector (wllama `mmprojUrl`). They go in front of the prompt, in order,
	 * so "Picture 1…N" in the prompt names them. A text-only backend or model
	 * rejects them. The buffers are handed over to the worker.
	 */
	images?: ArrayBuffer[];
	/** Stops the generation (a cancel from the work list, the chat's Stop). The promise rejects with "Stopped". */
	signal?: AbortSignal;
	/**
	 * Pieces of the answer as they are produced, in order, for showing while
	 * the caller waits. Only a backend that streams calls it (today a plugin's,
	 * plugin-backend.ts); the others ignore it. The resolved text is the
	 * answer: the pieces are raw (in JSON mode they may carry a code fence the
	 * answer does not) and are not promised to add up to it. A function, so it
	 * does not cross to a worker or another tab: do not pass it to a backend
	 * that sends its options there.
	 */
	onDelta?: (text: string) => void;
	/**
	 * Called every few seconds while the prompt is read or the answer written, and not when nothing
	 * moves: how a caller tells a slow answer from a stuck one. The backends that run the model in
	 * the page or on its machine call it (wllama-backend.ts, machine-llama-backend.ts). A function,
	 * like `onDelta`: it does not cross to a worker or another tab.
	 */
	onWork?: () => void;
	/**
	 * The model stopped answering (wllama-backend.ts): `true` as it is loaded again, `false` as the
	 * prompt is then asked once more. For what the caller shows meanwhile. A function, like `onDelta`.
	 */
	onReload?: (loading: boolean) => void;
	/** How fast the answer came. Only wllama in this page calls it, and like `onDelta` it does not cross to another tab. */
	onTimings?: (timings: CompletionTimings) => void;
}

/**
 * Every backend must implement this interface.
 */
export interface LLMBackend {
	/** Backend identifier: a built-in id, or the `owner/name` it registered under. */
	readonly name: LLMBackendRef;

	/**
	 * Optional short note set during initialization when the backend had to
	 * self-heal — e.g. WebLLM swapping a `q4f16_1` model to `q4f32_1` because
	 * the GPU lacks the WebGPU `shader-f16` feature. Read by the engine so the
	 * UI can surface what actually loaded.
	 */
	readonly notice?: string | null;

	/** Initialize the backend with a specific model. */
	initialize(
		modelId: string,
		onProgress?: ProgressCallback,
	): Promise<void>;

	/** Run a text completion / chat completion. */
	complete(
		prompt: string,
		options?: CompletionOptions,
	): Promise<string>;

	/** Check if WebGPU is available in this browser. */
	isWebGPUAvailable(): Promise<boolean>;

	/** Release GPU memory and unload the model. */
	dispose(): Promise<void>;
}
