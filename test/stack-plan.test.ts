/**
 * One inventory: browser bake, Comfy code, and first-boot bundles.
 * A companion that lives in only one installer is how boxes shipped half-ready.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(resolve(here, "..", rel), "utf8");

const PLAN = "../workers/ai-image-video/src/stack-plan.mjs";

async function loadPlan() {
	return (await import(`${PLAN}?t=${Math.random()}`)) as typeof import("../workers/ai-image-video/src/stack-plan.mjs");
}

test("core repos are exactly the image-core rows", async () => {
	const plan = await loadPlan();
	const fromRows = new Set(
		plan.STACK.filter(
			(e): e is typeof e & { repo: string } =>
				e.phase === "image-core" && typeof e.repo === "string",
		).map((e) => e.repo),
	);
	assert.deepEqual([...plan.CORE_REPOS].sort(), [...fromRows].sort());
});

test("a required Comfy bundle is a closed set, not a lone unet", async () => {
	const plan = await loadPlan();
	const required = plan.requiredBundles();
	assert.ok(!required.includes("hunyuan3d"), "Hunyuan3D is removed");
	assert.ok(required.includes("trellis"));
	assert.ok(required.includes("qwen-image"));
	assert.ok(required.includes("flux2-klein"));
	assert.ok(!required.includes("qwen-image-edit"), "compose is klein only since 2026-11-16");
	assert.ok(!required.includes("qwen-image-21"));
	assert.ok(!required.includes("sdxl"), "SDXL is removed");
	assert.equal(plan.bundleEntries("sdxl").length, 0);
	assert.equal(plan.bundleEntries("hunyuan3d").length, 0);
	assert.equal(plan.bundleEntries("hunyuanvideo15").length, 0);
	assert.equal(plan.bundleEntries("musetalk").length, 0, "MuseTalk is removed (HDTF): S2V is the only lip-sync");
	assert.ok(!required.includes("mia"), "the rig is built into the worker");
	assert.ok(!required.includes("wan-i2v-14b"), "14B is first-boot --bundle, not default required");
	assert.ok(!required.includes("wan-t2v-14b"));
	assert.ok(!required.includes("wan-s2v-14b"), "S2V is a first-boot --bundle like the I2V pair");
	assert.ok(!required.includes("ambient-beds"), "CC loops are optional; talking still works without them");
	assert.deepEqual(plan.FIRST_BOOT_BACKGROUND_ORDER, [
		"realesrgan",
		"ambient-beds",
		"qwen-image",
		"flux2-klein",
		"trellis",
		"wan-i2v-14b",
		// Every spoken line: the only lip-sync since MuseTalk was removed.
		"wan-s2v-14b",
		"wan-t2v-14b",
		// Small, and useless before the experts it accelerates have landed.
		"wan-draft-lora",
		// The callers' model choices (2026-12-07): last, pulled forward by a job that names one.
		"qwen-image-edit",
		"wan-ti2v-5b",
	]);
	assert.ok(
		plan.FIRST_BOOT_BACKGROUND_ORDER.indexOf("wan-draft-lora") >
			plan.FIRST_BOOT_BACKGROUND_ORDER.indexOf("wan-t2v-14b"),
		"the 4-step LoRA cannot accelerate experts that have not arrived",
	);
	const wanI = plan.FIRST_BOOT_BACKGROUND_ORDER.indexOf("wan-i2v-14b");
	const wanT = plan.FIRST_BOOT_BACKGROUND_ORDER.indexOf("wan-t2v-14b");
	assert.ok(wanI > plan.FIRST_BOOT_BACKGROUND_ORDER.indexOf("flux2-klein"));
	assert.ok(
		plan.FIRST_BOOT_BACKGROUND_ORDER.indexOf("flux2-klein") ===
			plan.FIRST_BOOT_BACKGROUND_ORDER.indexOf("qwen-image") + 1,
	);
	// Talking right after the silent motion pair, before T2V and the draft LoRA.
	assert.equal(plan.FIRST_BOOT_BACKGROUND_ORDER.indexOf("wan-s2v-14b"), wanI + 1);
	assert.ok(wanT === wanI + 2);
	for (const id of ["hv15-unet", "hunyuan3d-mini-dit", "hunyuan-paint-turbo", "hunyuan3d-wrapper", "sdxl-base"]) {
		assert.equal(plan.STACK.find((e: { id: string }) => e.id === id), undefined, `${id} is removed`);
	}
	assert.equal(plan.BUNDLE_FEATURE["wan-t2v-14b"], "comfy_t2v");
	assert.equal((plan.BUNDLE_FEATURE as Record<string, string>).hunyuanvideo15, undefined);
	assert.equal((plan.BUNDLE_FEATURE as Record<string, string>).musetalk, undefined);
	assert.equal(plan.BUNDLE_FEATURE["wan-s2v-14b"], "comfy_s2v");
	assert.equal(plan.BUNDLE_FEATURE["qwen38-27b"], "llm_qwen38");
	assert.equal(plan.BUNDLE_FEATURE["qwen3vl-8b"], "llm_qwen38_vision");
	assert.equal(plan.BUNDLE_FEATURE["nsfw-384"], "nudenet");
	// Not "nudenet": these two sidecar bundles hold different weights and land
	// separately, so sharing one feature made enablement track whichever the
	// bundle→feature inverse happened to keep.
	assert.equal(plan.BUNDLE_FEATURE["vision-index"], "vision_index");
	assert.equal(plan.BUNDLE_FEATURE.realesrgan, "comfy_upscale");
	assert.equal(plan.BUNDLE_FEATURE.trellis, "comfy_trellis");
	assert.ok(
		plan.FIRST_BOOT_BACKGROUND_ORDER.indexOf("trellis") ===
			plan.FIRST_BOOT_BACKGROUND_ORDER.indexOf("flux2-klein") + 1,
	);
	assert.equal(plan.BUNDLE_FEATURE["qwen-image"], "comfy_txt2img");
	assert.equal(plan.BUNDLE_FEATURE["flux2-klein"], "comfy_image_edit");
	const upscale = plan.STACK.find((e: { id: string }) => e.id === "realesrgan-ncnn") as {
		phase?: string;
		bundle?: string;
		hfPath?: string;
	};
	assert.equal(upscale?.phase, "first-boot");
	assert.equal(upscale?.bundle, "realesrgan");
	assert.match(String(upscale?.hfPath), /realesrgan-ncnn-vulkan-20220424-ubuntu\.zip/);
	assert.ok(plan.FIRST_BOOT_SKIP_DEFAULT.has("qwen38-27b"));
	assert.ok(plan.FIRST_BOOT_SKIP_DEFAULT.has("qwen3vl-8b"));
	assert.ok(plan.FIRST_BOOT_SKIP_DEFAULT.has("nsfw-384"));
	assert.ok(plan.FIRST_BOOT_SKIP_DEFAULT.has("vision-index"));
	assert.ok(!plan.FIRST_BOOT_BACKGROUND_ORDER.includes("qwen38-27b"));
	assert.ok(
		!plan.FIRST_BOOT_BACKGROUND_ORDER.includes("qwen3vl-8b"),
		"the 3090 image does not download Qwen3-VL ahead of image edit",
	);
	assert.ok(
		plan.FIRST_BOOT_BACKGROUND_ORDER.indexOf("qwen-image") <
			plan.FIRST_BOOT_BACKGROUND_ORDER.indexOf("trellis"),
		"Qwen-Image lands before mesh and the Wan 14B pairs",
	);
	assert.ok(!plan.FIRST_BOOT_BACKGROUND_ORDER.includes("nsfw-384"));
	const nudenet = plan.STACK.find((e: { id: string }) => e.id === "nsfw-384") as {
		repo?: string;
		revision?: string;
		hfPath?: string;
		url?: string;
		absPath?: string;
	};
	assert.equal(nudenet?.repo, "ICIJ/nsfw-image-detection-384-onnx");
	assert.equal(nudenet?.revision, "4f63fac119fb24a9d98393e57549b1427530ca52");
	assert.equal(nudenet?.hfPath, "marqo-nsfw-384.onnx");
	assert.equal(nudenet?.absPath, "/opt/nsfw/marqo-nsfw-384.onnx");
	assert.equal(nudenet?.url, undefined, "no GitHub release fallback");
	const mirrored = plan.STACK.find((e: { id: string }) => e.id === "nsfw-384-mirror") as { phase?: string; repo?: string; bigAllow?: string[] };
	assert.equal(mirrored?.phase, "image-mirror", "the mirror workflow uploads it to the bucket");
	assert.equal(mirrored?.repo, nudenet?.repo);
	assert.deepEqual(mirrored?.bigAllow, [nudenet?.hfPath]);
	const vl = plan.STACK.find((e: { id: string }) => e.id === "qwen3vl-8b-gguf") as {
		repo?: string;
		bundle?: string;
		absPath?: string;
		hfPath?: string;
	};
	assert.equal(vl?.repo, "Qwen/Qwen3-VL-8B-Instruct-GGUF");
	assert.equal(vl?.bundle, "qwen3vl-8b");
	assert.equal(vl?.absPath, "/opt/llm/Qwen3VL-8B-Instruct-Q4_K_M.gguf");
	assert.equal(vl?.hfPath, "Qwen3VL-8B-Instruct-Q4_K_M.gguf");
	const vlProj = plan.STACK.find((e: { id: string }) => e.id === "qwen3vl-8b-mmproj") as {
		absPath?: string;
		hfPath?: string;
		bundle?: string;
	};
	assert.equal(vlProj?.bundle, "qwen3vl-8b");
	assert.equal(vlProj?.absPath, "/opt/llm/mmproj-Qwen3VL-8B-Instruct-F16.gguf");
	assert.equal(vlProj?.hfPath, "mmproj-Qwen3VL-8B-Instruct-F16.gguf");
	for (const id of required) {
		const files = plan.bundleEntries(id).filter((e: { phase: string }) => e.phase === "first-boot");
		if (plan.bundleIsSelfContained(id)) {
			assert.ok(files.length >= 1, `${id} is self-contained but empty`);
			continue;
		}
		assert.ok(
			files.length >= 2,
			`${id} must list every companion (got ${files.length})`,
		);
	}
});

test("Wan 14B experts never enter the image bake", async () => {
	const plan = await loadPlan();
	for (const e of plan.STACK as Array<{
		id: string;
		phase: string;
		repo?: string;
		destName?: string;
		hfPath?: string;
	}>) {
		const name = String(e.destName ?? e.hfPath ?? "");
		if (!name.includes("14B")) continue;
		assert.equal(
			e.phase,
			"first-boot",
			`${e.id} is a 14B weight and must not bake into the Salad/Clore pull`,
		);
		if (e.repo) assert.equal(plan.bakesRepo(e.repo, "all"), false);
	}
});

test("nodes.py Wan filenames stay in the one list", () => {
	const nodes = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
	const inventory = read("workers/ai-image-video/src/stack-plan.mjs");
	for (const name of [
		"wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
		"wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
		"wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors",
		"wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors",
		"wan_2.1_vae.safetensors",
		"models_t5_umt5-xxl-enc-bf16.pth",
	]) {
		assert.ok(nodes.includes(name), `nodes.py missing ${name}`);
		assert.ok(inventory.includes(name), `stack-plan missing ${name}`);
	}
});

test("Wan VAE and T5 come from Apache-2.0 repos, and the old copies are retired", async () => {
	const { firstBootFiles } = await import("../workers/ai-image-video/src/stack-plan.mjs");
	const rows = firstBootFiles();
	const byId = (id: string) => rows.find((e: { id: string }) => e.id === id);
	assert.equal(byId("wan-vae")?.repo, "Comfy-Org/Wan_2.2_ComfyUI_Repackaged");
	assert.equal(byId("wan-umt5")?.repo, "Wan-AI/Wan2.2-I2V-A14B");
	assert.equal(byId("wan-clip-vision"), undefined);
	assert.equal(byId("wan-s2v-vae"), undefined);
	for (const e of rows) assert.notEqual(e.repo, "Kijai/WanVideo_comfy", e.id);
	for (const id of ["wan-draft-lora-i2v-high", "wan-draft-lora-i2v-low", "wan-draft-lora-t2v-high", "wan-draft-lora-t2v-low"]) {
		assert.equal(byId(id)?.repo, "lightx2v/Wan2.2-Distill-Loras", id);
	}
	const retired = rows.flatMap((e: { retires?: { path: string }[] }) => (e.retires ?? []).map((r) => r.path));
	for (const p of [
		"vae/Wan2_1_VAE_bf16.safetensors",
		"text_encoders/umt5-xxl-enc-fp8_e4m3fn.safetensors",
		"clip_vision/open-clip-xlm-roberta-large-vit-huge-14_visual_fp16.safetensors",
		"vae/flux2-vae.safetensors",
		"loras/Wan_2_2_I2V_A14B_HIGH_lightx2v_4step_lora_260412_rank_64_fp16.safetensors",
		"loras/Wan_2_2_I2V_A14B_LOW_lightx2v_4step_lora_260412_rank_64_fp16.safetensors",
	]) {
		assert.ok(retired.includes(p), `${p} is retired`);
	}
	const nodes = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
	assert.doesNotMatch(nodes, /Kijai\/WanVideo_comfy/);
	assert.doesNotMatch(nodes, /_clip_embeds/);
});

test("Hunyuan and SDXL are gone from the worker's plan, nodes and installer", () => {
	for (const file of [
		"workers/ai-image-video/src/stack-plan.mjs",
		"workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py",
		"workers/ai-image-video/scripts/install-comfy.sh",
		"workers/ai-image-video/scripts/fetch-comfy-weights.mjs",
		"workers/ai-image-video/Dockerfile",
	]) {
		// The plan may name Hunyuan files only to retire them from older boxes.
		const text = file.endsWith("stack-plan.mjs")
			? read(file).replace(/\/\/[^\n]*/g, "").replace(/retires: \[[\s\S]*?\],/g, "")
			: read(file);
		assert.doesNotMatch(text, /hunyuan|hy3d|hv15|sd_xl|sdxl/i, file);
	}
});

