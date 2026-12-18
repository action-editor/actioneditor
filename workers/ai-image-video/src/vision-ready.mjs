/**
 * What the SaladCloud vision image must have on disk before it takes a job.
 * Everything is baked at build (workers/vision/Dockerfile): a Salad node can be
 * replaced before a download finishes, so nothing is left for after boot.
 * The Dockerfile's bake and this list are checked against each other in
 * test/salad-vision.test.ts.
 */

import { existsSync, statSync } from "node:fs";

/** Absolute paths, grouped by what reads them. */
export const VISION_IMAGE_FILES = Object.freeze({
	llama: ["/opt/llama/llama-server-cuda"],
	qwen3vl: [
		"/opt/llm/Qwen3VL-8B-Instruct-Q4_K_M.gguf",
		"/opt/llm/mmproj-Qwen3VL-8B-Instruct-F16.gguf",
	],
	index: [
		"/opt/vision-index/dinov2-small.onnx",
		"/opt/vision-index/yolos-tiny.onnx",
		"/opt/vision-index/ppocr-v4-det.onnx",
		"/opt/vision-index/ppocr-v4-rec.onnx",
		"/opt/vision-index/ppocr-v3-en-rec.onnx",
		"/opt/vision-index/ppocr-keys-v1.txt",
		"/opt/vision-index/ppocr-en-dict.txt",
	],
	clip: [
		"/opt/vision-index/clip-vit-b32-vision-q8.onnx",
		"/opt/vision-index/clip-vit-b32-text-q8.onnx",
		"/opt/vision-index/clip-vit-b32.tokenizer.json",
	],
	// bge-small-en-v1.5 for card meaning vectors (text-embed.mjs).
	textEmbed: [
		"/opt/vision-index/bge-small-en-v1.5.onnx",
		"/opt/vision-index/bge-small-en-v1.5.vocab.txt",
	],
	faces: [
		"/opt/vision-index/yunet.onnx",
		"/opt/vision-index/auraface.onnx",
	],
	nudenet: ["/opt/nsfw/marqo-nsfw-384.onnx"],
	tools: ["/usr/bin/ffmpeg"],
	markers: ["/opt/ec/image-family", "/opt/ec/no-language-mode"],
});

export const VISION_IMAGE_ALL_FILES = Object.freeze(
	Object.values(VISION_IMAGE_FILES).flat(),
);

/**
 * Optional: onnxruntime-node's CUDA provider and the cuDNN it loads. With
 * both, the index models that ask for the card get it; without, they fall
 * back to the CPU and the box still takes every job. /readyz reports it,
 * readiness does not depend on it.
 */
export const VISION_CUDA_FILES = Object.freeze([
	"/app/ai-image-video/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_cuda.so",
	"/usr/lib/x86_64-linux-gnu/libcudnn.so.9",
]);

/** @param {(path: string) => boolean} [exists] */
export function visionCudaAvailable(exists = existsSync) {
	return VISION_CUDA_FILES.every((path) => exists(path));
}

/** Files below this size are a login page or a failed download, not weights. */
const MIN_BYTES = { "/opt/nsfw/marqo-nsfw-384.onnx": 20_000_000 };

/**
 * @param {(path: string) => boolean} [exists]
 * @param {(path: string) => number} [size]
 */
export function visionMissingFiles(exists = existsSync, size = (p) => statSync(p).size) {
	const missing = [];
	for (const path of VISION_IMAGE_ALL_FILES) {
		if (!exists(path)) {
			missing.push(path);
			continue;
		}
		const min = MIN_BYTES[path];
		if (min) {
			try {
				if (size(path) < min) missing.push(path);
			} catch {
				missing.push(path);
			}
		}
	}
	return missing;
}

/**
 * The readiness /readyz reports and the loop checks before a claim: every
 * baked file is present. The card and llama-server are status, not blockers:
 * the index, OCR, CLIP, the nudity check and compare all run without them,
 * and a job that needs llama-server is simply not advertised while it is down
 * (visionToolNeedsLlm, the heartbeat's `vision`).
 */
export function visionReadiness({ gpuOk, llmReady, missing }) {
	const problems = (missing ?? []).map((file) => `missing ${file}`);
	return { ok: problems.length === 0, problems, gpu: gpuOk === true, llmServing: llmReady === true };
}

/** These answer through Qwen3-VL on llama-server. Everything else runs without it. */
const LLM_TOOLS = new Set(["media_understand", "queue_qc_render", "source_index_moments"]);

export function visionToolNeedsLlm(tool) {
	return LLM_TOOLS.has(tool);
}

/** Failed starts on the card before it is set aside for a while. */
export const CUDA_START_FAILURES = 2;
export const CUDA_RETRY_MS = 5 * 60_000;

/**
 * Captions on the CPU are opt in, until a measured speed says they are worth
 * it for long files: `VISION_CPU_CAPTIONS=1` on the container group.
 */
export function visionCpuCaptionsAllowed(env = process.env) {
	return env.VISION_CPU_CAPTIONS === "1";
}

/** Where llama-server should run now: "cuda", "cpu", or null for not at all. */
export function visionLlmBackend({ gpuOk, cudaFailures, cpuCaptions }) {
	if (gpuOk && cudaFailures < CUDA_START_FAILURES) return "cuda";
	return cpuCaptions ? "cpu" : null;
}

/**
 * Whether llama-server counts as serving after one check. A dead process ends
 * it at once. A live one has to miss three checks: a busy server can time out
 * a health call, and the capability should not flap over that.
 */
export function nextLlmServing(prev, { ok, alive }) {
	if (ok) return { serving: true, misses: 0 };
	if (!alive) return { serving: false, misses: 0 };
	const misses = prev.misses + 1;
	return { serving: prev.serving && misses < 3, misses };
}
