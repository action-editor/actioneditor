/**
 * stack-plan.mjs — one inventory for every weight, sidecar, and Comfy node.
 *
 * Three installers used to each keep their own list (fetch-models.mjs,
 * install-comfy.sh, nodes.py _ensure_*). Companions lived in only one of them,
 * so a green image still failed the first job that needed a VAE or a 3.11 venv.
 *
 * This file is the list. `phase` says when the bytes land, not whether they
 * exist:
 *
 *   image-core      baked into every Salad/Clore pull (tiny + hot)
 *   image-stream    in the table so MODEL_BAKE=all / the mirror can carry them;
 *                   a `core` image streams them on first use
 *   image-prewarm   PREWARM_BROWSER_AI=1 only
 *   image-mirror    MIRROR_EXTRAS=1 (mirror workflow, never the image)
 *   image-code      installer scripts in the image; git/pip runs on the box
 *                   (GHA cannot bake three CUDA venvs)
 *   first-boot      GPU box overlay. Closed `bundle`: all files or none.
 *
 * Do not bake first-boot 14B experts into the image. Clore cancels pulls over
 * ~10GB / ~10 minutes. INCLUDE_COMFY=1 must stay off MODEL_BAKE=all.
 */

/** Tiers, cheapest pull first. */
export const BAKE_TIERS = ["none", "core", "all"];

export function bakeTier() {
	const raw = (process.env.MODEL_BAKE || "core").trim().toLowerCase();
	return BAKE_TIERS.includes(raw) ? raw : "core";
}

/**
 * Closed inventory. Browser HF rows keep the fetch-models shape (`bigAllow`,
 * `onlyBigAllow`, …). Comfy rows name every companion in the same `bundle`.
 */
