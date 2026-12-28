/**
 * third-party/restricted-models.json lists model files this project must not
 * host, mirror or re-serve. Nothing the product still downloads may be on it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { MODEL_CATALOG } from "../lib/llm/backends/model-catalog";
import { restrictedReason } from "../scripts/licenses/restricted-models.mjs";
import { STACK } from "../workers/ai-image-video/src/stack-plan.mjs";

test("no model the boxes download is restricted", () => {
	const hits = (STACK as Array<{ id: string; repo?: string; hfPath?: string }>)
		.filter((row) => row.repo)
		.map((row) => ({ id: row.id, reason: restrictedReason(`${row.repo}/resolve/x/${row.hfPath ?? ""}`) }))
		.filter((h) => h.reason);
	assert.deepEqual(hits, []);
});

test("no model in the writing catalog is restricted", () => {
	const hits = MODEL_CATALOG.flatMap((m) =>
		[m.id, m.ggufUrl, m.mmprojUrl, m.mlcModelId, (m as { mlcModelUrl?: string }).mlcModelUrl, (m as { hfRepo?: string }).hfRepo]
			.filter((v): v is string => typeof v === "string")
			.map((v) => ({ id: m.id, v, reason: restrictedReason(`${v.replace(/^https:\/\/huggingface\.co\//, "")}/`) }))
			.filter((h) => h.reason),
	);
	assert.deepEqual(hits, []);
});

test("the list catches what it is for", () => {
	assert.ok(restrictedReason("notAI-tech/NudeNet/resolve/v3.4-weights/320n.onnx"));
	assert.ok(restrictedReason("PIA-SPACE-LAB/dinov3-vitl-pretrain-lvd1689m/resolve/main/model.safetensors"));
	assert.ok(restrictedReason("ByteDance/LatentSync-1.6/resolve/main/latentsync_unet.pt"));
	assert.ok(restrictedReason("Xenova/nllb-200-distilled-600M/resolve/main/onnx/encoder_model.onnx"));
	assert.ok(restrictedReason("onnx-community/gemma-3-1b-it-ONNX/resolve/main/config.json"));
	assert.ok(restrictedReason("onnx-community/Llama-3.2-1B-Instruct/resolve/main/config.json"));
	// Google put Gemma 4 under Apache 2.0; its earlier Gemmas, and models made from them, stay out.
	for (const older of ["google/gemma-3-4b-it", "google/gemma-2-2b-it", "google/codegemma-2b", "lmstudio-community/gemma-3-270m-it-GGUF", "someone/gemma-3-and-gemma-4-merged"]) {
		assert.ok(restrictedReason(`${older}/resolve/main/x`), older);
	}
	assert.equal(restrictedReason("google/gemma-4-E4B-it/resolve/main/model.safetensors"), null);
	assert.equal(restrictedReason("unsloth/gemma-4-E4B-it-GGUF/resolve/main/gemma-4-E4B-it-Q4_K_M.gguf"), null);
	assert.equal(restrictedReason("ICIJ/nsfw-image-detection-384-onnx/resolve/4f63fac/marqo-nsfw-384.onnx"), null);
	assert.equal(restrictedReason("unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf"), null);
	assert.equal(restrictedReason("stabilityai/sd-vae-ft-mse/resolve/main/config.json"), null);
	assert.equal(restrictedReason("ngxson/wllama/resolve/main/x"), null);
	assert.ok(restrictedReason("Comfy-Org/flux2-dev/resolve/main/split_files/vae/flux2-vae.safetensors"));
	assert.ok(restrictedReason("black-forest-labs/FLUX.2-dev/resolve/main/ae.safetensors"));
	assert.equal(
		restrictedReason("Comfy-Org/flux2-klein-4B/resolve/5b3abca/split_files/vae/flux2-vae.safetensors"),
		null,
	);
	assert.equal(restrictedReason("black-forest-labs/FLUX.2-klein-4b-fp8/resolve/main/x"), null);
	assert.ok(restrictedReason("zllrunning/face-makeup.PyTorch/resolve/8917ca1/cp/79999_iter.pth"));
});
