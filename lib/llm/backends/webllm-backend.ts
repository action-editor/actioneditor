/**
 * webllm-backend.ts — @mlc-ai/web-llm (TVM) backend.
 *
 * This is the legacy backend extracted from the original llm-engine.ts.
 * Kept as a fallback when wllama fails to load or the user prefers MLC models.
 */

import type { LLMBackend, ProgressCallback, CompletionOptions } from "./types";
import { getModelById } from "./model-catalog";

/** Think blocks, open or closed, and the whitespace after them. */
export function stripThinkBlocks(text: string): string {
	return text.replace(/<think>[\s\S]*?(?:<\/think>|$)\s*/gi, "").trimStart();
}

/**
 * tvmjs's "The current Object has already been disposed": a request touched a
 * GPU object web-llm had freed. Seen on the 9B editor box (QA 2026-11-09, job
 * f18ba38e): after the first clip pass, every chunk of the second failed with
 * it. web-llm 0.2.84 disposes the cached grammar matcher before it compiles
 * the next schema, and a request that fails in between leaves the disposed
 * matcher cached under the old schema, so each later request with that schema
 * reuses it and fails the same way.
 */
export function isDisposedObjectError(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err);
	return /has already been disposed/i.test(message);
}

export class WebLLMBackend implements LLMBackend {
	readonly name = "webllm" as const;
	private engine: import("@mlc-ai/web-llm").MLCEngine | null = null;
	/** The MLC id that loaded, after any f16 -> f32 swap. */
	private loadedMlcId: string | null = null;