export const STACK = [
	// ── Browser / Salad bake ────────────────────────────────────────────
	{
		id: "kokoro",
		capability: "tts",
		runtime: "browser",
		phase: "image-core",
		label: "Kokoro TTS",
		repo: "onnx-community/Kokoro-82M-v1.0-ONNX",
		revision: "main",
		bigAllow: ["onnx/model_quantized.onnx"],
		verifyFiles: ["onnx/model_quantized.onnx"],
	},
	{
		id: "chatterbox",
		capability: "tts-clone",
		runtime: "browser",
		phase: "image-stream",
		label: "Chatterbox TTS",
		repo: "onnx-community/chatterbox-ONNX",
		revision: "main",
		bigAllow: [
			"onnx/embed_tokens.onnx",
			"onnx/embed_tokens.onnx_data",
			"onnx/speech_encoder.onnx",
			"onnx/speech_encoder.onnx_data",
			"onnx/conditional_decoder.onnx",
			"onnx/conditional_decoder.onnx_data",
			"onnx/language_model_q4f16.onnx",
			"onnx/language_model_q4f16.onnx_data",
		],
	},
	{
		id: "chatterbox-q4-fallback",
		capability: "tts-clone",
		runtime: "browser",
		phase: "image-mirror",
		repo: "onnx-community/chatterbox-ONNX",
		revision: "main",
		bigAllow: ["onnx/language_model_q4.onnx", "onnx/language_model_q4.onnx_data"],
		onlyBigAllow: true,
	},
	{
		// The nudity check's weights (bundle nsfw-384 below) into the mirror bucket.
		id: "nsfw-384-mirror",
		capability: "nudenet",
		runtime: "sidecar",
		phase: "image-mirror",
		repo: "ICIJ/nsfw-image-detection-384-onnx",
		revision: "4f63fac119fb24a9d98393e57549b1427530ca52",
		bigAllow: ["marqo-nsfw-384.onnx"],
		onlyBigAllow: true,
	},
	{
		id: "whisper-tiny",
		capability: "stt",
		runtime: "browser",
		phase: "image-core",
		label: "Whisper STT",
		repo: "Xenova/whisper-tiny.en",
		revision: "main",
		bigAllow: [
			"onnx/encoder_model_quantized.onnx",
			"onnx/decoder_model_merged_quantized.onnx",
		],
		verifyFiles: [
			"onnx/encoder_model_quantized.onnx",
			"onnx/decoder_model_merged_quantized.onnx",
		],
	},
	{
		id: "whisper-medium",
		capability: "stt-longform",
		runtime: "browser",
		phase: "image-stream",
		label: "Whisper STT (long-form, worker GPU)",
		repo: "onnx-community/whisper-medium.en_timestamped",
		revision: "main",
		bigAllow: ["onnx/encoder_model.onnx", "onnx/decoder_model_merged_q4.onnx"],
		verifyFiles: ["onnx/encoder_model.onnx", "onnx/decoder_model_merged_q4.onnx"],
	},
	{
		id: "whisper-small",
		capability: "stt-longform",
		runtime: "browser",
		phase: "image-stream",
		label: "Whisper STT (small.en_timestamped)",
		repo: "onnx-community/whisper-small.en_timestamped",
		revision: "main",
		bigAllow: [
			"onnx/encoder_model.onnx",
			"onnx/encoder_model_quantized.onnx",
			"onnx/decoder_model_merged_q4.onnx",
			"onnx/decoder_model_merged_quantized.onnx",
		],
		verifyFiles: [
			"onnx/encoder_model.onnx",
			"onnx/encoder_model_quantized.onnx",
			"onnx/decoder_model_merged_q4.onnx",
			"onnx/decoder_model_merged_quantized.onnx",
		],
	},
	{
		// The tab's Whisper since 2026-11-24 (public/cfs-web/stt-model.js): the
		// same layout as small.en, and it hears every Kokoro language. Fetched
		// beside small.en, which stays the readiness file until the next roll.
		id: "whisper-small-multilingual",
		capability: "stt-longform",
		runtime: "browser",
		phase: "image-stream",
		label: "Whisper STT (small_timestamped, multilingual)",
		repo: "onnx-community/whisper-small_timestamped",
		revision: "main",
		bigAllow: [
			"onnx/encoder_model.onnx",
			"onnx/encoder_model_quantized.onnx",
			"onnx/decoder_model_merged_q4.onnx",
			"onnx/decoder_model_merged_quantized.onnx",
		],
		verifyFiles: [
			"onnx/encoder_model.onnx",
			"onnx/encoder_model_quantized.onnx",
			"onnx/decoder_model_merged_q4.onnx",
			"onnx/decoder_model_merged_quantized.onnx",
		],
	},
	{
		id: "qwen3-0.6b",
		capability: "llm",
		runtime: "browser",
		phase: "image-core",
		label: "Default LLM",
		repo: "unsloth/Qwen3-0.6B-GGUF",
		revision: "main",
		bigAllow: ["Qwen3-0.6B-Q4_K_M.gguf"],
		onlyBigAllow: true,
		verifyFiles: ["Qwen3-0.6B-Q4_K_M.gguf"],
	},
	{
		id: "qwen-coder",
		capability: "svg",
		runtime: "browser",
		phase: "image-stream",
		label: "SVG graphics LLM",
		repo: "bartowski/Qwen2.5-Coder-1.5B-Instruct-GGUF",
		revision: "main",
		bigAllow: ["Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf"],
		onlyBigAllow: true,
		verifyFiles: ["Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf"],
	},
	{
		id: "qwen35-9b-mlc",
		capability: "llm",
		runtime: "browser",
		phase: "image-qwen9b",
		label: "Qwen 3.5 9B (in-Chrome WebLLM)",
		repo: "mlc-ai/Qwen3.5-9B-q4f16_1-MLC",
		revision: "main",
		includeLargeBins: true,
		verifyFiles: ["tensor-cache.json", "params_shard_0.bin", "params_shard_1.bin"],
	},
	{
		id: "qwen35-4b-mlc",
		capability: "llm",
		runtime: "browser",
		phase: "image-qwen4b",
		label: "Qwen 3.5 4B (in-Chrome WebLLM, the 8 GB editor tier)",
		repo: "mlc-ai/Qwen3.5-4B-q4f16_1-MLC",
		revision: "main",
		includeLargeBins: true,
		verifyFiles: ["tensor-cache.json", "params_shard_0.bin", "params_shard_77.bin"],
	},
	{
		id: "talking-portrait-repo",
		capability: "talking-portrait",
		runtime: "browser",
		phase: "image-prewarm",
		repo: "haixin/timeline-studio-onnx-models",
		revision: "a201b681c8f96672b5c3f624e32d4dc932f150af",
		bigAllow: null,
		pathPrefixAllow: ["joyvasa/", "liveportrait-webgpu/"],
		onlyBigAllow: false,
		includeAllUnderPrefix: true,
	},
	{
		id: "talking-portrait-pack",
		capability: "talking-portrait",
		runtime: "browser",
		phase: "image-prewarm",
		label: "Talking portrait (JoyVASA + LivePortrait)",
		pack: "browser-talking-portrait",
		repo: "haixin/timeline-studio-onnx-models",
		revision: "a201b681c8f96672b5c3f624e32d4dc932f150af",
		pathPrefixAllow: ["joyvasa/", "liveportrait-webgpu/"],
		verifyFiles: [
			"joyvasa-denoiser.onnx",
			"joyvasa-conditioning.bin",
			"joyvasa-schedule.bin",
			"joyvasa-motion-template.json",
			"joyvasa-audio.onnx.part-aa",
			"liveportrait-appearance_feature_extractor.onnx",
			"liveportrait-motion-extractor.onnx.part-aa",
			"liveportrait-stitching.onnx",
			"liveportrait-generator-preview-fp16.onnx.part-aa",
		],
	},

	// ── Comfy code (INCLUDE_COMFY=1) ────────────────────────────────────
	{
		id: "comfyui",
		capability: "comfy",
		runtime: "comfy",
		phase: "image-code",
		git: "https://github.com/comfyanonymous/ComfyUI.git",
		pip: ["comfy-aimdo>=0.5.5"],
		note: "Qwen-Image-2.1 nodes (TextEncodeQwenImage21) need Comfy 0.37+ and comfy-aimdo. clone --depth 1 picks current master.",
	},
	{
		id: "wan-wrapper",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "image-code",
		git: "https://github.com/kijai/ComfyUI-WanVideoWrapper.git",
		bundles: ["wan-i2v-14b", "wan-t2v-14b"],
	},
	{
		id: "video-helper",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "image-code",
		git: "https://github.com/Kosinkadink/ComfyUI-VideoHelperSuite.git",
	},
	{
		id: "openreel-compat",
		capability: "editor_generate_mesh",
		runtime: "comfy",
		phase: "image-code",
		bundle: "trellis",
		note: "FLAX stub. Do not upgrade Comfy diffusers.",
	},
	{
		id: "openreel-locked",
		capability: "comfy",
		runtime: "comfy",
		phase: "image-code",
	},
	{
		id: "trellis-v1-code",
		capability: "editor_generate_product_mesh",
		runtime: "comfy",
		phase: "image-code",
		git: "https://github.com/microsoft/TRELLIS.git",
		sha: "193e0502b5cb3eb5997ec457d5340e95d09b158e",
		bundle: "trellis",
		absPath: "/app/comfy/vendor/TRELLIS",
		// install-comfy.sh: clone --recursive (FlexiCubes submodule, Apache-2.0), then pip.
		pip: ["spconv-cu124", "xformers==0.0.29.post3", "onnxruntime", "trimesh", "xatlas", "fast-simplification", "scipy", "safetensors"],
		python: "python3",
		note:
			"microsoft/TRELLIS (MIT) @ 193e050, not a node pack: openreel_locked/trellis_v1.py imports it from " +
			"/app/comfy/vendor/TRELLIS. Mesh format only (FlexiCubes vertex colours), baked to a UV base-colour " +
			"atlas on the CPU (mesh_bake.py: xatlas + barycentric raster). nvdiffrast, diffoctreerast, " +
			"diff-gaussian-rasterization and TRELLIS postprocessing_utils/render_utils are blocked from importing " +
			"(non-commercial). spconv (Apache-2.0) + xformers (BSD-3) for the sparse/attention backends. " +
			"VRAM: upstream README asks for 16GB.",
	},
	{
		id: "dinov2-code",
		capability: "editor_generate_product_mesh",
		runtime: "comfy",
		phase: "image-code",
		git: "https://github.com/facebookresearch/dinov2.git",
		sha: "85a24602099d397264d5b30461ad7f3bfd726ca1",
		bundle: "trellis",
		absPath: "/app/comfy/vendor/dinov2",
		note:
			"DINOv2 code (Apache-2.0) for torch.hub.load(source='local'). Pinned before 2025-12: later commits " +
			"add Cell-DINO (CC BY-NC code) and XRay-DINO (FAIR noncommercial weights). Do not bump to main.",
	},
	{
		id: "python311",
		capability: "comfy",
		runtime: "sidecar",
		phase: "image-code",
		absPath: "/opt/python311-path",
		note: "uv-installed CPython 3.11. Sidecar venvs (face-venv) use this, not Comfy 3.12.",
	},
	{
		id: "aria2c",
		capability: "comfy",
		runtime: "sidecar",
		phase: "image-code",
		note: "apt aria2c. curl is the fallback.",
	},
	{
		id: "kokoro-sidecar-onnx",
		capability: "tts",
		runtime: "sidecar",
		phase: "image-code",
		bundle: "kokoro-sidecar",
		url: "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx",
		absPath: "/opt/models/kokoro-onnx/kokoro-v1.0.onnx",
		minBytes: 200_000_000,
	},
	{
		id: "kokoro-sidecar-voices",
		capability: "tts",
		runtime: "sidecar",
		phase: "image-code",
		bundle: "kokoro-sidecar",
		url: "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin",
		absPath: "/opt/models/kokoro-onnx/voices-v1.0.bin",
		minBytes: 1_000_000,
	},
	{
		id: "realesrgan-ncnn",
		capability: "editor_upscale_video",
		runtime: "sidecar",
		phase: "first-boot",
		bundle: "realesrgan",
		optional: true,
		selfContained: true,
		repo: "xinntao/Real-ESRGAN",
		revision: "v0.2.5.0",
		hfPath: "realesrgan-ncnn-vulkan-20220424-ubuntu.zip",
		url: "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-ubuntu.zip",
		absPath: "/opt/realesrgan/realesrgan-ncnn-vulkan",
		minBytes: 1_000_000,
		note: "Video2X-style 2×/4× after Wan unloads. ~45MB zip. Prefetch bundle realesrgan (install-upscale.sh). Mirror key xinntao/Real-ESRGAN/resolve/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-ubuntu.zip. GitHub anonymous zips can 404; the bucket is the source of truth. Still baked on INCLUDE_COMFY=1 when that layer actually runs.",
	},

	// ── Ambient beds (small CC0 / public-domain loops; CLIP/prompt picks one under speech) ─
	{
		id: "ambient-birds",
		capability: "editor_animate_scene",
		runtime: "sidecar",
		phase: "first-boot",
		bundle: "ambient-beds",
		optional: true,
		url: "https://upload.wikimedia.org/wikipedia/commons/8/80/Birds_singing_in_garden.ogg",
		absPath: "/opt/ambient-beds/birds.ogg",
		minBytes: 50_000,
		note: "Wikimedia Commons public domain, ezwa — birds in a garden. Loop under speech; not a GPU model.",
	},
	{
		id: "ambient-water",
		capability: "editor_animate_scene",
		runtime: "sidecar",
		phase: "first-boot",
		bundle: "ambient-beds",
		optional: true,
		url: "https://upload.wikimedia.org/wikipedia/commons/transcoded/2/29/2024-07-26_Molln_%28Ober%C3%B6sterreich%29_Bachlauf_pl%C3%A4tschert_%28Krumme_Steyerling_bei_Piesslingerstra%C3%9Fe%29.wav/2024-07-26_Molln_%28Ober%C3%B6sterreich%29_Bachlauf_pl%C3%A4tschert_%28Krumme_Steyerling_bei_Piesslingerstra%C3%9Fe%29.wav.ogg",
		absPath: "/opt/ambient-beds/water.oga",
		minBytes: 200_000,
		retires: [{ path: "/opt/ambient-beds/water.ogg", bytes: 236_008 }],
		note: "Wikimedia Commons CC0, DrTrumpet — a brook in Molln, Austria (27 s; Commons' Ogg transcode of the WAV). Stream loop, not ocean surf; beach scenes use ambient-waves. Replaced the CC BY-SA 4.0 Water_sound_01.ogg on 2026-11-22. New beds take a path the retired file never had (.oga here and for rain, street.ogg for street): a box on an older image runs the older fetch script, whose aria2c -c would resume onto the old bytes at the same path. bedPath skips a retired file.",
	},
	{
		id: "ambient-waves",
		capability: "editor_animate_scene",
		runtime: "sidecar",
		phase: "first-boot",
		bundle: "ambient-beds",
		optional: true,
		localFile: "assets/ambient-beds/waves.ogg",
		absPath: "/opt/ambient-beds/waves.ogg",
		minBytes: 1_000_000,
		note: "Wikimedia Commons public domain, Dsw4 — waves on the Lake Ontario shore (File:Waves.ogg, PD-self). Our 92 s cut ships in the repo (assets/ambient-beds/SOURCES.txt says how it was made) because the source has a 45 s near-silent stretch. Replaced the CC BY 3.0 Oceanwavescrushing.ogg (Luftrum) on 2026-11-22; a box on an older image has no assets/ folder and keeps that file at this path, which needs only attribution.",
	},
	{
		id: "ambient-rain",
		capability: "editor_animate_scene",
		runtime: "sidecar",
		phase: "first-boot",
		bundle: "ambient-beds",
		optional: true,
		url: "https://upload.wikimedia.org/wikipedia/commons/transcoded/b/b6/Light_Rain_Distant_Thunder_July_5th_2016.wav/Light_Rain_Distant_Thunder_July_5th_2016.wav.ogg",
		absPath: "/opt/ambient-beds/rain.oga",
		minBytes: 1_000_000,
		retires: [{ path: "/opt/ambient-beds/rain.ogg", bytes: 198_976 }],
		note: "Wikimedia Commons CC0, kvgarlic (Freesound 349454) — light rain with distant thunder in woods (110 s; Commons' Ogg transcode of the WAV). Replaced the CC BY-SA 3.0 AU Rain_and_thunder_(01).ogg on 2026-11-22.",
	},
	{
		id: "ambient-street",
		capability: "editor_animate_scene",
		runtime: "sidecar",
		phase: "first-boot",
		bundle: "ambient-beds",
		optional: true,
		url: "https://upload.wikimedia.org/wikipedia/commons/transcoded/6/63/Sagetyrtle_-_citystreet3_%28cc0%29_%28freesound%29.mp3/Sagetyrtle_-_citystreet3_%28cc0%29_%28freesound%29.mp3.ogg",
		absPath: "/opt/ambient-beds/street.ogg",
		minBytes: 1_000_000,
		retires: [{ path: "/opt/ambient-beds/street.oga", bytes: 218_683 }],
		note: "Wikimedia Commons CC0, sagetyrtle (Freesound) — binaural busy city street at midday (199 s; Commons' Ogg transcode of the MP3). The interview default bed. Replaced the CC BY-SA 4.0 Einbeck .oga on 2026-11-22, which was birdsong in a residential lane, not a street.",
	},
	{
		id: "ambient-room",
		capability: "editor_animate_scene",
		runtime: "sidecar",
		phase: "first-boot",
		bundle: "ambient-beds",
		optional: true,
		kind: "derived",
		derive: "room-tone",
		absPath: "/opt/ambient-beds/room.wav",
	},

	// ── Wan 2.2 14B (first-boot closed bundles) ─────────────────────────
	{
		id: "wan-i2v-14b-high",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-i2v-14b",
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "main",
		hfPath: "split_files/diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
		destFolder: "diffusion_models",
		destName: "wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
		minBytes: 10_000_000_000,
	},
	{
		id: "wan-i2v-14b-low",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-i2v-14b",
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "main",
		hfPath: "split_files/diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
		destFolder: "diffusion_models",
		destName: "wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
		minBytes: 10_000_000_000,
	},
	{
		id: "wan-t2v-14b-high",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-t2v-14b",
		optional: true,
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "main",
		hfPath: "split_files/diffusion_models/wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors",
		destFolder: "diffusion_models",
		destName: "wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors",
		minBytes: 10_000_000_000,
	},
	{
		id: "wan-t2v-14b-low",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-t2v-14b",
		optional: true,
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "main",
		hfPath: "split_files/diffusion_models/wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors",
		destFolder: "diffusion_models",
		destName: "wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors",
		minBytes: 10_000_000_000,
	},
	// VAE and T5 come from Apache-2.0 repos since 2026-11-24, in place of
	// Kijai/WanVideo_comfy (no license tag). Same tensors: the VAE is identical
	// to Kijai's Wan2_1_VAE_bf16, and Wan-AI's bf16 T5 cast to fp8 at load equals
	// Kijai's umt5-xxl-enc-fp8_e4m3fn bit for bit. The CLIP vision file is gone:
	// the Wan 2.2 A14B experts have no image cross-attention. The Kijai files
	// are retired (deleted by size) on the next fetch.
	{
		id: "wan-vae",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundles: ["wan-i2v-14b", "wan-t2v-14b", "wan-s2v-14b"],
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "5df3a4a3ed0628002308022198249dbbbd045d09",
		hfPath: "split_files/vae/wan_2.1_vae.safetensors",
		destFolder: "vae",
		destName: "wan_2.1_vae.safetensors",
		minBytes: 100_000_000,
		sha256: "2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b",
		retires: [
			{ path: "vae/Wan2_1_VAE_bf16.safetensors", bytes: 253_806_278 },
			{
				path: "clip_vision/open-clip-xlm-roberta-large-vit-huge-14_visual_fp16.safetensors",
				bytes: 1_264_195_610,
			},
			// HunyuanVideo 1.5 (Tencent Hunyuan Community License, removed 19be5f89).
			// Its Qwen2.5-VL text encoder stays: txt2img uses it.
			{
				path: "diffusion_models/hunyuanvideo1.5_480p_i2v_step_distilled_fp16.safetensors",
				bytes: 16_662_813_912,
			},
			{ path: "vae/hunyuanvideo15_vae_fp16.safetensors", bytes: 2_521_292_758 },
			{ path: "text_encoders/byt5_small_glyphxl_fp16.safetensors", bytes: 438_643_184 },
			{ path: "clip_vision/sigclip_vision_patch14_384.safetensors", bytes: 856_505_640 },
		],
	},
	{
		id: "wan-umt5",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundles: ["wan-i2v-14b", "wan-t2v-14b"],
		repo: "Wan-AI/Wan2.2-I2V-A14B",
		revision: "206a9ee1b7bfaaf8f7e4d81335650533490646a3",
		hfPath: "models_t5_umt5-xxl-enc-bf16.pth",
		destFolder: "text_encoders",
		destName: "models_t5_umt5-xxl-enc-bf16.pth",
		minBytes: 11_000_000_000,
		sha256: "7cace0da2b446bbbbc57d031ab6cf163a3d59b366da94e5afe36745b746fd81d",
		retires: [
			{ path: "text_encoders/umt5-xxl-enc-fp8_e4m3fn.safetensors", bytes: 6_731_333_792 },
		],
		note: "bf16, 11.36 GB; nodes.py loads it with quantization fp8_e4m3fn.",
	},

	// ── Wan 2.2 draft LoRAs (4-step distill, optional) ──────────────────
	// ~1.3GB for the I2V pair against ~28GB for the experts they accelerate, so
	// this is cheap. Draft tier only: the distillation flattens expression and
	// degrades lip sync, and it pins CFG at 1.0. nodes.py checks for the files
	// at render time, so a box without them renders draft at the full 12 steps.
	// lightx2v's own Apache-2.0 LoRA release (1022 build) since 2026-11-24, in
	// place of Kijai's untagged extraction of the later 260412 distilled models.
	{
		id: "wan-draft-lora-i2v-high",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-draft-lora",
		optional: true,
		repo: "lightx2v/Wan2.2-Distill-Loras",
		revision: "57adea585d1d21085e2dfc91ce3c7b646cdd9345",
		hfPath: "wan2.2_i2v_A14b_high_noise_lora_rank64_lightx2v_4step_1022.safetensors",
		destFolder: "loras",
		destName: "wan2.2_i2v_A14b_high_noise_lora_rank64_lightx2v_4step_1022.safetensors",
		minBytes: 500_000_000,
		sha256: "887c3bdeb74e83859c920438e16ca31f39ab18ce189abc5f0e36f8348c5bbb19",
		retires: [
			{
				path: "loras/Wan_2_2_I2V_A14B_HIGH_lightx2v_4step_lora_260412_rank_64_fp16.safetensors",
				bytes: 630_695_648,
			},
		],
	},
	{
		id: "wan-draft-lora-i2v-low",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-draft-lora",
		optional: true,
		repo: "lightx2v/Wan2.2-Distill-Loras",
		revision: "57adea585d1d21085e2dfc91ce3c7b646cdd9345",
		hfPath: "wan2.2_i2v_A14b_low_noise_lora_rank64_lightx2v_4step_1022.safetensors",
		destFolder: "loras",
		destName: "wan2.2_i2v_A14b_low_noise_lora_rank64_lightx2v_4step_1022.safetensors",
		minBytes: 500_000_000,
		sha256: "8833bd4fd7c8eabebf0bc8ee5cfaf47f4f310ce116928a02c1adf8941dd4b0f1",
		retires: [
			{
				path: "loras/Wan_2_2_I2V_A14B_LOW_lightx2v_4step_lora_260412_rank_64_fp16.safetensors",
				bytes: 630_695_648,
			},
		],
	},
	// Text to video's draft pair, same repo, revision and licence (Apache-2.0) as the I2V pair (2026-12-04).
	{
		id: "wan-draft-lora-t2v-high",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-draft-lora",
		optional: true,
		repo: "lightx2v/Wan2.2-Distill-Loras",
		revision: "57adea585d1d21085e2dfc91ce3c7b646cdd9345",
		hfPath: "wan2.2_t2v_A14b_high_noise_lora_rank64_lightx2v_4step_1217.safetensors",
		destFolder: "loras",
		destName: "wan2.2_t2v_A14b_high_noise_lora_rank64_lightx2v_4step_1217.safetensors",
		minBytes: 500_000_000,
		sha256: "89003385f8a9d53ba58fd6ede647fdc90292e8568a54683fcfe6db5556a31769",
	},
	// Text to video's draft pair, same repo, revision and licence (Apache-2.0) as the I2V pair (2026-12-04).
	{
		id: "wan-draft-lora-t2v-low",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-draft-lora",
		optional: true,
		repo: "lightx2v/Wan2.2-Distill-Loras",
		revision: "57adea585d1d21085e2dfc91ce3c7b646cdd9345",
		hfPath: "wan2.2_t2v_A14b_low_noise_lora_rank64_lightx2v_4step_1217.safetensors",
		destFolder: "loras",
		destName: "wan2.2_t2v_A14b_low_noise_lora_rank64_lightx2v_4step_1217.safetensors",
		minBytes: 500_000_000,
		sha256: "4df7c206f3189472da2f92c0a42dcf308f04433d9c14302d08d56e99a3f51322",
	},

	// ── Wan 2.2 I2V 14B fp16 (dtype A/B only) ───────────────────────────
	// Never pulled on boot: ~57GB for the pair, and its only purpose is to give
	// WORKER_WAN_QUANT unquantized tensors to quantize at load. Deliberately
	// absent from BUNDLE_FEATURE, so worker_prefetch will not queue it and it
	// gets no capability row — this is a measurement, not a product feature.
	// Fetch it on the box with:
	//   node scripts/fetch-comfy-weights.mjs --bundle=wan-i2v-14b-fp16
	{
		id: "wan-i2v-14b-fp16-high",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-i2v-14b-fp16",
		optional: true,
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "main",
		hfPath: "split_files/diffusion_models/wan2.2_i2v_high_noise_14B_fp16.safetensors",
		destFolder: "diffusion_models",
		destName: "wan2.2_i2v_high_noise_14B_fp16.safetensors",
		minBytes: 25_000_000_000,
	},
	{
		id: "wan-i2v-14b-fp16-low",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-i2v-14b-fp16",
		optional: true,
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "main",
		hfPath: "split_files/diffusion_models/wan2.2_i2v_low_noise_14B_fp16.safetensors",
		destFolder: "diffusion_models",
		destName: "wan2.2_i2v_low_noise_14B_fp16.safetensors",
		minBytes: 25_000_000_000,
	},

	// ── Wan 2.2 S2V-14B (audio-driven talking, optional) ────────────────
	// One audio-conditioned pass draws motion and the speaking mouth. The only
	// lip-sync since MuseTalk was removed (2026-12-03, D14): every speaking
	// scene and Street Interview line needs it. ~14GB on top of the I2V pair.
	{
		id: "wan-s2v-14b",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-s2v-14b",
		optional: true,
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "main",
		hfPath: "split_files/diffusion_models/wan2.2_s2v_14B_fp8_scaled.safetensors",
		destFolder: "diffusion_models",
		destName: "wan2.2_s2v_14B_fp8_scaled.safetensors",
		minBytes: 10_000_000_000,
	},
	{
		id: "wan-s2v-audio-encoder",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-s2v-14b",
		optional: true,
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "main",
		hfPath: "split_files/audio_encoders/wav2vec2_large_english_fp16.safetensors",
		destFolder: "audio_encoders",
		destName: "wav2vec2_large_english_fp16.safetensors",
		minBytes: 100_000_000,
		note: "AudioEncoderLoader input for WanSoundImageToVideo.",
	},
	// S2V runs on native Comfy nodes, not Kijai's wrapper. It shares the
	// wan-vae row; its text encoder is the scaled-fp8 Comfy-Org file, which the
	// wrapper refuses, so the two paths keep separate T5 files.
	{
		id: "wan-s2v-umt5",
		capability: "editor_animate_scene",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-s2v-14b",
		optional: true,
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "main",
		hfPath: "split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
		destFolder: "text_encoders",
		destName: "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
		minBytes: 1_000_000_000,
	},
	// ── Wan 2.2 TI2V 5B (Apache-2.0), the fast video choice ───────────────
	// `videoModel: "wan-5b"` on a silent Animate image / scene.
	// ComfyUI's own nodes (Wan22ImageToVideoLatent,
	// one KSampler), as the Studio Space and the desktop's small-Mac stand-in
	// (lib/desktop/comfy/wan-5b.ts) run it: 24 fps, at most 121 frames (5 s), no end
	// frame, no speech. About 17 GB with its encoder and VAE.
	{
		id: "wan-ti2v-5b-unet",
		capability: "comfy_ti2v_5b",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-ti2v-5b",
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "5df3a4a3ed0628002308022198249dbbbd045d09",
		hfPath: "split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors",
		destFolder: "diffusion_models",
		destName: "wan2.2_ti2v_5B_fp16.safetensors",
		match: ["wan2.2_ti2v_5B"],
		minBytes: 9_000_000_000,
	},
	{
		id: "wan-ti2v-5b-vae",
		capability: "comfy_ti2v_5b",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-ti2v-5b",
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "5df3a4a3ed0628002308022198249dbbbd045d09",
		hfPath: "split_files/vae/wan2.2_vae.safetensors",
		destFolder: "vae",
		destName: "wan2.2_vae.safetensors",
		minBytes: 1_400_000_000,
		sha256: "e40321bd36b9709991dae2530eb4ac303dd168276980d3e9bc4b6e2b75fed156",
		note: "The 5B's own VAE (16x smaller latents), not wan_2.1_vae.",
	},
	{
		// The S2V row's file (optional there); required here. Same dest, fetched once.
		id: "wan-ti2v-5b-umt5",
		capability: "comfy_ti2v_5b",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "wan-ti2v-5b",
		repo: "Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
		revision: "5df3a4a3ed0628002308022198249dbbbd045d09",
		hfPath: "split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors",
		destFolder: "text_encoders",
		destName: "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
		minBytes: 1_000_000_000,
	},

	{
		id: "trellis-pipeline-json",
		capability: "editor_generate_product_mesh",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "trellis",
		repo: "microsoft/TRELLIS-image-large",
		revision: "main",
		hfPath: "pipeline.json",
		destFolder: "trellis",
		destName: "TRELLIS-image-large/pipeline.json",
		minBytes: 500,
		note: "TRELLIS-image-large (MIT). trellis_v1.py reads the four model paths, samplers and slat_normalization from it; the Gaussian / radiance-field decoders it also lists are never fetched.",
	},
	{
		id: "trellis-ss-dec",
		capability: "editor_generate_product_mesh",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "trellis",
		repo: "microsoft/TRELLIS-image-large",
		revision: "main",
		hfPath: "ckpts/ss_dec_conv3d_16l8_fp16.safetensors",
		destFolder: "trellis",
		destName: "TRELLIS-image-large/ckpts/ss_dec_conv3d_16l8_fp16.safetensors",
		minBytes: 50000000,
		note: "Sparse-structure decoder.",
		// Hunyuan3D 2 mini + paint turbo (Tencent Hunyuan Community License, removed 19be5f89).
		retires: [
			{ path: "diffusion_models/hunyuan3d-dit-v2-mini.safetensors", bytes: 3_819_958_234 },
			{ path: "diffusion_models/hunyuan3d-dit-v2-mini.config.yaml", bytes: 1_628 },
			{ path: "diffusers/hunyuan3d-paint-v2-0-turbo", bytes: 14_009_810_812, dir: true },
		],
	},
	{
		id: "trellis-ss-dec-json",
		capability: "editor_generate_product_mesh",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "trellis",
		repo: "microsoft/TRELLIS-image-large",
		revision: "main",
		hfPath: "ckpts/ss_dec_conv3d_16l8_fp16.json",
		destFolder: "trellis",
		destName: "TRELLIS-image-large/ckpts/ss_dec_conv3d_16l8_fp16.json",
		minBytes: 100,
		note: "Model config for the checkpoint above.",
	},
	{
		id: "trellis-ss-flow",
		capability: "editor_generate_product_mesh",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "trellis",
		repo: "microsoft/TRELLIS-image-large",
		revision: "main",
		hfPath: "ckpts/ss_flow_img_dit_L_16l8_fp16.safetensors",
		destFolder: "trellis",
		destName: "TRELLIS-image-large/ckpts/ss_flow_img_dit_L_16l8_fp16.safetensors",
		minBytes: 500000000,
		note: "Image-conditioned sparse-structure flow.",
	},
	{
		id: "trellis-ss-flow-json",
		capability: "editor_generate_product_mesh",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "trellis",
		repo: "microsoft/TRELLIS-image-large",
		revision: "main",
		hfPath: "ckpts/ss_flow_img_dit_L_16l8_fp16.json",
		destFolder: "trellis",
		destName: "TRELLIS-image-large/ckpts/ss_flow_img_dit_L_16l8_fp16.json",
		minBytes: 100,
		note: "Model config for the checkpoint above.",
	},
	{
		id: "trellis-slat-flow",
		capability: "editor_generate_product_mesh",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "trellis",
		repo: "microsoft/TRELLIS-image-large",
		revision: "main",
		hfPath: "ckpts/slat_flow_img_dit_L_64l8p2_fp16.safetensors",
		destFolder: "trellis",
		destName: "TRELLIS-image-large/ckpts/slat_flow_img_dit_L_64l8p2_fp16.safetensors",
		minBytes: 500000000,
		note: "Image-conditioned SLat flow.",
	},
	{
		id: "trellis-slat-flow-json",
		capability: "editor_generate_product_mesh",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "trellis",
		repo: "microsoft/TRELLIS-image-large",
		revision: "main",
		hfPath: "ckpts/slat_flow_img_dit_L_64l8p2_fp16.json",
		destFolder: "trellis",
		destName: "TRELLIS-image-large/ckpts/slat_flow_img_dit_L_64l8p2_fp16.json",
		minBytes: 100,
		note: "Model config for the checkpoint above.",
	},
	{
		id: "trellis-slat-dec-mesh",
		capability: "editor_generate_product_mesh",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "trellis",
		repo: "microsoft/TRELLIS-image-large",
		revision: "main",
		hfPath: "ckpts/slat_dec_mesh_swin8_B_64l8m256c_fp16.safetensors",
		destFolder: "trellis",
		destName: "TRELLIS-image-large/ckpts/slat_dec_mesh_swin8_B_64l8m256c_fp16.safetensors",
		minBytes: 50000000,
		note: "SLat mesh decoder (FlexiCubes, use_color).",
	},
	{
		id: "trellis-slat-dec-mesh-json",
		capability: "editor_generate_product_mesh",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "trellis",
		repo: "microsoft/TRELLIS-image-large",
		revision: "main",
		hfPath: "ckpts/slat_dec_mesh_swin8_B_64l8m256c_fp16.json",
		destFolder: "trellis",
		destName: "TRELLIS-image-large/ckpts/slat_dec_mesh_swin8_B_64l8m256c_fp16.json",
		minBytes: 100,
		note: "Model config for the checkpoint above.",
	},
	{
		id: "trellis-dinov2-vitl14-reg",
		capability: "editor_generate_product_mesh",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "trellis",
		url: "https://dl.fbaipublicfiles.com/dinov2/dinov2_vitl14/dinov2_vitl14_reg4_pretrain.pth",
		destFolder: "trellis",
		destName: "dinov2_vitl14_reg4_pretrain.pth",
		minBytes: 1_000_000_000,
		note: "DINOv2 ViT-L/14 + registers (Apache-2.0), TRELLIS' image encoder. Loaded into the pinned dinov2-code checkout; no torch.hub download at run time.",
	},
	{
		id: "qwen-image-unet",
		capability: "comfy_txt2img",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "qwen-image",
		repo: "Comfy-Org/Qwen-Image_ComfyUI",
		revision: "main",
		hfPath: "split_files/diffusion_models/qwen_image_fp8_e4m3fn.safetensors",
		destFolder: "diffusion_models",
		destName: "qwen_image_fp8_e4m3fn.safetensors",
		match: ["qwen_image_fp8"],
		minBytes: 15_000_000_000,
		note: "Locked txt2img.json. 20B MMDiT fp8; text-in-image is the reason we run it.",
	},
	{
		id: "qwen-image-vae",
		capability: "comfy_txt2img",
		runtime: "comfy",
		phase: "first-boot",
		// Shared with Qwen Image Edit 2511; prefetch skips a file already there.
		bundles: ["qwen-image", "qwen-image-edit"],
		repo: "Comfy-Org/Qwen-Image_ComfyUI",
		revision: "main",
		hfPath: "split_files/vae/qwen_image_vae.safetensors",
		destFolder: "vae",
		destName: "qwen_image_vae.safetensors",
		match: ["qwen_image_vae"],
		minBytes: 50_000_000,
	},
	{
		id: "qwen-image-clip",
		capability: "comfy_txt2img",
		runtime: "comfy",
		phase: "first-boot",
		// Shared with Qwen Image Edit 2511; prefetch skips a file already there.
		bundles: ["qwen-image", "qwen-image-edit"],
		repo: "Comfy-Org/Qwen-Image_ComfyUI",
		revision: "main",
		hfPath: "split_files/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors",
		destFolder: "text_encoders",
		destName: "qwen_2.5_vl_7b_fp8_scaled.safetensors",
		match: ["qwen_2.5_vl_7b"],
		minBytes: 5_000_000_000,
	},
	// ── Edit: Qwen Image Edit 2511 (Apache-2.0), a choice beside klein ────
	// Retired 2026-11-16 (klein held the body better in the A/B) and brought back
	// 2026-12-07 as the caller's choice (`editModel: "qwen-edit-2511"`).
	// klein stays the default and the only model the
	// internal pipelines (interview plates, frame extend, clear glass) use. Same
	// files and revisions as the Studio Space (workers/zerogpu-studio/app.py).
	{
		id: "qwen-image-edit-unet",
		capability: "comfy_image_edit_2511",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "qwen-image-edit",
		repo: "Comfy-Org/Qwen-Image-Edit_ComfyUI",
		revision: "f68ace85e60b4a02a323e394253731947657b7d2",
		hfPath: "split_files/diffusion_models/qwen_image_edit_2511_fp8mixed.safetensors",
		destFolder: "diffusion_models",
		destName: "qwen_image_edit_2511_fp8mixed.safetensors",
		match: ["qwen_image_edit_2511", "fp8mixed"],
		minBytes: 15_000_000_000,
		note: "Locked qwen_image_edit_2511.json. 1–3 pictures → one still, Lightning 4 steps CFG 1.",
	},
	{
		id: "qwen-image-edit-lora",
		capability: "comfy_image_edit_2511",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "qwen-image-edit",
		repo: "lightx2v/Qwen-Image-Edit-2511-Lightning",
		revision: "107d238d68b8387e32843d0b4a2e24ceb0d3ad86",
		hfPath: "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors",
		destFolder: "loras",
		destName: "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors",
		match: ["Qwen-Image-Edit-2511-Lightning-4steps"],
		minBytes: 500_000_000,
	},
	// ── Compose: FLUX.2 klein 4B distilled (Apache-2.0, not gated) ───────
	{
		id: "flux2-klein-unet",
		capability: "comfy_image_edit",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "flux2-klein",
		repo: "black-forest-labs/FLUX.2-klein-4b-fp8",
		revision: "5b4408e59397a4a37ccb46afe426d8ed86379441",
		hfPath: "flux-2-klein-4b-fp8.safetensors",
		destFolder: "diffusion_models",
		destName: "flux-2-klein-4b-fp8.safetensors",
		match: ["flux-2-klein-4b-fp8"],
		minBytes: 4_000_000_000,
		note: "Locked flux2_klein_edit.json. 1–3 refs → one still, 4 steps CFG 1, ~8 s on a 3090. The only compose model since 2026-11-16.",
	},
	{
		id: "flux2-klein-clip",
		capability: "comfy_image_edit",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "flux2-klein",
		repo: "Comfy-Org/z_image_turbo",
		revision: "6fc90a3b1b653e935a0d175e260736de25b84df5",
		hfPath: "split_files/text_encoders/qwen_3_4b.safetensors",
		destFolder: "text_encoders",
		destName: "qwen_3_4b.safetensors",
		match: ["qwen_3_4b"],
		minBytes: 8_000_000_000,
		note: "Qwen3 4B text encoder, CLIPLoader type flux2.",
	},
	{
		id: "flux2-klein-vae",
		capability: "comfy_image_edit",
		runtime: "comfy",
		phase: "first-boot",
		bundle: "flux2-klein",
		// The Apache-2.0 klein repackage, not Comfy-Org/flux2-dev (FLUX [dev] Non-Commercial):
		// the 250 float tensors are byte-identical, the keys are in the original (non-diffusers) layout.
		repo: "Comfy-Org/flux2-klein-4B",
		revision: "5b3abca5c0dc1ecd4eaf3340868d09063fc1c965",
		hfPath: "split_files/vae/flux2-vae.safetensors",
		destFolder: "vae",
		destName: "flux2-vae.safetensors",
		match: ["flux2-vae"],
		minBytes: 300_000_000,
		sha256: "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3",
		// The Comfy-Org/flux2-dev copy (FLUX [dev] Non-Commercial repo) at the same
		// path, 2,264 bytes larger: deleted and replaced on the next fetch.
		retires: [{ path: "vae/flux2-vae.safetensors", bytes: 336_213_556 }],
	},

	// ── face-box.py's Python (scripts/install-face-venv.sh) ──
	// The face half of the MuseTalk sidecar's venv, which went with MuseTalk on
	// 2026-12-03 (D14). Optional: a box on an older image runs face-box.py in
	// /opt/musetalk-venv, and face-box.mjs falls back to it.
	{
		id: "face-venv",
		capability: "talking-scene",
		runtime: "sidecar",
		phase: "image-code",
		optional: true,
		absPath: "/opt/face-venv/bin/python",
		python: "/opt/face-venv/bin/python",
		imports: ["numpy", "onnxruntime", "cv2"],
	},

	// ── Optional: Qwen llama-server (27B text; 8B vision also in FIRST_BOOT_BACKGROUND_ORDER) ──
	{
		id: "qwen38-27b-gguf",
		capability: "llm_qwen38",
		runtime: "llm",
		phase: "first-boot",
		bundle: "qwen38-27b",
		optional: true,
		selfContained: true,
		repo: "ggml-org/Qwen3.8-27B-GGUF",
		revision: "main",
		hfPath: "Qwen3.8-27B-Q4_K_M.gguf",
		absPath: "/opt/llm/Qwen3.8-27B-Q4_K_M.gguf",
		minBytes: 15_000_000_000,
	},
	{
		id: "qwen3vl-8b-gguf",
		capability: "llm_qwen38_vision",
		runtime: "llm",
		phase: "first-boot",
		bundle: "qwen3vl-8b",
		optional: true,
		selfContained: true,
		repo: "Qwen/Qwen3-VL-8B-Instruct-GGUF",
		revision: "main",
		hfPath: "Qwen3VL-8B-Instruct-Q4_K_M.gguf",
		absPath: "/opt/llm/Qwen3VL-8B-Instruct-Q4_K_M.gguf",
		minBytes: 4_000_000_000,
		note: "Vision GGUF (~5.03GB). llamaArgs -m only when withMmproj; text SVG stays on 27B.",
	},
	{
		id: "qwen3vl-8b-mmproj",
		capability: "llm_qwen38_vision",
		runtime: "llm",
		phase: "first-boot",
		bundle: "qwen3vl-8b",
		optional: true,
		selfContained: true,
		repo: "Qwen/Qwen3-VL-8B-Instruct-GGUF",
		revision: "main",
		hfPath: "mmproj-Qwen3VL-8B-Instruct-F16.gguf",
		absPath: "/opt/llm/mmproj-Qwen3VL-8B-Instruct-F16.gguf",
		minBytes: 600_000_000,
		note: "Qwen3-VL 8B F16 projector (~1.16GB). Pair with qwen3vl-8b-gguf.",
	},
	{
		id: "nsfw-384",
		capability: "nudenet",
		runtime: "sidecar",
		phase: "first-boot",
		bundle: "nsfw-384",
		optional: true,
		selfContained: true,
		// ICIJ's ONNX conversion of Marqo/nsfw-image-detection-384 (both Apache-2.0),
		// unmodified. Same repo/revision/path as NSFW_MODEL in nudenet.mjs.
		repo: "ICIJ/nsfw-image-detection-384-onnx",
		revision: "4f63fac119fb24a9d98393e57549b1427530ca52",
		hfPath: "marqo-nsfw-384.onnx",
		absPath: "/opt/nsfw/marqo-nsfw-384.onnx",
		minBytes: 20_000_000,
		sha256: "50256dde930a4ceeb8953246ba7345158e02cc0a201a173402ab3e6e3a76f40a",
		note: "Marqo/nsfw-image-detection-384 (ViT-Tiny, whole-frame NSFW/SFW), ICIJ's ONNX export, Apache-2.0, 22,450,955 bytes. The mirror bucket carries it at ICIJ/nsfw-image-detection-384-onnx/resolve/<rev>/marqo-nsfw-384.onnx (mirror-models workflow, the nsfw-384-mirror row); huggingface.co is the fallback. CPU only. Before the Qwen GGUF.",
	},
	{
		id: "dinov2-small",
		capability: "vision_index",
		runtime: "sidecar",
		phase: "first-boot",
		bundle: "vision-index",
		optional: true,
		selfContained: true,
		repo: "Xenova/dinov2-small",
		revision: "c2bb04a51fab207c420665f1946016107bffc701",
		hfPath: "onnx/model_quantized.onnx",
		url: "https://huggingface.co/Xenova/dinov2-small/resolve/c2bb04a51fab207c420665f1946016107bffc701/onnx/model_quantized.onnx",
		absPath: "/opt/vision-index/dinov2-small.onnx",
		minBytes: 8_000_000,
		note: "DINOv2-small appearance embeddings. CPU only. Do not steal CUDA.",
	},
	{
		id: "yolos-tiny",
		capability: "vision_index",
		runtime: "sidecar",
		phase: "first-boot",
		bundle: "vision-index",
		optional: true,
		selfContained: true,
		repo: "Xenova/yolos-tiny",
		revision: "4c9a10a995f309a4183e74e0f5e9963418e7462d",
		hfPath: "onnx/model_quantized.onnx",
		url: "https://huggingface.co/Xenova/yolos-tiny/resolve/4c9a10a995f309a4183e74e0f5e9963418e7462d/onnx/model_quantized.onnx",
		absPath: "/opt/vision-index/yolos-tiny.onnx",
		minBytes: 5_000_000,
		note: "YOLOS-tiny COCO 80. CPU only. Apache-2.0 — not Ultralytics.",
	},
];

