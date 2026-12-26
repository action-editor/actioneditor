/**
 * machine-llama-backend.ts: the same GGUF models as wllama, run by the llama-server of a person's
 * own machine with no graphics card (workers/ai-image-video/src/machine-llm.mjs) instead of
 * WebAssembly in that machine's page. About ten times faster there: one picture in under a minute
 * instead of seven (a free Hugging Face Space, 2026-12-25).
 *
 * The machine exposes one function to its pages, `__machineLlm`. Anywhere else it is missing and
 * nothing here is built. The engine builds this where it would build the wllama backend, and the
 * picture model's family does the same (lib/browser-ai/families/vlm.ts). A model the machine has no
 * file for, or cannot start, is loaded in the page as before, so nothing that worked stops working.
 *
 * It reports itself as "wllama", as the desktop app's program does (desktop-llama-backend.ts): the
 * catalogue and the routing keep one name for "a GGUF model on this device".
 */

import { getModelById } from "./model-catalog";
import type { CompletionOptions, LLMBackend, ProgressCallback } from "./types";
import { WllamaBackend } from "./wllama-backend";

/** The machine's half: `askMachineLlm` in machine-llm.mjs, which says what each ask answers. */
type MachineLlm = (ask: Record<string, unknown>) => Promise<unknown>;

/** How often the page asks how far a load or an answer is. */
const LOOK_EVERY_MS = 2_000;

/** The machine's model program, or null on every page that is not on such a machine. */
export function machineLlama(): MachineLlm | null {
	if (typeof window === "undefined") return null;
	const fn = (window as unknown as { __machineLlm?: MachineLlm }).__machineLlm;
	return typeof fn === "function" ? fn : null;
}

function toBase64(bytes: ArrayBuffer): string {
	const all = new Uint8Array(bytes);
	let binary = "";
	for (let i = 0; i < all.length; i += 0x8000) binary += String.fromCharCode(...all.subarray(i, i + 0x8000));
	return btoa(binary);
}

/**
 * What `run` answers, unless the signal stops the wait first: the promise then rejects with
 * "Stopped". A job that is stopped already asks the machine nothing.
 */
async function unlessStopped<T>(run: () => Promise<T>, signal: AbortSignal | undefined, onStop?: () => void): Promise<T> {
	if (!signal) return run();
	if (signal.aborted) throw new Error("Stopped");
	return new Promise<T>((resolve, reject) => {
		const stop = () => {
			onStop?.();
			reject(new Error("Stopped"));
		};
		signal.addEventListener("abort", stop, { once: true });
		run()
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", stop));
	});
}

export class MachineLlamaBackend implements LLMBackend {
	readonly name = "wllama" as const;
	notice: string | null = null;

	/** The model the machine runs for this page, by catalog id. */
	private onMachine: { modelId: string; contextTokens: number } | null = null;
	/** wllama in the page, when the machine could not take this model. */
	private inPage: WllamaBackend | null = null;

	async initialize(modelId: string, onProgress?: ProgressCallback, signal?: AbortSignal): Promise<void> {
		await this.dispose();
		const machine = machineLlama();
		const entry = getModelById(modelId);
		if (machine && entry) {
			const model = { modelId: entry.id, contextTokens: entry.contextSize };
			const look = setInterval(() => {
				void machine({ op: "loading", model: model.modelId }).then(
					(at) => {
						const line = at as { message?: string; pct?: number } | null;
						if (line?.message) onProgress?.(line.pct ?? 0, line.message);
					},
					() => {},
				);
			}, LOOK_EVERY_MS);
			try {
				const started = (await unlessStopped(() => machine({ op: "start", model: model.modelId, contextTokens: model.contextTokens }), signal)) as {
					ok: boolean;
					error?: string;
				};
				if (started.ok) {
					this.onMachine = model;
					onProgress?.(1, "Model ready");
					return;
				}
				console.warn(`[machine-llama] ${model.modelId} runs in this page instead: ${started.error}`);
			} finally {
				clearInterval(look);
			}
		}
		this.inPage = new WllamaBackend();
		await this.inPage.initialize(modelId, onProgress, signal);
		this.notice = this.inPage.notice ?? null;
	}

	async complete(prompt: string, options?: CompletionOptions): Promise<string> {
		if (this.inPage) return this.inPage.complete(prompt, options);
		const machine = machineLlama();
		if (!machine || !this.onMachine) throw new Error("The model is not loaded");
		const { modelId, contextTokens } = this.onMachine;
		const id = crypto.randomUUID();
		const { onWork, signal } = options ?? {};
		// Reading and writing both count: a prompt of a thousand words is minutes of reading.
		let seen = 0;
		const look = onWork
			? setInterval(() => {
					void machine({ op: "work", id }).then(
						(at) => {
							const work = at as { read?: number; wrote?: number } | null;
							const done = (work?.read ?? 0) + (work?.wrote ?? 0);
							if (done === seen) return;
							seen = done;
							onWork();
						},
						() => {},
					);
				}, LOOK_EVERY_MS)
			: null;
		try {
			const answer = (await unlessStopped(
				() =>
					machine({
						op: "answer",
						id,
						model: modelId,
						contextTokens,
						prompt,
						systemPrompt: options?.systemPrompt,
						maxTokens: options?.maxTokens,
						temperature: options?.temperature,
						thinking: options?.thinking === true,
						...(options?.schema ? { schema: options.schema } : {}),
						...(options?.images?.length ? { images: options.images.filter((b) => b.byteLength > 0).map(toBase64) } : {}),
					}),
				signal,
				() => void machine({ op: "cancel", id }).catch(() => {}),
			)) as { ok: boolean; text?: string; error?: string };
			if (!answer.ok) throw new Error(answer.error ?? "The model on this machine gave no answer");
			return answer.text ?? "";
		} finally {
			if (look) clearInterval(look);
		}
	}

	async isWebGPUAvailable(): Promise<boolean> {
		return this.inPage ? this.inPage.isWebGPUAvailable() : false;
	}

	/** The machine stops a model by itself once no page has asked it anything for five minutes. */
	async dispose(): Promise<void> {
		const inPage = this.inPage;
		this.inPage = null;
		this.onMachine = null;
		this.notice = null;
		await inPage?.dispose();
	}
}