	/** Set when we auto-swap a model variant (e.g. f16 -> f32) at load time. */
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
	 * Whether this GPU/driver supports the WebGPU `shader-f16` feature.
	 * MLC `q4f16_1` models declare `required_features: ["shader-f16"]`; on GPUs
	 * without it, their shaders fail to compile ("extension 'f16' is not
	 * allowed" -> Invalid ShaderModule). The `q4f32_1` variants don't need it.
	 */
	private async hasShaderF16(): Promise<boolean> {
		if (typeof navigator === "undefined" || !("gpu" in navigator)) return false;
		try {
			const adapter = await (
				navigator as unknown as {
					gpu: {
						requestAdapter: () => Promise<{
							features?: { has: (name: string) => boolean };
						} | null>;
					};
				}
			).gpu.requestAdapter();
			return !!adapter?.features?.has("shader-f16");
		} catch {
			return false;
		}
	}

	async initialize(
		modelId: string,
		onProgress?: ProgressCallback,
	): Promise<void> {
		this.notice = null;

		// Resolve MLC model ID
		const modelEntry = getModelById(modelId);
		let mlcId = modelEntry?.mlcModelId ?? modelId;

		// Custom (non-prebuilt) MLC model: build a one-off appConfig pointing at
		// the HF weights + an ABI-matched compiled lib from binary-mlc-llm-libs.
		const isCustom = !!(modelEntry?.mlcModelUrl && modelEntry?.mlcModelLibFile);

		// Self-heal for weak/old GPUs: `q4f16_1` models need the WebGPU
		// `shader-f16` feature. If it's unavailable, swap to the `q4f32_1`
		// variant (same model, f32 weights) so loading succeeds instead of
		// crashing with "Invalid ShaderModule". Only for prebuilt models — a
		// custom entry pins one specific lib/weights pair, so we can't swap it;
		// if the GPU can't run it, the engine's fallback chain takes over.
		if (!isCustom && mlcId.includes("q4f16_1")) {
			const f16Ok = await this.hasShaderF16();
			if (!f16Ok) {
				const swapped = mlcId.replace("q4f16_1", "q4f32_1");
				console.warn(
					`[WebLLM] GPU lacks 'shader-f16' — swapping ${mlcId} -> ${swapped}`,
				);
				this.notice = "Loaded a wider-compatibility model variant (f32) for this GPU.";
				mlcId = swapped;
			}
		}

		onProgress?.(0, "Loading WebLLM runtime…");

		// Dynamic import
		const webllm = await import("@mlc-ai/web-llm");
		const { CreateMLCEngine } = webllm;

		// Build a custom appConfig for non-prebuilt models. The lib URL is built
		// from web-llm's own `modelLibURLPrefix + modelVersion` so it auto-tracks
		// the installed runtime's ABI (with a hardcoded fallback for safety).
		let appConfig: import("@mlc-ai/web-llm").AppConfig | undefined;
		if (isCustom && modelEntry) {
			let modelUrl = modelEntry.mlcModelUrl as string;
			let libFile = modelEntry.mlcModelLibFile as string;
			let requiredFeatures = modelEntry.mlcRequiredFeatures;

			// Graceful degrade for WebGPU devices without `shader-f16`: swap the
			// entire q4f16 id/weights/lib trio to the q4f32 variant (compiled
			// without f16) so the model still loads instead of crashing with
			// "Invalid ShaderModule". Requires a matching q4f32 lib + weights to
			// exist for this model (they do for the curated custom entries).
			if (
				(requiredFeatures?.includes("shader-f16") || mlcId.includes("q4f16_1")) &&
				!(await this.hasShaderF16())
			) {
				const swap = (s: string) => s.replace(/q4f16_1/g, "q4f32_1");
				console.warn(
					`[WebLLM] GPU lacks 'shader-f16' — swapping custom ${mlcId} -> q4f32_1 variant`,
				);
				this.notice =
					"Loaded a wider-compatibility model variant (f32) for this GPU.";
				mlcId = swap(mlcId);
				modelUrl = swap(modelUrl);
				libFile = swap(libFile);
				requiredFeatures = requiredFeatures?.filter((f) => f !== "shader-f16");
			}

			const prefix =
				(webllm as unknown as { modelLibURLPrefix?: string }).modelLibURLPrefix ??
				"https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/main/web-llm-models/";
			const version =
				(webllm as unknown as { modelVersion?: string }).modelVersion ?? "v0_2_84/base";
			appConfig = {
				model_list: [
					{
						model: modelUrl,
						model_id: mlcId,
						model_lib: `${prefix}${version}/${libFile}`,
						required_features: requiredFeatures,
						vram_required_MB: modelEntry.mlcVramMB,
						overrides: modelEntry.mlcContextWindow
							? { context_window_size: modelEntry.mlcContextWindow }
							: undefined,
					},
				],
			} as import("@mlc-ai/web-llm").AppConfig;
		}

		this.engine = await CreateMLCEngine(mlcId, {
			appConfig,
			initProgressCallback: (report) => {
				const pct = report.progress ?? 0;
				const msg = report.text ?? "Loading model…";
				onProgress?.(pct, msg);
			},
		});
		this.loadedMlcId = mlcId;

		onProgress?.(1, "Model ready");
	}

	async complete(
		prompt: string,
		options?: CompletionOptions,
	): Promise<string> {
		if (!this.engine) {
			throw new Error("WebLLM: Engine not loaded. Call initialize() first.");
		}

		const messages: Array<{ role: "system" | "user"; content: string }> = [];

		if (options?.systemPrompt) {
			messages.push({ role: "system", content: options.systemPrompt });
		}
		messages.push({ role: "user", content: prompt });

		// web-llm's `ResponseFormat.schema` is a *string*. Handing it the schema
		// object is what crashed the grammar compiler with "Cannot pass non-string
		// to std::string". Callers keep one schema object per call site, so this
		// string is stable and the compiled grammar is cached across calls.
		const schema =
			options?.schema && typeof options.schema === "object" && !Array.isArray(options.schema)
				? JSON.stringify(options.schema)
				: null;
		// `enable_thinking` is only honoured (and only allowed) on Qwen 3 models.
		const qwen3 = /^Qwen3/i.test(this.loadedMlcId ?? "");
		const request = {
			messages,
			max_tokens: options?.maxTokens ?? 2048,
			temperature: options?.temperature ?? 0.3,
			...(schema ? { response_format: { type: "json_object" as const, schema } } : {}),
			...(qwen3 ? { extra_body: { enable_thinking: options?.thinking === true } } : {}),
		};
		const ask = () => {
			if (!this.engine) throw new Error("WebLLM: Engine not loaded. Call initialize() first.");
			return this.engine.chat.completions.create(request);
		};
		let response: Awaited<ReturnType<typeof ask>>;
		try {
			response = await ask();
		} catch (err) {
			if (!isDisposedObjectError(err)) throw err;
			// A freed grammar matcher left in web-llm's cache: drop it so the
			// schema compiles again, and ask once more.
			console.warn("[WebLLM] a freed object was reused; clearing the grammar cache and retrying", err);
			this.clearGrammarCache();
			try {
				response = await ask();
			} catch (again) {
				if (!isDisposedObjectError(again) || !this.engine || !this.loadedMlcId) throw again;
				// Something else was freed: load the weights again, then ask.
				console.warn("[WebLLM] still reusing a freed object; reloading the model", again);
				await this.engine.reload(this.loadedMlcId);
				response = await ask();
			}
		}

		const content = response.choices[0]?.message?.content ?? "";
		// With thinking off, web-llm pre-fills an empty think block into the
		// reply, and a model that thinks anyway writes a full one. Neither
		// belongs in the answer.
		return options?.thinking === true ? content : stripThinkBlocks(content);
	}

	/** web-llm keeps one grammar matcher per pipeline, keyed by the last schema. Forget it. */
	private clearGrammarCache(): void {
		const pipelines = (
			this.engine as unknown as {
				loadedModelIdToPipeline?: Map<string, { grammarMatcher?: unknown; responseFormatCacheKey?: unknown }>;
			} | null
		)?.loadedModelIdToPipeline;
		pipelines?.forEach((pipeline) => {
			pipeline.grammarMatcher = undefined;
			pipeline.responseFormatCacheKey = undefined;
		});
	}

	async dispose(): Promise<void> {
		if (this.engine) {
			this.engine.unload();
			this.engine = null;
		}
		this.loadedMlcId = null;
	}
}