function entryBundles(entry) {
	if (Array.isArray(entry.bundles)) return entry.bundles;
	if (entry.bundle) return [entry.bundle];
	return [];
}

export function bundleEntries(bundleId) {
	return STACK.filter((e) => entryBundles(e).includes(bundleId));
}

/** CLI `fetch-comfy-weights.mjs` (no --bundle / --all) skips these. The worker
 * prefetch still pulls I2V/T2V 14B in the background after Chrome is up.
 * qwen38-27b is queued by the controller, not via this CLI default. */
export const FIRST_BOOT_SKIP_DEFAULT = new Set([
	"wan-i2v-14b",
	"wan-t2v-14b",
	"wan-s2v-14b",
	"wan-draft-lora",
	// Choices beside klein and the 14B (2026-12-07): fetched last in the background
	// order, so a box is ready without them.
	"qwen-image-edit",
	"wan-ti2v-5b",
	// Measurement-only, ~57GB. Pull it by hand, never on boot.
	"wan-i2v-14b-fp16",
	"qwen38-27b",
	"qwen3vl-8b",
	"nsfw-384",
	"vision-index",
]);

/** Worker boot order.
 * Upscale, then Qwen-Image and FLUX.2 klein (compose, 12.4 GB), so a still
 * can be made while the multi-hour Wan 14B pairs are still
 * arriving. Qwen3-VL is not in this list: the 3090 image does not run it.
 * Do not start Comfy for this. */
