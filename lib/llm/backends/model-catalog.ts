/**
 * model-catalog.ts — Curated list of tested models for both backends.
 *
 * Each entry has a backend, download size, and a URL/ID for loading.
 * The default model is Qwen 3 0.6B (small, fast, good quality for analysis).
 *
 * A model the person added themselves (own-models.ts) is looked up here too,
 * and listed beside the catalog's in the pickers. No default and no fallback
 * in this file is ever one of those.
 */

import { type OwnModelJob, ownModelEntries, ownModelEntryById } from "./own-models";

export interface ModelEntry {
	/** Unique ID used in DB and UI. */
	id: string;
	/** Human-readable label. */
	label: string;
	/** Which backend this model runs on. */
	backend: "wllama" | "webllm" | "remote";
	/** Approximate download size (for UI). */
	sizeLabel: string;
	/** Parameter count (for UI). */
	parameterCount: string;
	/** Effective context window in tokens. Used to scale chunk sizes. */
	contextSize: number;
	/** GGUF download URL (wllama only). */
	ggufUrl?: string;
	/**
	 * The vision projector of a multimodal GGUF (wllama only). With it the
	 * model takes pictures (`CompletionOptions.images`); the `vlm` family
	 * loads these for media_understand in the tab. Such an entry is also
	 * `workerOnly`, so the text pickers never offer it.
	 */
	mmprojUrl?: string;
	/** Reads pictures: the `vlm` family's entries, never the text LLM's. */
	vision?: boolean;
	/** MLC model ID (webllm only). */
	mlcModelId?: string;
	/**
	 * Custom-model plumbing (webllm only). When a model is NOT in web-llm's
	 * `prebuiltAppConfig` (e.g. larger/newer MLC models), set these so the
	 * backend builds a one-off `appConfig` at load time instead of relying on
	 * the prebuilt list.
	 *
	 * - `mlcModelUrl`   HF weights repo (downloaded via `ModelRecord.model`).
	 * - `mlcModelLibFile` compiled inference lib filename in MLC's
	 *   `binary-mlc-llm-libs`. The backend prepends web-llm's
	 *   `modelLibURLPrefix + modelVersion`, so this auto-tracks the installed
	 *   web-llm runtime ABI (must be an ABI-matched, hosted lib).
	 * - `mlcRequiredFeatures` WebGPU features the lib needs (e.g. shader-f16).
	 * - `mlcVramMB`     VRAM hint for web-llm's loader.
	 * - `mlcContextWindow` cap the context window to bound KV-cache/VRAM
	 *   (these models ship huge native windows we don't need for short copy).
	 */
	mlcModelUrl?: string;
	mlcModelLibFile?: string;
	mlcRequiredFeatures?: string[];
	mlcVramMB?: number;
	mlcContextWindow?: number;
	/** Whether this is the recommended default. */
	recommended?: boolean;
	/**
	 * Hide from the user-facing model pickers. Used for heavy models that only
	 * make sense on the cloud worker (real GPU) — still resolvable by ID so the
	 * worker's task override can load it, but never offered to regular devices.
	 */
	workerOnly?: boolean;
	/**
	 * Whether this model is capable enough to write valid SVG markup for the
	 * AI SVG Graphics feature. Tiny models (e.g. 0.6B) cannot and are excluded
	 * from the SVG model picker.
	 */
	svgCapable?: boolean;
	/**
	 * A model the person added themselves (own-models.ts), with the jobs it is
	 * offered for: the ones its quality test passed (its size decides until there
	 * is one) and the ones the person switched on.
	 */
	own?: { jobs: Readonly<Record<OwnModelJob, boolean>> };
	/** Short description of strengths. */
	description: string;
}

export const DEFAULT_MODEL_ID = "qwen3-0.6b";
export const DEFAULT_BACKEND = "wllama" as const;

