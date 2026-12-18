/**
 * How many bytes each family costs while resident.
 *
 * Tables, refined by measurement: the manager replaces a table figure with the
 * bytes a load actually reported (`{loaded,total}` from the model caches) and
 * marks the entry measured. The LLM is sized from the catalog entry plus its
 * KV cache; everything else is a constant per variant.
 */

import {
	type ModelEntry,
	getModelById,
	parseModelSizeMb,
} from "../llm/backends/model-catalog";
import { type FamilyEstimate, GB, MB, type ModelFamily } from "./types";

/** Resident bytes by family and variant. `default` covers an unknown variant. */
const TABLE: Record<ModelFamily, Record<string, FamilyEstimate>> = {
	llm: { default: { ramBytes: 2.5 * GB, vramBytes: 0 } },
	kokoro: {
		// Kokoro-82M q8 weights (~92 MB) plus voices, the ORT runtime and one
		// worker heap. The main-thread copy costs the same again.
		default: { ramBytes: 350 * MB, vramBytes: 0 },
	},
	whisper: {
		tiny: { ramBytes: 200 * MB, vramBytes: 0 },
		base: { ramBytes: 320 * MB, vramBytes: 0 },
		small: { ramBytes: 700 * MB, vramBytes: 0 },
		"distil-small": { ramBytes: 600 * MB, vramBytes: 0 },
		default: { ramBytes: 700 * MB, vramBytes: 0 },
	},
	chatterbox: {
		default: { ramBytes: 700 * MB, vramBytes: 1.2 * GB, peakRamBytes: 2 * GB },
	},
	"talking-portrait": {
		lite: { ramBytes: 200 * MB, vramBytes: 150 * MB },
		default: { ramBytes: 400 * MB, vramBytes: 800 * MB },
	},
	"mediapipe-segmenter": { default: { ramBytes: 60 * MB, vramBytes: 20 * MB } },
	"mediapipe-face": { default: { ramBytes: 40 * MB, vramBytes: 10 * MB } },
	"mediapipe-object": { default: { ramBytes: 50 * MB, vramBytes: 10 * MB } },
	"mediapipe-pose": { default: { ramBytes: 60 * MB, vramBytes: 20 * MB } },
	clip: { default: { ramBytes: 350 * MB, vramBytes: 0 } },
	// A GGUF vision-language model with its projector; sized from the catalog
	// entry like the LLM when the variant names one.
	vlm: { default: { ramBytes: 3.5 * GB, vramBytes: 0 } },
	tesseract: { default: { ramBytes: 90 * MB, vramBytes: 0 } },
	ffmpeg: {
		default: { ramBytes: 150 * MB, vramBytes: 0, peakRamBytes: 1 * GB },
	},
	translate: {
		"opus-mt": { ramBytes: 110 * MB, vramBytes: 0 },
		// M2M100 418M int8: the two weight files are 632 MB and stay in wasm memory. Not measured in a tab.
		m2m100: { ramBytes: 640 * MB, vramBytes: 0 },
		default: { ramBytes: 110 * MB, vramBytes: 0 },
	},
	ocr: { default: { ramBytes: 70 * MB, vramBytes: 0 } },
	detector: { default: { ramBytes: 70 * MB, vramBytes: 0 } },
	dino: { default: { ramBytes: 160 * MB, vramBytes: 0 } },
	"face-embed": { default: { ramBytes: 350 * MB, vramBytes: 0 } },
	"segment-embed": { default: { ramBytes: 450 * MB, vramBytes: 0 } },
	nudenet: { default: { ramBytes: 80 * MB, vramBytes: 0 } },
	// snowflake-arctic-embed-m-v2.0 8-bit on wasm (packages/actioneditor-editor/services/browser-text-embed):
	// a 311 MB model and a 17 MB tokenizer. Node held 550 to 860 MB with it
	// loaded (2026-12-18); while loading, the file's bytes and the session's
	// copy are both held.
	"text-embed": { default: { ramBytes: 600 * MB, vramBytes: 0, peakRamBytes: 1200 * MB } },
	// The sherpa-onnx voice separator (public/lib/sherpa-speakers/): its wasm
	// heap starts at 512 MiB (measured in Chrome 2026-11-20, unchanged by a
	// 33 s separation; it may grow, up to 2 GiB, on a long piece), and the
	// 6 MB segmentation and 40 MB TitaNet models in its file system. The peak
	// adds the model files on their way in and a five-minute piece of 16 kHz
	// sound (19 MB) with its copies.
	speakers: { default: { ramBytes: 560 * MB, vramBytes: 0, peakRamBytes: 680 * MB } },
};

/** Variant prefix match for translate pairs ("opus-mt-en-de" → opus-mt) and Whisper ids. */
function variantKey(family: ModelFamily, variant: string | null): string {
	if (!variant) return "default";
	const table = TABLE[family];
	if (table[variant]) return variant;
	const v = variant.toLowerCase();
	for (const key of Object.keys(table)) {
		if (key !== "default" && v.includes(key)) return key;
	}
	return "default";
}

export interface LlmSizingContext {
	/** The model will run its weights on the GPU (wllama GPU build or WebLLM). */
	gpu: boolean;
	/** Context tokens the session will be created with. */
	contextTokens?: number;
}