export const FIRST_BOOT_BACKGROUND_ORDER = [
	"realesrgan",
	"ambient-beds",
	"qwen-image",
	"flux2-klein",
	"trellis",
	"wan-i2v-14b",
	// Every speaking scene and interview line (the only lip-sync since
	// 2026-12-03), so straight after the I2V pair the silent parts need.
	"wan-s2v-14b",
	"wan-t2v-14b",
	// Small, and useless before the experts it accelerates have landed. After
	// both, since the draft tier covers I2V and T2V alike.
	"wan-draft-lora",
	// The caller's choices (2026-12-07 D1), last: about
	// 21 GB for 2511 (its VAE and VL encoder are qwen-image's) and 17 GB for the 5B.
	// A job that names one is held (drain) and pulls it to the front.
	"qwen-image-edit",
	"wan-ti2v-5b",
];

export const BUNDLE_FEATURE = {
	realesrgan: "comfy_upscale",
	trellis: "comfy_trellis",
	"qwen-image": "comfy_txt2img",
	"flux2-klein": "comfy_image_edit",
	"qwen-image-edit": "comfy_image_edit_2511",
	"wan-i2v-14b": "comfy_i2v",
	"wan-t2v-14b": "comfy_t2v",
	"wan-s2v-14b": "comfy_s2v",
	"wan-draft-lora": "comfy_i2v_draft",
	"wan-ti2v-5b": "comfy_ti2v_5b",
	"qwen38-27b": "llm_qwen38",
	"qwen3vl-8b": "llm_qwen38_vision",
	"nsfw-384": "nudenet",
	// Separate feature: different weights, pulled independently. Must stay in
	// step with lib/fleet/features.ts, where one flag for both bundles made a
	// box's nudenet reading track whichever of the two resolved last.
	"vision-index": "vision_index",
};

