/**
 * An LLM backend that lives in the isolated AI window.
 *
 * While the window is connected (lib/browser-ai/ai-window.ts) the engine's
 * factory hands out this backend instead of the in-iframe wllama or WebLLM
 * one. It forwards load and completion over the window's RPC, so the model
 * runs with threads and measured memory, and the engine, the ledger and every
 * caller see the same `BrowserLLMEngine` they always did.
 *
 * A model the person added themselves (own-models.ts) runs in this page: its
 * file and its place in the list are kept with the page, and an editor inside
 * another site does not share its storage with the window.
 */

import { aiWindowCall } from "../../browser-ai/ai-window";
import type { LlmLoadResult } from "../../browser-ai/ai-window-protocol";
import { isOwnModelId } from "./own-models";
import type { CompletionOptions, LLMBackend, LLMBackendId, ProgressCallback } from "./types";
import { WllamaBackend } from "./wllama-backend";

export class AiWindowBackend implements LLMBackend {
	readonly name: LLMBackendId;
	notice: string | null = null;
	private loaded: LlmLoadResult | null = null;
	/** The person's own model, running in this page. */
	private inPage: WllamaBackend | null = null;

	constructor(backendId: LLMBackendId) {
		this.name = backendId;
	}

	async initialize(modelId: string, onProgress?: ProgressCallback, signal?: AbortSignal): Promise<void> {
		if (isOwnModelId(modelId)) {
			this.inPage = new WllamaBackend();
			await this.inPage.initialize(modelId, onProgress, signal);
			this.notice = this.inPage.notice;
			return;
		}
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
		if (this.inPage) return this.inPage.complete(prompt, options);
		// A function cannot cross to the AI window.
		const { onDelta: _onDelta, onWork: _onWork, onReload: _onReload, onTimings: _onTimings, ...rest } = options ?? {};
		return aiWindowCall<string>("llm.complete", { prompt, options: options ? rest : options });
	}

	async isWebGPUAvailable(): Promise<boolean> {
		if (this.inPage) return this.inPage.isWebGPUAvailable();
		try {
			return await aiWindowCall<boolean>("llm.webgpu");
		} catch {
			return false;
		}
	}

	async dispose(): Promise<void> {
		this.loaded = null;
		if (this.inPage) {
			await this.inPage.dispose();
			this.inPage = null;
			return;
		}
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