/**
 * Curated, tested models. Ordered by size (smallest first).
 *
 * wllama models use GGUF Q4_K_M quantization for a good balance of
 * quality and size. URLs point to HuggingFace direct download links.
 */
export const MODEL_CATALOG: ModelEntry[] = [
	// ─── wllama vision (GGUF + mmproj), the `vlm` family ──────────────────
	{
		id: "qwen3-vl-2b",
		label: "Qwen3-VL 2B",
		backend: "wllama",
		sizeLabel: "~1.5 GB",
		parameterCount: "2B",
		contextSize: 4096,
		ggufUrl:
			"https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/main/Qwen3VL-2B-Instruct-Q4_K_M.gguf",
		mmprojUrl:
			"https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/main/mmproj-Qwen3VL-2B-Instruct-Q8_0.gguf",
		vision: true,
		workerOnly: true,
		description: "The picture model for describe, ask, compare, objects and OCR in the tab: a desktop with room for 2 GB",
	},
	// ─── wllama (GGUF) ───────────────────────────────────────────────────
	{
		id: "qwen3-0.6b",
		label: "Qwen 3 0.6B",
		backend: "wllama",
		sizeLabel: "~400 MB",
		parameterCount: "0.6B",
		// 2048, as the default before it had: clip finding skips the quote
		// protocol below 4096 (MIN_QUOTE_LLM_CONTEXT) and cuts at pauses, which
		// is what a model this small is good for.
		contextSize: 2048,
		ggufUrl:
			"https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf",
		recommended: true,
		description: "Small and fast for clip analysis. Social copy needs a 4B model, or it runs on the language box",
	},
	{
		id: "qwen2.5-coder-1.5b",
		label: "Qwen2.5 Coder 1.5B",
		backend: "wllama",
		sizeLabel: "~1 GB",
		parameterCount: "1.5B",
		contextSize: 4096,
		ggufUrl:
			"https://huggingface.co/bartowski/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/main/Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf",
		svgCapable: true,
		description: "Code specialist — best small model for writing clean SVG markup",
	},
	{
		id: "qwen3-1.7b",
		label: "Qwen 3 1.7B",
		backend: "wllama",
		sizeLabel: "~1.1 GB",
		parameterCount: "1.7B",
		contextSize: 4096,
		ggufUrl:
			"https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf",
		description: "Higher quality analysis — good for detailed social meta",
	},
	{
		id: "phi3.5-mini-instruct",
		label: "Phi 3.5 Mini Instruct",
		backend: "wllama",
		sizeLabel: "~2.2 GB",
		parameterCount: "3.8B",
		contextSize: 8192,
		ggufUrl:
			"https://huggingface.co/bartowski/Phi-3.5-mini-instruct-GGUF/resolve/main/Phi-3.5-mini-instruct-Q4_K_M.gguf",
		description: "Microsoft's reasoning model — strong structured output",
	},
	// The AI Director's browser tier. Qwen 3.5 writes storyboards and picks
	// clips under a JSON schema (llama.cpp turns the schema into a grammar), with
	// thinking off. Runs on WebGPU where the browser has JSPI + Memory64, else on
	// the CPU through the vendored compat build. Needs about 6 GB of RAM.
	{
		id: "qwen3.5-4b",
		label: "Qwen 3.5 4B",
		backend: "wllama",
		sizeLabel: "~2.7 GB",
		parameterCount: "4B",
		contextSize: 8192,
		ggufUrl:
			"https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf",
		svgCapable: true,
		description: "AI Director in the browser — plans slideshows and clips to a JSON schema (needs 6+ GB RAM)",
	},
	// Google's Gemma 4, Apache 2.0; the Gemmas before it are not, and stay on
	// third-party/restricted-models.json. In scripts/model-compare (2026-12-27) it
	// kept up with Qwen 3.5 4B and 9B as the Director, was the only one whose posts
	// all passed, and was the slowest. It stays behind the 4B: getFallbackModel
	// takes the first of two models that are equally close.
	{
		id: "gemma-4-e4b",
		label: "Gemma 4 E4B",
		backend: "wllama",
		sizeLabel: "~5 GB",
		parameterCount: "4B",
		contextSize: 8192,
		ggufUrl:
			"https://huggingface.co/unsloth/gemma-4-E4B-it-GGUF/resolve/main/gemma-4-E4B-it-Q4_K_M.gguf",
		svgCapable: true,
		description: "Google's model — good at social posts, slower than Qwen 3.5 4B (needs a graphics card)",
	},

	// ─── webllm (MLC) — Qwen 3.5 on WebGPU ──────────────────────────────
	// Both are in web-llm 0.2.84's prebuilt list, so the loader's f16 -> f32
	// self-heal applies. The 4B is the WebGPU alternative to the wllama 4B when
	// a browser has WebGPU but wllama's GPU build will not load in it.
	{
		id: "Qwen3.5-4B-q4f16_1-MLC",
		label: "Qwen 3.5 4B (MLC, GPU)",
		backend: "webllm",
		sizeLabel: "~2.4 GB",
		parameterCount: "4B",
		contextSize: 4096,
		mlcModelId: "Qwen3.5-4B-q4f16_1-MLC",
		svgCapable: true,
		description: "WebGPU build of the AI Director's browser model (about 4 GB VRAM)",
	},
	// q4f16 weights ≈ 5.5 GB download; ~7–8 GB VRAM. Weights route through the
	// worker's HF cache/proxy on the editor box. Not `workerOnly`: an opt-in
	// choice for WebGPU-capable users too (the WebLLM picker is already gated
	// behind WebGPU support), but never a default.
	{
		id: "Qwen3.5-9B-q4f16_1-MLC",
		label: "Qwen 3.5 9B (MLC, GPU)",
		backend: "webllm",
		sizeLabel: "~5.5 GB",
		parameterCount: "9B",
		contextSize: 4096,
		mlcModelId: "Qwen3.5-9B-q4f16_1-MLC",
		svgCapable: true,
		description: "Highest-quality GPU model (WebGPU, 12 GB+ VRAM) — best social copy",
	},
	{
		id: "qwen38-27b",
		label: "Qwen 3.8 27B (worker llama-server)",
		backend: "remote",
		sizeLabel: "~17 GB",
		parameterCount: "27B",
		contextSize: 8192,
		workerOnly: true,
		svgCapable: true,
		description: "Clore llama-server Q4_K_M — never offered on phones",
	},
];

