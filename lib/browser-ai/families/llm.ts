/**
 * The LLM family: wraps the BrowserLLMEngine singleton so the ledger knows
 * which model is resident, how large it is, and can unload it when the
 * budget needs the room. Variant is `${backendId}:${modelId}`.
 *
 * A registered backend's model (lib/llm/backends/registry.ts, an `owner/name`
 * id) is a variant like any other. It holds no memory here, downloads nothing
 * and is not shared between tabs: the model is the backend's, somewhere else.
 */

import { claudePlan } from "@/lib/llm/backends/claude-plan-backend";
import { BrowserLLMEngine } from "../../llm/engine";
import { desktopLlm } from "../../llm/backends/desktop-llama-backend";
import { machineLlama } from "../../llm/backends/machine-llama-backend";
import { getModelById } from "../../llm/backends/model-catalog";
import { isOwnModelId } from "../../llm/backends/own-models";
import { SharedModelBackend } from "../../llm/backends/shared-backend";
import { isBuiltinLLMBackendId, isPluginLLMBackendId } from "../../llm/backends/registry";
import type { CompletionOptions, LLMBackendId, LLMBackendRef } from "../../llm/backends/types";
import { guardDownload, llmDownloadTarget } from "../download-consent";
import { estimateLlmBytes } from "../model-sizes";
import type { FamilySpec } from "../model-manager";
import { registerSharedTask } from "../shared-models/host";
import { GB, type FamilyEstimate } from "../types";

/**
 * The holder's half of one copy per browser: another tab's completion, run on
 * this tab's engine (lib/llm/backends/shared-backend.ts is the asking half).
 */
registerSharedTask("llm", "complete", (payload, ctx) => {
	const p = payload as { prompt: string; options?: CompletionOptions; images?: ArrayBuffer[] | null };
	return BrowserLLMEngine.getInstance().complete(p.prompt, {
		...(p.options ?? {}),
		...(p.images ? { images: p.images } : {}),
		signal: ctx.signal,
	});
});

/** `backend:modelId`, plus `@url` when a pasted GGUF stands in for the catalog file. */
export function llmVariant(backendId: LLMBackendRef, modelId: string, customGgufUrl?: string | null): string {
	const url = customGgufUrl && customGgufUrl !== modelId ? `@${customGgufUrl}` : "";
	return `${backendId}:${modelId}${url}`;
}

export function parseLlmVariant(
	variant: string | null,
): { backendId: LLMBackendRef | null; modelId: string; customGgufUrl: string | null } | null {
	if (!variant) return null;
	const idx = variant.indexOf(":");
	if (idx === -1) {
		const entry = getModelById(variant);
		return { backendId: entry?.backend ?? null, modelId: variant, customGgufUrl: null };
	}
	const backend = variant.slice(0, idx);
	let modelId = variant.slice(idx + 1);
	let customGgufUrl: string | null = null;
	const at = modelId.indexOf("@https://");
	if (at !== -1) {
		customGgufUrl = modelId.slice(at + 1);
		modelId = modelId.slice(0, at);
	}
	// A registered backend's `owner/name` has no colon in it, so it splits like a built-in's.
	const backendId: LLMBackendRef | null =
		backend === "wllama" || backend === "webllm" || backend === "remote" ? backend : isPluginLLMBackendId(backend) ? backend : null;
	return { backendId, modelId, customGgufUrl };
}

/** The variant the engine holds right now, or null when nothing is ready. */
export function currentLlmVariant(): string | null {
	const engine = BrowserLLMEngine.getInstance();
	if (engine.status !== "ready") return null;
	return llmVariant(engine.backendRef, engine.modelId, engine.customGgufUrl);
}

