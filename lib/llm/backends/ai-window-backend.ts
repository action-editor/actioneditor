/**
 * An LLM backend that lives in the isolated AI window.
 *
 * While the window is connected (lib/browser-ai/ai-window.ts) the engine's
 * factory hands out this backend instead of the in-iframe wllama or WebLLM
 * one. It forwards load and completion over the window's RPC, so the model
 * runs with threads and measured memory, and the engine, the ledger and every
 * caller see the same `BrowserLLMEngine` they always did.
 */

import { aiWindowCall } from "../../browser-ai/ai-window";
import type { LlmLoadResult } from "../../browser-ai/ai-window-protocol";
import type { CompletionOptions, LLMBackend, LLMBackendId, ProgressCallback } from "./types";

export class AiWindowBackend implements LLMBackend {
	readonly name: LLMBackendId;
	notice: string | null = null;
	private loaded: LlmLoadResult | null = null;

	constructor(backendId: LLMBackendId) {
		this.name = backendId;
	}

	async initialize(modelId: string, onProgress?: ProgressCallback): Promise<void> {
		onProgress?.(0, "Loading in the AI window…");
		const result = await aiWindowCall<LlmLoadResult>(
			"llm.load",
			{
				backendId: this.name === "webllm" ? "webllm" : "wllama",
				modelId,
				customGgufUrl: modelId.startsWith("https://") ? modelId : null,
			},
			{
				onEvent: (ev) => {
					if (ev.event !== "progress") return;
					const d = ev.data as { pct?: number; message?: string };
					if (typeof d?.pct === "number") onProgress?.(d.pct, d.message ?? "Loading in the AI window…");
				},
			},
		);
		this.loaded = result;
		this.notice = result.notice ? `${result.notice} (AI window)` : "Running in the AI window.";
	}

	async complete(prompt: string, options?: CompletionOptions): Promise<string> {
		// A function cannot cross to the AI window.
		const { onDelta: _onDelta, onWork: _onWork, onReload: _onReload, ...rest } = options ?? {};
		return aiWindowCall<string>("llm.complete", { prompt, options: options ? rest : options });
	}

	async isWebGPUAvailable(): Promise<boolean> {
		try {
			return await aiWindowCall<boolean>("llm.webgpu");
		} catch {
			return false;
		}
	}

	async dispose(): Promise<void> {
		this.loaded = null;
		try {
			await aiWindowCall("llm.unload");
		} catch {
			/* the window is gone; nothing to unload */
		}
	}

	/** The context the window reported, for callers that size prompts. */
	get contextSize(): number | null {
		return this.loaded?.contextSize ?? null;
	}
}