export function requiredBundles() {
	return [
		...new Set(
			STACK.filter((e) => e.phase === "first-boot" && !e.optional)
				.flatMap(entryBundles)
				.filter((id) => id && !FIRST_BOOT_SKIP_DEFAULT.has(id)),
		),
	];
}

export function bundleIsSelfContained(bundleId) {
	return bundleEntries(bundleId).some((e) => e.selfContained);
}

function isImageWeightPhase(phase) {
	return phase === "image-core" || phase === "image-stream";
}

/** Repos baked at the `core` tier. */
export const CORE_REPOS = new Set(
	STACK.filter((e) => e.phase === "image-core" && e.repo).map((e) => e.repo),
);

export function bakesRepo(repo, tier = bakeTier()) {
	if (tier === "none") return false;
	const entries = STACK.filter((e) => e.repo === repo && isImageWeightPhase(e.phase));
	if (tier === "all") return entries.length > 0;
	return entries.some((e) => e.phase === "image-core");
}

export const PACK_SOURCE_REPO = Object.fromEntries(
	STACK.filter((e) => e.pack && e.repo).map((e) => [e.pack, e.repo]),
);

function toHfBake(entry) {
	return {
		repo: entry.repo,
		revision: entry.revision,
		bigAllow: entry.bigAllow,
		onlyBigAllow: entry.onlyBigAllow,
		pathPrefixAllow: entry.pathPrefixAllow,
		includeAllUnderPrefix: entry.includeAllUnderPrefix,
		includeLargeBins: entry.includeLargeBins,
	};
}