/** Smallest, most broadly compatible model — safe default for phones/low-RAM. */
export const MOBILE_SAFE_MODEL_ID = "qwen3-0.6b";

/**
 * Models removed from the catalog (Gemma 3 and Llama 3.2, for their licences),
 * each with the Qwen model that takes its place. A saved preference, or a box
 * on an image built before the removal, can still name one of these.
 */
export const RETIRED_MODEL_IDS: Readonly<Record<string, string>> = {
	"gemma3-270m-it": "qwen3-0.6b",
	"gemma3-1b-it": "qwen3-1.7b",
	"llama3.2-1b-instruct": "qwen3-1.7b",
	"gemma3-4b-it": "qwen3.5-4b",
	"llama3.2-3b-instruct": "qwen3.5-4b",
	"Llama-3.2-1B-Instruct-q4f16_1-MLC": "Qwen3.5-4B-q4f16_1-MLC",
	"Llama-3.2-3B-Instruct-q4f16_1-MLC": "Qwen3.5-4B-q4f16_1-MLC",
};

/** The catalog id a model id stands for today: itself, or its replacement when it was retired. */
export function currentModelId(id: string): string {
	return RETIRED_MODEL_IDS[id] ?? id;
}

/** Get a model entry by ID: the catalog's, or one the person added in this browser. A retired id resolves to its replacement. */
export function getModelById(id: string): ModelEntry | undefined {
	const wanted = currentModelId(id);
	return MODEL_CATALOG.find((m) => m.id === wanted) ?? ownModelEntryById(wanted);
}

