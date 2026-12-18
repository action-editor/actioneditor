/**
 * What a browser-editor replica must have before /readyz returns 200.
 *
 * Salad drops machines and starts a new one from the same group. The new
 * process has to find every weight in the image and the same env the group
 * injected. A miss stays 503 so the startup probe reallocates.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_LLM_FILE = "unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf";
const LEGACY_DEFAULT_LLM_FILE =
	"lmstudio-community/gemma-3-270m-it-GGUF/resolve/main/gemma-3-270m-it-Q4_K_M.gguf";

/**
 * An image built before Gemma was removed baked that file in place of the
 * Qwen 0.6B one. Its Chrome fetches the Qwen file on first use, so the box is
 * still ready.
 */
function bakedFilePresent(root, rel) {
	if (existsSync(join(root, rel))) return true;
	return rel === DEFAULT_LLM_FILE && existsSync(join(root, LEGACY_DEFAULT_LLM_FILE));
}

/** Every editor tier and the vision image, including whisper-small.en_timestamped. */
export const BROWSER_EDITOR_CORE_FILES = [
	"onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/model_quantized.onnx",
	"unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf",
];

/** Every editor tier and the vision image. WebGPU loads the fp32 encoder and the q4 decoder. */
export const BROWSER_EDITOR_SMALL_FILES = [
	"onnx-community/whisper-small.en_timestamped/resolve/main/onnx/encoder_model.onnx",
	"onnx-community/whisper-small.en_timestamped/resolve/main/onnx/encoder_model_quantized.onnx",
	"onnx-community/whisper-small.en_timestamped/resolve/main/onnx/decoder_model_merged_q4.onnx",
	"onnx-community/whisper-small.en_timestamped/resolve/main/onnx/decoder_model_merged_quantized.onnx",
];

/** Qwen 3.5 9B (the qwen9b tier). Paths under HF_MODELS_DIR; the wasm lives beside that tree. */
export const QWEN9B_FILES = [
	"mlc-ai/Qwen3.5-9B-q4f16_1-MLC/resolve/main/tensor-cache.json",
	"mlc-ai/Qwen3.5-9B-q4f16_1-MLC/resolve/main/params_shard_0.bin",
	"mlc-ai/Qwen3.5-9B-q4f16_1-MLC/resolve/main/params_shard_1.bin",
];
export const QWEN9B_WASM = "mlc-wasm/Qwen3.5-9B-q4f16_1_cs1k-webgpu.wasm";

/** Qwen 3.5 4B (the qwen4b tier, 8 GB cards). 78 shards; the last one proves the download finished. */
export const QWEN4B_FILES = [
	"mlc-ai/Qwen3.5-4B-q4f16_1-MLC/resolve/main/tensor-cache.json",
	"mlc-ai/Qwen3.5-4B-q4f16_1-MLC/resolve/main/params_shard_0.bin",
	"mlc-ai/Qwen3.5-4B-q4f16_1-MLC/resolve/main/params_shard_77.bin",
];
export const QWEN4B_WASM = "mlc-wasm/Qwen3.5-4B-q4f16_1_cs1k-webgpu.wasm";

/** Voice clones: the 9B and 4B tiers, not the 0.6B tier (an 8 GB floor). */
export const BROWSER_EDITOR_STUDIO_FILES = [
	"onnx-community/chatterbox-ONNX/resolve/main/onnx/language_model_q4f16.onnx",
	"onnx-community/chatterbox-ONNX/resolve/main/onnx/language_model_q4f16.onnx_data",
	"onnx-community/chatterbox-ONNX/resolve/main/onnx/speech_encoder.onnx_data",
	"onnx-community/chatterbox-ONNX/resolve/main/onnx/conditional_decoder.onnx_data",
];

/** The qwen9b tier's full list. Kept under its old name for the scripts that import it. */
export const BROWSER_EDITOR_BAKE_FILES = [
	...QWEN9B_FILES,
	...BROWSER_EDITOR_STUDIO_FILES,
	...BROWSER_EDITOR_SMALL_FILES,
	...BROWSER_EDITOR_CORE_FILES,
];


/**
 * What each editor tier needs on disk. `wasm` is the WebLLM library for the
 * tier's model, fetched beside the Hugging Face tree.
 *
 * @param {string | null | undefined} tier
 * @returns {{ files: string[], wasm: string | null }}
 */
export function browserEditorTierFiles(tier) {
	switch (tier) {
		case "qwen4b":
			return {
				files: [
					...QWEN4B_FILES,
					...BROWSER_EDITOR_STUDIO_FILES,
					...BROWSER_EDITOR_SMALL_FILES,
					...BROWSER_EDITOR_CORE_FILES,
				],
				wasm: QWEN4B_WASM,
			};
		case "gemma270m":
			return {
				files: [...BROWSER_EDITOR_CORE_FILES, ...BROWSER_EDITOR_SMALL_FILES],
				wasm: null,
			};
		default:
			return { files: BROWSER_EDITOR_BAKE_FILES, wasm: QWEN9B_WASM };
	}
}

