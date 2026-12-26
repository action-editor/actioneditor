/**
 * The `vlm` family: a small GGUF vision-language model with its projector,
 * on its own wllama worker, so loading it never swaps the Director's text
 * model out of the `llm` family. media_understand in the tab (describe, ask,
 * compare) leases it through the manager like every other family, so the
 * ledger counts it and the budget can refuse or make room.
 */

import { ClaudePlanBackend, claudePlan } from "../../llm/backends/claude-plan-backend";
import { MachineLlamaBackend, machineLlama } from "../../llm/backends/machine-llama-backend";
import { getModelById } from "../../llm/backends/model-catalog";
import { SharedModelBackend } from "../../llm/backends/shared-backend";
import type { CompletionOptions, LLMBackend } from "../../llm/backends/types";
import { estimateLlmBytes } from "../model-sizes";
import type { FamilySpec } from "../model-manager";
import { registerSharedTask } from "../shared-models/host";
import { GB, type FamilyEstimate } from "../types";

/**
 * The catalog id the family loads unless a variant names another vision entry.
 * Qwen3-VL 2B (~1.5 GB, Apache-2.0), the small sibling of the box's 8B. It
 * replaced Qwen2.5-VL 3B (~2.8 GB), whose Qwen Research License allows
 * research and evaluation only. On the same six pictures and the app's own
 * prompts the 2B answered each ask in about half the time, read on-screen
 * text the 3B missed, and told two dogs apart that the 3B called the same.
 * The 500M SmolVLM2 tried first answered true to every grammar-constrained
 * yes/no. A device without room gets the sign-up / upgrade prompt instead.
 */
export const VLM_DEFAULT_MODEL = "qwen3-vl-2b";
/**
 * The name saved with a caption Claude wrote (the Claude artifact, where
 * Claude looks at the pictures in the picture model's place): never the name
 * of the model it stands in for, so a row says what really made it.
 */
export const CLAUDE_PICTURE_MODEL = "claude";

let backend: LLMBackend | null = null;
let loadedId: string | null = null;
/** True while Claude answers in the loaded model's place. */
let byClaude = false;
/** Another tab's copy, while this realm uses it instead of loading its own (shared-models/). */
let remoteBackend: LLMBackend | null = null;
let remoteId: string | null = null;

/** The holder's half: another tab's picture question, on this tab's own copy. */
registerSharedTask("vlm", "complete", (payload, ctx) => {
	const p = payload as { prompt: string; options?: CompletionOptions; images?: ArrayBuffer[] | null };
	if (!backend) throw new Error("The picture model is not loaded.");
	return backend.complete(p.prompt, {
		...(p.options ?? {}),
		...(p.images ? { images: p.images } : {}),
		signal: ctx.signal,
	});
});

/** The vision entry a variant names, or the default; never a text model. */
export function vlmModelId(variant: string | null | undefined): string {
	const id = variant && getModelById(variant)?.vision ? variant : VLM_DEFAULT_MODEL;
	return id;
}

/** The loaded picture model's backend (or the proxy to another tab's copy), for a completion with images. */
export function vlmBackend(): LLMBackend {
	const b = remoteBackend ?? backend;
	if (!b) throw new Error("The picture model is not loaded.");
	return b;
}

/** What makes the answers now, as a caption is saved under it. */
export function vlmLoadedModelId(): string | null {
	return remoteId ?? (byClaude && loadedId ? CLAUDE_PICTURE_MODEL : loadedId);
}

export const vlmFamily: FamilySpec = {
	family: "vlm",
	singleVariant: true,
	estimate: (variant, probe): FamilyEstimate => {
		// Claude looks at the pictures (the Claude artifact): nothing is held on this device.
		if (claudePlan()) return { ramBytes: 0, vramBytes: 0 };
		const entry = getModelById(vlmModelId(variant));
		if (!entry) return { ramBytes: 1.2 * GB, vramBytes: 0 };
		const gpu =
			!!probe?.webgpu &&
			!probe.webgpu.software &&
			!probe.isMobile &&
			probe.wasm.jspi &&
			probe.wasm.memory64;
		return estimateLlmBytes(entry, { gpu });
	},
	load: async (variant, { onProgress, signal }) => {
		const id = vlmModelId(variant);
		if (backend && loadedId === id) return;
		if (claudePlan()) {
			await backend?.dispose();
			backend = new ClaudePlanBackend("wllama");
			loadedId = id;
			byClaude = true;
			return;
		}
		// A person's own machine with no graphics card runs it in its own program, many times faster.
		const next = machineLlama() ? new MachineLlamaBackend() : new (await import("../../llm/backends/wllama-backend")).WllamaBackend();
		if (backend) {
			await backend.dispose();
			backend = null;
			loadedId = null;
		}
		await next.initialize(id, (pct, message) => onProgress({ pct, message }), signal);
		if (signal?.aborted) {
			await next.dispose();
			throw new Error("Stopped");
		}
		backend = next;
		loadedId = id;
		byClaude = false;
	},
	unload: async () => {
		const cur = backend;
		backend = null;
		loadedId = null;
		byClaude = false;
		await cur?.dispose();
	},
	isLoaded: (variant) => backend !== null && (variant === null || vlmModelId(variant) === loadedId),
	share: {
		// Every page asks the machine's own program itself.
		enabled: () => !machineLlama(),
		attachRemote: (variant, remote) => {
			const id = vlmModelId(variant);
			remoteId = id;
			remoteBackend = new SharedModelBackend({
				name: "wllama",
				remote,
				label: getModelById(id)?.label ?? id,
				retry: (prompt, options) => vlmBackend().complete(prompt, options),
			});
		},
		detachRemote: () => {
			remoteBackend = null;
			remoteId = null;
		},
	},
};
