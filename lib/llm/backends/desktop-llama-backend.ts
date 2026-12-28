/**
 * desktop-llama-backend.ts: the same GGUF models as wllama, run by the
 * desktop app's own llama-server instead of WebAssembly in the tab.
 *
 * In the desktop app the engine builds this where it would build the wllama
 * backend. It asks the app to start llama-server on the model's file; when
 * the app has that file, completions go to the program over a loopback
 * address (all the processor's cores, the graphics chip on a Mac). When it
 * does not (the model was never downloaded to this computer), or the model
 * reads pictures, the work is handed to wllama in the tab as before, so
 * nothing that worked stops working. A model the person added themselves
 * (own-models.ts) is kept in the page's storage, so it runs in the tab too.
 *
 * It reports itself as "wllama": the catalogue, the pickers and the routing
 * keep one name for "a GGUF model on this device".
 */

import { desktopBridge } from "@/lib/desktop/bridge";
import { type MachineLlm, machineLlm } from "@/lib/desktop/machine-programs";
import { machineCouldNot } from "@/lib/desktop/machine-fallback";
import { DIRECTOR_9B_URL, directorModelUrl } from "./director-9b";
import { getModelById } from "./model-catalog";
import { isOwnModelId } from "./own-models";
import type { CompletionOptions, LLMBackend, ProgressCallback } from "./types";
import { WllamaBackend } from "./wllama-backend";

/**
 * The language model program, when this page is inside a desktop app that has
 * it and the editor host lets models run there (lib/desktop/machine-programs.ts).
 */
export function desktopLlm(): MachineLlm | null {
	return machineLlm();
}

/** The address to start: the 9B in place of the Director's 4B when this machine's card can hold it. */
async function nineBUrlFor(ggufUrl: string): Promise<string> {
	try {
		const report = await desktopBridge()?.hardware?.();
		return directorModelUrl(ggufUrl, report?.facts);
	} catch {
		return ggufUrl;
	}
}

export class DesktopLlamaBackend implements LLMBackend {
	readonly name = "wllama" as const;
	notice: string | null = null;

	private server: { baseUrl: string; key: string } | null = null;
	/** wllama in the tab, when the program could not take this model. */
	private inTab: WllamaBackend | null = null;

	async initialize(modelId: string, onProgress?: ProgressCallback, signal?: AbortSignal): Promise<void> {
		await this.dispose();
		const entry = getModelById(modelId);
		const ggufUrl = entry?.ggufUrl ?? (modelId.startsWith("https://") ? modelId : null);
		const llm = isOwnModelId(modelId) ? null : desktopLlm();
		// A picture model needs its projector loaded beside it: that stays in the tab for now.
		if (ggufUrl && llm && !entry?.mmprojUrl) {
			// The Director's 4B becomes the 9B on a machine with a big card that has the 9B's file
			// (the AWS editor on g4dn); anywhere else the 9B is not there and the 4B starts as before.
			// The machine's side makes the same swap (desktop/src/native/helpers.ts startLlmForUrl),
			// for a page built before this one.
			if ((await nineBUrlFor(ggufUrl)) === DIRECTOR_9B_URL) {
				onProgress?.(0.1, "Starting Qwen 3.5 9B on this machine's graphics card…");
				const nine = await llm.start(DIRECTOR_9B_URL);
				if (nine.ok) {
					this.server = { baseUrl: nine.baseUrl, key: nine.key };
					onProgress?.(1, "Model ready");
					return;
				}
				console.info("[desktop-llama] 9B not started, using the 4B:", nine.error);
			}
			onProgress?.(0.1, "Starting the model on this computer…");
			const started = await llm.start(ggufUrl).catch((err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
			if (started.ok) {
				this.server = { baseUrl: started.baseUrl, key: started.key };
				onProgress?.(1, "Model ready");
				return;
			}
			// Throws unless the person lets the browser take over (Settings → AI Models).
			machineCouldNot("language", started.error);
		} else if (llm && entry?.mmprojUrl) {
			// Not a fallback: the machine has no way to run a picture-reading model yet.
			console.info("[desktop-llama] a picture model runs in the browser: the machine runs text models only");
		} else if (llm && !ggufUrl) {
			machineCouldNot("language", "this model has no file the machine can load");
		}
		this.inTab = new WllamaBackend();
		await this.inTab.initialize(modelId, onProgress, signal);
		this.notice = this.inTab.notice ?? null;
	}

	async complete(prompt: string, options?: CompletionOptions): Promise<string> {
		if (this.inTab) return this.inTab.complete(prompt, options);
		const server = this.server;
		if (!server) throw new Error("The model is not loaded");
		if (options?.images?.length) throw new Error("This model does not read pictures");
		const messages = [
			...(options?.systemPrompt ? [{ role: "system", content: options.systemPrompt }] : []),
			{ role: "user", content: prompt },
		];
		const body: Record<string, unknown> = {
			messages,
			max_tokens: options?.maxTokens ?? 1024,
			temperature: options?.temperature ?? 0.7,
			stream: false,
			// A thinking model answers directly unless the caller asked for the reasoning.
			chat_template_kwargs: { enable_thinking: options?.thinking === true },
		};
		if (options?.schema) {
			body.response_format = { type: "json_schema", json_schema: { name: "answer", schema: options.schema } };
		} else if (options?.json) {
			body.response_format = { type: "json_object" };
		}
		let res: Response;
		try {
			res = await fetch(`${server.baseUrl}/v1/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${server.key}` },
				body: JSON.stringify(body),
				signal: options?.signal,
			});
		} catch (err) {
			if (options?.signal?.aborted) throw new Error("Stopped");
			throw err;
		}
		if (!res.ok) {
			const detail = (await res.text().catch(() => "")).slice(0, 300);
			throw new Error(`The model on this computer answered ${res.status}${detail ? `: ${detail}` : ""}`);
		}
		const data = (await res.json()) as { choices?: Array<{ message?: { content?: string | null } }> };
		return String(data.choices?.[0]?.message?.content ?? "");
	}

	async isWebGPUAvailable(): Promise<boolean> {
		return this.inTab ? this.inTab.isWebGPUAvailable() : false;
	}

	async dispose(): Promise<void> {
		if (this.inTab) {
			await this.inTab.dispose();
			this.inTab = null;
		}
		if (this.server) {
			this.server = null;
			// The app keeps one model up at a time and stops it by itself when idle;
			// stopping here frees its memory as soon as the editor lets go of it.
			await desktopLlm()?.stop().catch(() => false);
		}
		this.notice = null;
	}
}