test("clean-install companions are in the one list", () => {
	const inventory = read("workers/ai-image-video/src/stack-plan.mjs");
	for (const needle of [
		"qwen_image_fp8_e4m3fn.safetensors",
		"qwen_image_vae.safetensors",
		"flux-2-klein-4b-fp8.safetensors",
		"qwen_3_4b.safetensors",
		"flux2-vae.safetensors",
		"kokoro-v1.0.onnx",
		"voices-v1.0.bin",
		"wan2.2_s2v_14B_fp8_scaled.safetensors",
		"/opt/face-venv/bin/python",
		"/opt/python311-path",
		"/opt/realesrgan/realesrgan-ncnn-vulkan",
	]) {
		assert.ok(inventory.includes(needle), `stack-plan missing ${needle}`);
	}
	assert.doesNotMatch(inventory, /buffalo_l|"insightface"/);
	// MuseTalk (trained on HDTF, removed 2026-12-03) and what it replaced are not pulled: SyncNet, DWPose, S3FD, LatentSync, BiSeNet.
	assert.doesNotMatch(inventory, /TMElyralab|musetalkV15|\/opt\/musetalk\//);
	assert.doesNotMatch(inventory, /latentsync_syncnet|dw-ll_ucoco|ByteDance\/LatentSync/);
	assert.doesNotMatch(inventory, /79999_iter|face-parse-bisent/);
});

test("bake and verify scripts consume the inventory", () => {
	const fetchModels = read("workers/ai-image-video/scripts/fetch-models.mjs");
	const verify = read("workers/ai-image-video/scripts/verify-models.mjs");
	const install = read("workers/ai-image-video/scripts/install-comfy.sh");
	const fetchComfy = read("workers/ai-image-video/scripts/fetch-comfy-weights.mjs");
	const verifyComfy = read("workers/ai-image-video/scripts/verify-comfy-stack.mjs");
	assert.ok(fetchModels.includes("stack-plan.mjs"));
	assert.ok(verify.includes("stack-plan.mjs"));
	assert.ok(install.includes("stack-plan.mjs"));
	assert.ok(fetchComfy.includes("stack-plan.mjs"));
	assert.ok(verifyComfy.includes("stack-plan.mjs"));
	assert.ok(install.includes("ensure-python311"));
	assert.ok(install.includes("install-kokoro-sidecar"));
	assert.ok(fetchComfy.includes("FIRST_BOOT_SKIP_DEFAULT"));
	assert.ok(verifyComfy.includes("checkImports") || verifyComfy.includes("import"));
});

test("box-stat reports free disk and what each incomplete bundle still needs", async () => {
	// bundleReady treats a bundle as closed, so a download that runs out of disk
	// invalidates the bundle instead of degrading. Free space is therefore a
	// precondition to check before a pull, which needs it reported off-box.
	const mod = await import("../workers/ai-image-video/src/comfy-bundle-status.mjs");
	const stat = await mod.modelsDiskStat();
	assert.ok("root" in stat, "modelsDiskStat must always name the root it measured");

	const onARealPath = await (async () => {
		process.env.COMFY_MODELS_DIR = process.cwd();
		try {
			return await mod.modelsDiskStat();
		} finally {
			process.env.COMFY_MODELS_DIR = "";
		}
	})();
	// A statfs failure returns the root and nothing else, so measuring anything
	// means asserting we got the reporting branch rather than the error one.
	assert.equal(typeof onARealPath.freeBytes, "number");
	assert.ok((onARealPath.freeBytes ?? 0) > 0);
	const need = onARealPath.needBytes;
	assert.ok(need, "a readable root must report what each bundle still needs");
	const s2v = need["wan-s2v-14b"];
	assert.ok(s2v, "S2V is incomplete in the repo checkout, so it should appear");
	assert.ok(
		s2v.knownBytes > 10_000_000_000,
		"the S2V bundle floor should reflect the ~14GB fp8 checkpoint",
	);
	assert.equal(
		s2v.unsized,
		0,
		"every S2V entry declares minBytes, so its total is a real floor",
	);
	// A bundle whose incomplete entries carry no size floor must not report a
	// bare 0 — that reads as "nothing to download" when the truth is "unknown".
	const i2v = need["wan-i2v-14b"];
	assert.ok(i2v, "I2V is incomplete too");
	assert.ok(
		i2v.unsized > 0,
		"wan-i2v-14b has a match-style entry with no minBytes; that must be visible",
	);

	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.match(rest, /disk: await modelsDiskStat\(\)/);
});

test("Hunyuan weights left on older boxes are retired, and the Qwen VL encoder txt2img uses is kept", async () => {
	const { firstBootFiles } = await import("../workers/ai-image-video/src/stack-plan.mjs");
	const retired = firstBootFiles().flatMap((e) =>
		(e.retires ?? []).map((r: { path: string }) => r.path),
	);
	for (const p of [
		"diffusion_models/hunyuanvideo1.5_480p_i2v_step_distilled_fp16.safetensors",
		"vae/hunyuanvideo15_vae_fp16.safetensors",
		"text_encoders/byt5_small_glyphxl_fp16.safetensors",
		"clip_vision/sigclip_vision_patch14_384.safetensors",
		"diffusion_models/hunyuan3d-dit-v2-mini.safetensors",
		"diffusers/hunyuan3d-paint-v2-0-turbo",
	]) {
		assert.ok(retired.includes(p), p);
	}
	assert.ok(!retired.some((p) => p.includes("qwen_2.5_vl")));
	const paint = firstBootFiles()
		.flatMap((e) => e.retires ?? [])
		.find((r: { path: string }) => r.path === "diffusers/hunyuan3d-paint-v2-0-turbo") as
		| { dir?: boolean }
		| undefined;
	assert.equal(paint?.dir, true);
});