/** Chrome bake shared with the 3060 editor, without the Qwen 9B shards or wasm. */
export const BROWSER_EDITOR_VISION_CHROME_FILES = BROWSER_EDITOR_BAKE_FILES.filter(
	(rel) => !rel.includes("Qwen3.5-9B"),
);

/** Absolute paths. */
export const BROWSER_EDITOR_VISION_ABS_FILES = [
	"/opt/llama/llama-server",
	"/opt/llm/Qwen3VL-8B-Instruct-Q4_K_M.gguf",
	"/opt/llm/mmproj-Qwen3VL-8B-Instruct-F16.gguf",
	"/opt/vision-index/dinov2-small.onnx",
	"/opt/vision-index/yolos-tiny.onnx",
	"/opt/vision-index/clip-vit-b32-vision-q8.onnx",
	"/opt/vision-index/clip-vit-b32-text-q8.onnx",
	"/opt/vision-index/clip-vit-b32.tokenizer.json",
	"/opt/vision-index/yunet.onnx",
	"/opt/vision-index/auraface.onnx",
	"/usr/bin/ffmpeg",
	"/opt/ec/no-language-mode",
];

/** Whisper the full and vision editors use when the Salad transcribe image is down. */
export function whisperWeightsPresent(root = process.env.HF_MODELS_DIR || "/opt/models") {
	return BROWSER_EDITOR_SMALL_FILES.every((rel) => existsSync(join(root, rel)));
}

/** Kokoro the editor tab speaks narrated slides with. Reported as `tts` on the heartbeat. */
export function kokoroWeightsPresent(root = process.env.HF_MODELS_DIR || "/opt/models") {
	return existsSync(join(root, BROWSER_EDITOR_CORE_FILES[0]));
}

/** A portal placeholder like `<set-in-salad-portal>` is not a configured secret. */
export function secretConfigured(value) {
	const text = String(value ?? "").trim();
	if (!text) return false;
	if (text.startsWith("<") && text.endsWith(">")) return false;
	return true;
}

/**
 * `kind` is the old string form ("full" | "light" | "vision") or
 * `{ family, tier }`. "full" is the qwen9b tier and "light" the gemma270m tier.
 *
 * @param {string} [root]
 * @param {string | { family?: string | null, tier?: string | null }} [kind]
 */
export function browserEditorTarget(kind = "full") {
	if (kind && typeof kind === "object") {
		const family = kind.family ?? "browser-editor";
		if (family === "vision") return { family: "vision", tier: null };
		return { family: "browser-editor", tier: kind.tier ?? "qwen9b" };
	}
	if (kind === "vision") return { family: "vision", tier: null };
	if (kind === "light") return { family: "browser-editor", tier: "gemma270m" };
	return { family: "browser-editor", tier: "qwen9b" };
}

/**
 * @param {string} [root]
 * @param {string | { family?: string | null, tier?: string | null }} [kind]
 */
export function browserEditorMissingFiles(
	root = process.env.HF_MODELS_DIR || "/opt/models",
	kind = "full",
) {
	const target = browserEditorTarget(kind);
	const missing = [];
	if (target.family === "vision") {
		for (const rel of BROWSER_EDITOR_VISION_CHROME_FILES) {
			if (!bakedFilePresent(root, rel)) missing.push(rel);
		}
		for (const abs of BROWSER_EDITOR_VISION_ABS_FILES) {
			if (!existsSync(abs)) missing.push(abs);
		}
		return missing;
	}
	const { files, wasm } = browserEditorTierFiles(target.tier);
	for (const rel of files) {
		if (!bakedFilePresent(root, rel)) missing.push(rel);
	}
	if (wasm && !existsSync(join(root, wasm))) missing.push(wasm);
	return missing;
}

/**
 * Group-level env a replacement machine must already have. Hardware is a
 * separate check (nvidia-smi + shader-f16).
 */
export function browserEditorConfigProblems(env = process.env) {
	const problems = [];
	if (!String(env.WORKER_APP_BASE_URL ?? "").trim()) {
		problems.push("WORKER_APP_BASE_URL");
	}
	const controlReady = secretConfigured(env.SALAD_CONTROL_TOKEN);
	const restReady = secretConfigured(env.WORKER_REST_API_KEYS);
	if (!controlReady) problems.push("SALAD_CONTROL_TOKEN");
	// Salad sets a REST key in the portal. Clore authenticates with the
	// control token, and /v1/llm already accepts that token.
	if (!restReady && !controlReady) problems.push("WORKER_REST_API_KEYS");
	return problems;
}

/**
 * @param {{
 *   root?: string,
 *   env?: Record<string, string | undefined>,
 *   gpuPass?: boolean,
 *   kind?: string,
 *   family?: string | null,
 *   tier?: string | null,
 * }} [input]
 */
export function browserEditorReady({
	root,
	env = process.env,
	gpuPass,
	kind,
	family,
	tier,
} = {}) {
	const target = kind ?? (family || tier ? { family, tier } : "full");
	const missingFiles = browserEditorMissingFiles(root, target);
	const configProblems = browserEditorConfigProblems(env);
	const hardware = gpuPass === true ? [] : ["gpu"];
	const problems = [
		...hardware,
		...configProblems,
		...missingFiles.map((file) => `missing ${file}`),
	];
	return { ok: problems.length === 0, problems };
}
