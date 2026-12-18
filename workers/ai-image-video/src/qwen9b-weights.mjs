/**
 * Baked in-Chrome Qwen 3.5 9B. The browser-editor image is the only one that
 * carries these files. Heartbeat advertises llm_qwen9b only when both exist
 * and the GPU gate has passed.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

const REPO = "mlc-ai/Qwen3.5-9B-q4f16_1-MLC";
const WASM = "Qwen3.5-9B-q4f16_1_cs1k-webgpu.wasm";

export function qwen9bWeightsPresent(
	root = process.env.HF_MODELS_DIR || "/opt/models",
) {
	const weights = join(root, REPO, "resolve", "main", "tensor-cache.json");
	const wasm = join(root, "mlc-wasm", WASM);
	return existsSync(weights) && existsSync(wasm);
}