/** HF repos the image bake / mirror table downloads (not packs, not first-boot). */
export function imageBakeModels() {
	return STACK.filter(
		(e) => e.repo && !e.pack && (e.phase === "image-core" || e.phase === "image-stream"),
	).map(toHfBake);
}

export function prewarmBakeModels() {
	if (process.env.PREWARM_BROWSER_AI !== "1") return [];
	return STACK.filter((e) => e.phase === "image-prewarm" && e.repo && !e.pack).map(
		toHfBake,
	);
}

/** In-Chrome Qwen 9B. The browser-editor payload sets BAKE_QWEN9B=1 on the qwen9b tier. */
export function bakesQwen9b() {
	return process.env.BAKE_QWEN9B === "1";
}

export function qwen9bBakeModels() {
	if (!bakesQwen9b()) return [];
	return STACK.filter((e) => e.phase === "image-qwen9b" && e.repo && !e.pack).map(
		toHfBake,
	);
}

/** In-Chrome Qwen 4B. The browser-editor payload sets BAKE_QWEN4B=1 on the qwen4b tier. */
export function bakesQwen4b() {
	return process.env.BAKE_QWEN4B === "1";
}

export function qwen4bBakeModels() {
	if (!bakesQwen4b()) return [];
	return STACK.filter((e) => e.phase === "image-qwen4b" && e.repo && !e.pack).map(
		toHfBake,
	);
}