/** Runtime overhead for the wasm module, tokenizer and worker outside the weights. */
export const LLM_RUNTIME_BYTES = 256 * MB;
/** KV cache bytes per token for a 4B-class model at q8 KV; scaled by parameter count. */
const KV_BYTES_PER_TOKEN_PER_BILLION = 24 * 1024;

function parameterBillions(entry: ModelEntry): number {
	const m = /([\d.]+)\s*([bm])/i.exec(entry.parameterCount);
	if (!m) return 1;
	const n = Number.parseFloat(m[1]);
	if (!Number.isFinite(n)) return 1;
	return m[2].toLowerCase() === "m" ? n / 1000 : n;
}

/** Resident bytes for a catalog model: weights, KV cache for the context, and the runtime. */
export function estimateLlmBytes(
	entry: ModelEntry,
	ctx: LlmSizingContext,
): FamilyEstimate {
	const weights = parseModelSizeMb(entry) * MB;
	const tokens = ctx.contextTokens ?? entry.contextSize ?? 4096;
	const kv = Math.round(
		parameterBillions(entry) * KV_BYTES_PER_TOKEN_PER_BILLION * tokens,
	);
	if (ctx.gpu) {
		return { ramBytes: LLM_RUNTIME_BYTES, vramBytes: weights + kv };
	}
	return { ramBytes: weights + kv + LLM_RUNTIME_BYTES, vramBytes: 0 };
}

/**
 * Table estimate for a family and variant. The LLM variant is `${backend}:${modelId}`
 * or a bare model id; unknown ids fall back to the 2.5 GB default.
 */
export function estimateFamilyBytes(
	family: ModelFamily,
	variant: string | null,
	ctx: { gpu: boolean; contextTokens?: number } = { gpu: false },
): FamilyEstimate {
	if ((family === "llm" || family === "vlm") && variant) {
		const modelId = variant.includes(":")
			? variant.slice(variant.indexOf(":") + 1)
			: variant;
		const entry = getModelById(modelId);
		if (entry) return estimateLlmBytes(entry, ctx);
	}
	const table = TABLE[family];
	const est = table[variantKey(family, variant)] ?? table.default;
	if (ctx.gpu || est.vramBytes === 0) return { ...est };
	// No usable GPU: a WebGPU family's weights land in wasm memory instead.
	return {
		ramBytes: est.ramBytes + est.vramBytes,
		vramBytes: 0,
		peakRamBytes: est.peakRamBytes,
	};
}

// ─── Tool → family mapping (shared by the tab filter and the server router) ──

const TOOL_FAMILIES: Record<string, ModelFamily[]> = {
	source_transcribe: ["whisper"],
	project_transcribe: ["whisper"],
	editor_captions_from_audio: ["whisper"],
	generate_social_meta: ["llm"],
	clip_generate_ideas: ["llm"],
	editor_generate_portrait: ["talking-portrait"],
	editor_add_voiceover: ["kokoro"],
	template_render_audio: ["kokoro"],
	translate: ["translate"],
	// The four the browser tier loads.
	source_index_vision: ["ocr", "detector", "dino", "face-embed"],
	// Who is talking: the index worker for the faces, and the voice separator
	// (the `speakers` family), let go after the job unless another tab is using it.
	source_index_speakers: ["ocr", "detector", "dino", "face-embed", "speakers"],
	// Sentence windows and their search use CLIP, here and on a box.
	source_index_segments: ["clip"],
	source_search_vision: ["clip"],
	// Card meaning vectors: snowflake-arctic-embed-m-v2.0, in a tab (lib/text-embed/cards-job.ts).
	source_embed_cards: ["text-embed"],
	// media_understand in the tab: a small GGUF VLM through wllama.
	media_understand: ["vlm"],
	// Scene captions for search: the same VLM over each keyframe.
	source_index_moments: ["vlm"],
	// Layout QC: the nudity check on the grid, the VLM on three stills (PP-OCR only with beats).
	queue_qc_render: ["nudenet", "vlm"],
	// The compare: the nudity check plus the face models of the index worker.
	editor_compare_media: ["nudenet", "ocr", "detector", "dino", "face-embed"],
};

/** Families a tool's browser handler loads, or an empty list for light tools. */
export function familiesForTool(tool: string): ModelFamily[] {
	return TOOL_FAMILIES[tool] ?? [];
}

/**
 * Bytes a tool's models need resident, for the server's budget-aware routing.
 * `llmBytes` is what the device reported for its chosen LLM, when it did.
 */
export function toolModelBytes(
	tool: string,
	opts: { llmBytes?: number | null; ready?: readonly string[] | null } = {},
): number {
	const families = familiesForTool(tool);
	let total = 0;
	for (const family of families) {
		// A family the tab already holds costs nothing more.
		if (opts.ready?.some((k) => k === family || k.startsWith(`${family}:`))) continue;
		if (family === "llm") {
			total +=
				typeof opts.llmBytes === "number" && opts.llmBytes > 0
					? opts.llmBytes
					: 3 * GB;
			continue;
		}
		const est = TABLE[family].default;
		total += est.ramBytes + est.vramBytes;
	}
	return total;
}