export const llmFamily: FamilySpec = {
	family: "llm",
	singleVariant: true,
	estimate: (variant, probe): FamilyEstimate => {
		const parsed = parseLlmVariant(variant);
		// A registered backend's model is not in this browser: it takes no room in the budget.
		if (parsed?.backendId && !isBuiltinLLMBackendId(parsed.backendId)) return { ramBytes: 0, vramBytes: 0 };
		const entry = parsed ? getModelById(parsed.modelId) : undefined;
		if (!entry) return { ramBytes: 2.5 * GB, vramBytes: 0 };
		const gpu =
			!!probe?.webgpu &&
			!probe.webgpu.software &&
			!probe.isMobile &&
			(parsed?.backendId === "webllm" || (probe.wasm.jspi && probe.wasm.memory64));
		return estimateLlmBytes(entry, { gpu });
	},
	load: async (variant, { onProgress, signal }) => {
		const parsed = parseLlmVariant(variant);
		if (!parsed) throw new Error("The LLM family needs a model id.");
		const entry = getModelById(parsed.modelId);
		// A pasted GGUF URL rides on the variant (or is its own model id); wllama
		// downloads it directly.
		const customUrl = parsed.customGgufUrl ?? (parsed.modelId.startsWith("https://") ? parsed.modelId : null);
		const backendId: LLMBackendRef | undefined = parsed.backendId ?? entry?.backend ?? (customUrl ? "wllama" : undefined);
		if (!backendId) throw new Error(`Unknown model: ${parsed.modelId}`);
		const engine = BrowserLLMEngine.getInstance();
		if (
			engine.status === "ready" &&
			!engine.usesSharedBackend &&
			engine.modelId === parsed.modelId &&
			engine.backendRef === backendId &&
			(engine.customGgufUrl ?? null) === customUrl
		) {
			return;
		}
		// The last word before a download: the acquire asked already (llm-session.ts);
		// a load that reached here another way may not fetch a model nobody agreed to.
		// A load for another tab while this tab's question is up waits for its answer.
		const target = llmDownloadTarget({ modelId: parsed.modelId, backendId, customGgufUrl: customUrl });
		if (target) await guardDownload(target, signal);
		engine.setBackendAndModel(backendId, parsed.modelId, customUrl);
		if (signal?.aborted) throw new Error("Stopped");
		await engine.initialize((pct, message) => onProgress({ pct, message }));
		if (engine.status !== "ready") throw new Error(engine.error ?? "Model failed to load");
	},
	unload: () => {
		BrowserLLMEngine.getInstance().dispose();
	},
	isLoaded: (variant) => {
		const cur = currentLlmVariant();
		return cur !== null && (variant === null || cur === variant);
	},
	share: {
		// A model on the GPU box, or in the llama-server of the desktop app or of a person's own machine, is not in this browser.
		enabled: (variant) => {
			const parsed = parseLlmVariant(variant);
			if (!parsed || parsed.backendId === "remote" || claudePlan()) return false;
			// A registered backend answers from its own place; each tab asks it itself.
			if (parsed.backendId && !isBuiltinLLMBackendId(parsed.backendId)) return false;
			return !((parsed.backendId ?? "wllama") === "wllama" && (desktopLlm() || machineLlama()) && !isOwnModelId(parsed.modelId));
		},
		attachRemote: (variant, remote) => {
			const parsed = parseLlmVariant(variant);
			if (!parsed) throw new Error("The LLM family needs a model id.");
			const entry = getModelById(parsed.modelId);
			const customUrl = parsed.customGgufUrl ?? (parsed.modelId.startsWith("https://") ? parsed.modelId : null);
			// Never a registered backend's variant: `enabled` above turns sharing off for those.
			const backendId: LLMBackendId = isBuiltinLLMBackendId(parsed.backendId) ? parsed.backendId : (entry?.backend ?? "wllama");
			BrowserLLMEngine.getInstance().attachSharedBackend(
				new SharedModelBackend({
					name: backendId,
					remote,
					label: entry?.label ?? parsed.modelId,
					retry: (prompt, options) => BrowserLLMEngine.getInstance().complete(prompt, options),
				}),
				backendId,
				parsed.modelId,
				customUrl,
			);
		},
		detachRemote: () => {
			const engine = BrowserLLMEngine.getInstance();
			if (engine.usesSharedBackend) engine.dispose();
		},
	},
};
