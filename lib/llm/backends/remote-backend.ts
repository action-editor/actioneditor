/**
 * remote-backend.ts — llama-server via the worker Playwright bridge.
 *
 * Chrome cannot fetch http://127.0.0.1 from an HTTPS origin (mixed content).
 * The container exposes `__llmComplete` / `__llmReady` on the page.
 */

import type { CompletionOptions, LLMBackend, ProgressCallback } from "./types";

type LlmCompleteFn = (payload: {
	prompt: string;
	systemPrompt?: string;
	maxTokens?: number;
	temperature?: number;
	images?: Array<{ mime?: string; b64: string }>;
	tools?: unknown[];
}) => Promise<{ text?: string; tool_calls?: unknown } | string>;

function llmComplete(): LlmCompleteFn | null {
	if (typeof window === "undefined") return null;
	const fn = (window as unknown as { __llmComplete?: LlmCompleteFn }).__llmComplete;
	return typeof fn === "function" ? fn : null;
}

export async function isRemoteLlmReady(): Promise<boolean> {
	if (typeof window === "undefined") return false;
	const ready = (window as unknown as { __llmReady?: () => Promise<boolean> })
		.__llmReady;
	if (typeof ready !== "function") return false;
	try {
		return (await ready()) === true;
	} catch {
		return false;
	}
}

export class RemoteBackend implements LLMBackend {
	readonly name = "remote" as const;
	notice: string | null = null;

	async initialize(
		_modelId: string,
		onProgress?: ProgressCallback,
	): Promise<void> {
		if (!(await isRemoteLlmReady())) {
			throw new Error("llama-server is not up on this worker");
		}
		onProgress?.(1, "Remote Qwen 3.8 27B ready");
	}

	async complete(prompt: string, options?: CompletionOptions): Promise<string> {
		const fn = llmComplete();
		if (!fn) throw new Error("llama-server bridge missing (__llmComplete)");
		const out = await fn({
			prompt,
			systemPrompt: options?.systemPrompt,
			maxTokens: options?.maxTokens,
			temperature: options?.temperature,
		});
		if (typeof out === "string") return out;
		return String(out?.text ?? "");
	}

	async isWebGPUAvailable(): Promise<boolean> {
		return false;
	}

	async dispose(): Promise<void> {
		// Process lifetime is the container gpuMode, not this page.
	}
}