/** Every model a person may pick on this device: the catalog's, then their own. */
export function pickableModels(): ModelEntry[] {
	return [...MODEL_CATALOG.filter((m) => !m.workerOnly), ...ownModelEntries()];
}

/** Parse a `sizeLabel` like "~180 MB" or "~1.1 GB" into megabytes (0 if unknown). */
export function parseModelSizeMb(entry: ModelEntry): number {
	const m = entry.sizeLabel.match(/([\d.]+)\s*(MB|GB)/i);
	if (!m) return 0;
	const n = parseFloat(m[1]);
	return m[2].toUpperCase() === "GB" ? n * 1024 : n;
}

/**
 * Heuristic: is this model likely too heavy to load safely on the device?
 * Loading roughly needs ~2x the download size in RAM. When `deviceMemoryGb` is
 * known, flag models whose estimated RAM exceeds ~50% of device memory. Safari/
 * iOS does not expose `navigator.deviceMemory`, so on mobile we fall back to a
 * conservative download-size cap.
 */
export function isModelHeavyForDevice(
	entry: ModelEntry,
	opts: { deviceMemoryGb?: number; isMobile: boolean },
): boolean {
	const sizeMb = parseModelSizeMb(entry);
	if (sizeMb <= 0) return false;
	if (opts.deviceMemoryGb != null) {
		return sizeMb * 2 > opts.deviceMemoryGb * 1024 * 0.5;
	}
	return opts.isMobile ? sizeMb > 500 : false;
}

/** Get all models for a specific backend, the person's own after the catalog's (excludes worker-only models). */
export function getModelsForBackend(backend: "wllama" | "webllm" | "remote"): ModelEntry[] {
	return pickableModels().filter((m) => m.backend === backend);
}

/** Default model id for the AI SVG Graphics feature (smallest svg-capable model). */
export const DEFAULT_SVG_MODEL_ID = "qwen2.5-coder-1.5b";

/**
 * Models capable of writing valid SVG markup (used by the AI SVG Graphics
 * picker). Tiny analysis models like Qwen 3 0.6B are intentionally excluded —
 * they can't draw and only produce the fallback shape.
 */
export function getSvgCapableModels(): ModelEntry[] {
	return MODEL_CATALOG.filter((m) => m.svgCapable && !m.workerOnly);
}

/**
 * Smallest in-browser model that can drive the director's MCP tools.
 * The name catalog is about 1,700 tokens. A 2,048 window cannot hold it.
 * 1B-class models have a 4,096 window, and they still miss the tool line
 * and the JSON. 3B is the first size here that follows that format.
 */
export const DIRECTOR_MCP_MIN_BILLION = 3;

/** True when this model can call MCP tools from the browser. One of the person's own goes by its quality test, once it had one. */
export function directorMcpBrowserModelOk(modelId: string | null | undefined): boolean {
	if (!modelId) return false;
	const entry = getModelById(modelId);
	if (!entry || entry.workerOnly || entry.backend === "remote") return false;
	if (entry.contextSize < 4096) return false;
	return entry.own?.jobs.director ?? parseParamCount(entry.parameterCount) >= DIRECTOR_MCP_MIN_BILLION;
}

/**
 * Schema-held JSON (the clip board, the storyboard writer) needs a model that
 * follows a numbered transcript and a 4096+ window. Smaller models keep the
 * quote protocol and the heuristics.
 */
export const STRUCTURED_OUTPUT_MIN_BILLION = 3;