/** In-Chrome Chatterbox. The 9B and 4B editor tiers set BAKE_CHATTERBOX=1. */
export function bakesChatterbox() {
	return process.env.BAKE_CHATTERBOX === "1";
}

export function chatterboxBakeModels() {
	if (!bakesChatterbox()) return [];
	return STACK.filter((e) => e.id === "chatterbox").map(toHfBake);
}

/**
 * Word-timestamp Whisper for every editor tier and the vision image. They set
 * BAKE_WHISPER_SMALL=1 and do not bake Xenova/whisper-tiny.en.
 */
export function bakesWhisperSmall() {
	return process.env.BAKE_WHISPER_SMALL === "1";
}

export function whisperSmallBakeModels() {
	if (!bakesWhisperSmall()) return [];
	return STACK.filter((e) => e.id === "whisper-small").map(toHfBake);
}

export function mirrorExtraModels() {
	if (process.env.MIRROR_EXTRAS !== "1") return [];
	return STACK.filter((e) => e.phase === "image-mirror").map(toHfBake);
}

/** Flat packs the app fetches from its own origin. Always listed for the manifest. */
export const FLAT_PACKS = STACK.filter((e) => e.pack).map((e) => ({
	repo: e.repo,
	revision: e.revision,
	pack: e.pack,
	pathPrefixAllow: e.pathPrefixAllow,
	rename: e.rename,
}));

export function requiredHfGroups() {
	return STACK.filter((e) => {
		if (e.phase === "image-qwen9b" && !bakesQwen9b()) return false;
		if (e.phase === "image-qwen4b" && !bakesQwen4b()) return false;
		return e.runtime === "browser" && e.label && e.verifyFiles && !e.pack;
	}).map((e) => ({
		label: e.label,
		repo: e.repo,
		revision: e.revision,
		files: e.verifyFiles,
	}));
}

export function requiredPackGroups() {
	return STACK.filter((e) => e.pack && e.verifyFiles).map((e) => ({
		label: e.label,
		pack: e.pack,
		files: e.verifyFiles,
	}));
}

/** Comfy / sidecar files that must exist together before a box takes that job. */
export function firstBootFiles() {
	return STACK.filter((e) => e.phase === "first-boot");
}
