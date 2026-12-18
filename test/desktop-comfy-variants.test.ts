/**
 * Mac and AMD model variants (stage 4, D12): lib/desktop/comfy/variants.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildChecklist, type ComfyFacts, PLATFORM_SUPPORT } from "../lib/desktop/comfy/checklist";
import { featureById, LOCAL_AI_FEATURES, OUR_PACK_NODES } from "../lib/desktop/comfy/features";
import { THIRD_PARTY_PACKS } from "../lib/desktop/comfy/node-pack";
import { GGUF_SWAPS, GGUF_UNET_NODE, modelVariant, variantFiles, variantGraph, variantNodes } from "../lib/desktop/comfy/variants";
import { planWanI2v, wanBuiltinI2vGraph } from "../lib/desktop/comfy/wan-builtin";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");

test("Apple chips and AMD cards read GGUF/bf16; NVIDIA and the rest keep the boxes' fp8", () => {
	assert.equal(modelVariant("apple"), "gguf");
	assert.equal(modelVariant("amd"), "gguf");
	for (const p of ["nvidia-linux", "nvidia-windows", "intel", "cpu", "other"] as const) assert.equal(modelVariant(p), "fp8");
});

test("every swap is pinned: a revision in the URL, a SHA-256, an Apache-2.0 repo checked 2026-12-04, never fp8 or int8", () => {
	const repos = new Set<string>();
	for (const [from, swap] of Object.entries(GGUF_SWAPS)) {
		assert.match(from, /fp8/, from);
		assert.doesNotMatch(swap.file.name, /fp8|int8|nvfp4/i, swap.file.name);
		assert.match(swap.file.url, /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\//, swap.file.url);
		assert.match(swap.file.sha256 ?? "", /^[0-9a-f]{64}$/);
		assert.ok(swap.file.minBytes > 1e9);
		assert.equal(swap.gguf, swap.file.name.endsWith(".gguf"));
		if (swap.gguf) assert.match(swap.file.name, /Q5_K_M\.gguf$/, "D12: Q4–Q6, one quant everywhere");
		repos.add(swap.file.url.split("/").slice(3, 5).join("/"));
	}
	assert.deepEqual([...repos].sort(), [
		"Comfy-Org/Qwen-Image_ComfyUI",
		"Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		"QuantStack/Wan2.2-I2V-A14B-GGUF",
		"QuantStack/Wan2.2-S2V-14B-GGUF",
		"QuantStack/Wan2.2-T2V-A14B-GGUF",
		"black-forest-labs/FLUX.2-klein-4B",
		"city96/Qwen-Image-gguf",
	]);
	// Every fp8 file a built ComfyUI feature reads has a swap: nothing fp8 reaches a Mac.
	// Only features offered on an Apple chip or AMD card read the swaps (2511 is NVIDIA-only for now).
	for (const feature of LOCAL_AI_FEATURES.filter((f) => f.built && f.engine !== "helper" && (PLATFORM_SUPPORT[f.id]?.apple || PLATFORM_SUPPORT[f.id]?.amd))) {
		for (const file of variantFiles(feature.files, "gguf")) assert.doesNotMatch(file.name, /fp8/, `${feature.id}: ${file.name}`);
	}
	const gguf = THIRD_PARTY_PACKS.find((pack) => pack.id === "gguf");
	assert.deepEqual(gguf && { repo: gguf.repo, license: gguf.license }, { repo: "city96/ComfyUI-GGUF", license: "Apache-2.0" });
	assert.ok(OUR_PACK_NODES.includes(GGUF_UNET_NODE), "a missing GGUF loader asks for the pack, not a newer ComfyUI");
});

test("the graph keeps its shape: UNETLoader → UnetLoaderGGUF, text encoders renamed, the rest untouched", () => {
	const graph = wanBuiltinI2vGraph(planWanI2v({ imageWidth: 832, imageHeight: 480, seed: 1 }), "a.png") as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
	assert.equal(variantGraph(graph, "fp8"), graph);
	const mac = variantGraph(graph, "gguf");
	assert.deepEqual(mac["1"], { class_type: "UnetLoaderGGUF", inputs: { unet_name: "Wan2.2-I2V-A14B-HighNoise-Q5_K_M.gguf" } });
	assert.deepEqual(mac["2"], { class_type: "UnetLoaderGGUF", inputs: { unet_name: "Wan2.2-I2V-A14B-LowNoise-Q5_K_M.gguf" } });
	assert.equal(mac["5"].inputs.clip_name, "umt5_xxl_fp16.safetensors");
	assert.equal(mac["5"].inputs.type, "wan");
	assert.deepEqual(mac["3"], graph["3"]);
	assert.equal(graph["1"].class_type, "UNETLoader", "the original is not changed");
	const klein = variantGraph(JSON.parse(read("workers/ai-image-video/comfy/workflows/flux2_klein_edit.json")), "gguf") as typeof graph;
	assert.deepEqual(klein["1"].inputs, { unet_name: "flux-2-klein-4b.safetensors", weight_dtype: "default" });
	assert.equal(klein["1"].class_type, "UNETLoader");
	const qwen = variantGraph(JSON.parse(read("workers/ai-image-video/comfy/workflows/txt2img.json")), "gguf") as typeof graph;
	assert.equal(qwen["1"].class_type, "UnetLoaderGGUF");
	assert.equal(qwen["3"].inputs.clip_name, "qwen_2.5_vl_7b.safetensors");
});

test("the checklist on a Mac asks for the GGUF files and the GGUF pack, and calls Animate image Beta", () => {
	const facts = {
		version: "0.47.1",
		os: "posix",
		argv: [],
		folder: null,
		ramGb: 64,
		devices: [{ type: "mps", name: "mps", vramGb: 64 }],
		nodes: new Set(featureById("animate-image")?.nodes ?? []),
		models: {},
	} as unknown as ComfyFacts;
	const list = buildChecklist(facts);
	assert.equal(list.variant, "gguf");
	const row = list.rows.find((r) => r.id === "animate-image");
	assert.equal(row?.beta, true);
	assert.equal(row?.status, "download");
	assert.deepEqual(row?.missingFiles.map((f) => f.name).sort(), [
		"Wan2.2-I2V-A14B-HighNoise-Q5_K_M.gguf",
		"Wan2.2-I2V-A14B-LowNoise-Q5_K_M.gguf",
		"umt5_xxl_fp16.safetensors",
		"wan_2.1_vae.safetensors",
	]);
	assert.deepEqual(row?.missingNodes, [GGUF_UNET_NODE]);
	assert.deepEqual(variantNodes(["A"], featureById("edit-image")?.files ?? [], "gguf"), ["A"], "klein's bf16 needs no GGUF loader");
	// The desktop swaps every graph on its way to ComfyUI; a box never sets the hook.
	assert.match(read("desktop/src/comfy.ts"), /setPromptTransform\(\(graph: unknown\) => variantGraph\(graph, modelVariantNow\)\)/);
	assert.match(read("workers/ai-image-video/src/comfy-runtime.mjs"), /prompt: promptTransform \? promptTransform\(graph\) : graph/);
	assert.doesNotMatch(read("workers/ai-image-video/src/controller.mjs"), /setPromptTransform/);
});