/** True when this model can fill a JSON schema well enough to pick clips and write shots (an own model: by its test). */
export function structuredOutputModelOk(modelId: string | null | undefined): boolean {
	if (!modelId) return false;
	const entry = getModelById(modelId);
	if (!entry || entry.backend === "remote") return false;
	if (entry.contextSize < 4096) return false;
	return entry.own?.jobs.clips ?? parseParamCount(entry.parameterCount) >= STRUCTURED_OUTPUT_MIN_BILLION;
}

/** Social copy and clip ideas in a browser tab. Smaller models go to the 9B editor. */
export const SOCIAL_BROWSER_MIN_BILLION = 3;

/** True when this model is good enough to write social copy in the tab: by its size, or an own model by its test. */
export function socialBrowserModelOk(modelId: string | null | undefined): boolean {
	if (!modelId) return false;
	const entry = getModelById(modelId);
	if (!entry || entry.workerOnly) return false;
	return entry.own?.jobs.posts ?? parseParamCount(entry.parameterCount) >= SOCIAL_BROWSER_MIN_BILLION;
}

/** Parse parameter count string like "270M" or "1B" into a normalized number (in billions). */
function parseParamCount(s: string): number {
	const num = parseFloat(s);
	if (isNaN(num)) return 0;
	if (s.toUpperCase().includes("M")) return num / 1000;
	return num; // Assumes "B" or bare number = billions
}

/**
 * Both wllama builds cap WebAssembly memory at 4 GiB. On the CPU (no WebGPU
 * adapter, so n_gpu_layers 0) the weights, the KV cache and the compute
 * buffers all live in that heap, and a 3B+ model at its full batch size
 * outgrows it on the first answer: "(ABORT)", seen 2026-12-06 with the 4B on a
 * GPU-less Hugging Face Space. Such a run takes the phone's small-memory
 * settings (smaller batches, an 8-bit KV cache).
 */
export function wllamaCpuNeedsSmallMemory(modelId: string): boolean {
	const entry = getModelById(modelId);
	return Boolean(entry && entry.backend === "wllama" && parseParamCount(entry.parameterCount) >= 3);
}

/** Without a graphics card everything sits in the engine's own 4 GB, the text it reads included. */
export const CPU_MODEL_LIMIT = 3 * 1024 ** 3;

/** Whether a model runs on a graphics card only: every WebLLM build, and a GGUF file too large for the engine without one. */
export function needsGraphicsCard(entry: ModelEntry): boolean {
	return entry.backend === "webllm" || (entry.backend === "wllama" && parseModelSizeMb(entry) * 1024 ** 2 > CPU_MODEL_LIMIT);
}

/** Which of the two engines can use a graphics card here. wllama asks more of the browser than WebLLM does, and never uses a phone's. */
export interface GraphicsCardUse {
	webllm: boolean;
	wllama: boolean;
}

/** Whether this browser can hold the model, so that nobody downloads gigabytes for nothing. The person's own were looked at when they were added. */
export function runsHere(entry: ModelEntry, card: GraphicsCardUse): boolean {
	if (entry.own || !needsGraphicsCard(entry)) return true;
	return entry.backend === "webllm" ? card.webllm : card.wllama;
}

/**
 * Find the best equivalent model on the other backend (for fallback). None for
 * a model the person added themselves: when that one does not run, they are
 * told so, and no other model answers under its name.
 */
export function getFallbackModel(currentModelId: string): ModelEntry | undefined {
	const current = getModelById(currentModelId);
	if (!current || current.own) return undefined;

	const otherBackend = current.backend === "wllama" ? "webllm" : "wllama";
	const otherModels = getModelsForBackend(otherBackend).filter((m) => !m.own);

	// Find closest by parameter count (normalized to billions)
	const currentParams = parseParamCount(current.parameterCount);
	let best: ModelEntry | undefined;
	let bestDiff = Infinity;

	for (const m of otherModels) {
		const diff = Math.abs(parseParamCount(m.parameterCount) - currentParams);
		if (diff < bestDiff) {
			bestDiff = diff;
			best = m;
		}
	}

	return best;
}
