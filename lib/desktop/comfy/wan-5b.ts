/**
 * Wan 2.2 TI2V 5B for Macs too small for the 14B (D13): one model for Animate
 * image and Text to video, on ComfyUI's own nodes (`Wan22ImageToVideoLatent`,
 * one KSampler) and ComfyUI-GGUF's loaders. The 14B stays the one we feature:
 * a Mac with WAN_14B_MIN_MEMORY_GB or more gets it, a smaller one gets the 5B
 * unless the person chose to send those jobs elsewhere (their own GPU machine
 * from Settings → My GPU, an AWS server for example, else the cloud).
 *
 * Files (checked 2026-12-04, Apache-2.0, ungated, Wan-AI's own model and
 * Google's umT5): QuantStack's 5B Q8_0, city96's umT5 Q8_0 and Comfy-Org's
 * Wan 2.2 VAE (the 5B has its own VAE, 16× smaller latents). About 13 GB.
 * Sampling as ComfyUI's own TI2V 5B template: uni_pc, simple, CFG 5, shift 8,
 * 24 fps. No end frame and no talking: those need the 14B.
 *
 * Pure: no Node, no Electron.
 */
import type { ComfyPlatform } from "./checklist";
import type { ModelFile } from "./features";
import { SCENE_PRESETS, WAN_NEG, WAN_SHIFT, wanI2vPrompt, wanQualitySteps, wanSize, wanT2vPrompt } from "./wan-builtin";

export const WAN_5B_WORKFLOW = "wan22_ti2v_5b_builtin";
/** The ready kind a Mac on the 5B adds, so the account route and the interview know it is not the 14B. */
export const WAN_5B_KIND = "wan_5b";
/**
 * The ready kind for the 5B by choice (`model: "wan-5b"` on an i2v or t2v job), on any
 * computer whose 5B files are in (features.ts "fast-video"). Not WAN_5B_KIND, which says
 * this computer has only the 5B.
 */
export const VIDEO_5B_KIND = "video_5b";
export const WAN_5B_FPS = 24;
/** 5 s at 24 fps, the model's own length. */
export const WAN_5B_MAX_FRAMES = 121;
/** The 5B's latents are 16× smaller and its node steps by 32. */
export const WAN_5B_MULTIPLE = 32;
export const WAN_5B_MAX_SIDE = 832;
export const WAN_5B_CFG = 5;
export const WAN_5B_SAMPLER = "uni_pc";
export const WAN_5B_SCHEDULER = "simple";

/** The memory a Mac needs for the 14B GGUF pair (D12), and for the 5B at all. */
export const WAN_14B_MIN_MEMORY_GB = 64;
export const WAN_5B_MIN_MEMORY_GB = 16;

export const WAN_5B_MODELS = {
	unet: "Wan2.2-TI2V-5B-Q8_0.gguf",
	textEncoder: "umt5-xxl-encoder-Q8_0.gguf",
	vae: "wan2.2_vae.safetensors",
} as const;

export const WAN_5B_FILES: readonly ModelFile[] = [
	{
		folder: "diffusion_models",
		name: WAN_5B_MODELS.unet,
		minBytes: 5_400_179_040,
		sha256: "57bece983817ab2f957546683bb670f13be7d99022d45674840cd999a050ea8f",
		url: `https://huggingface.co/QuantStack/Wan2.2-TI2V-5B-GGUF/resolve/57437632ddd08bdcbd1508c866aa22e126ed51d2/${WAN_5B_MODELS.unet}`,
	},
	{
		folder: "text_encoders",
		name: WAN_5B_MODELS.textEncoder,
		minBytes: 6_043_068_256,
		sha256: "2521d4de0bf9e1cc6549866463ceae85e4ec3239bc6063f7488810be39033bbc",
		url: `https://huggingface.co/city96/umt5-xxl-encoder-gguf/resolve/b535255bee98c2b0a59ea7c0ae2dcd0c6657b3b7/${WAN_5B_MODELS.textEncoder}`,
	},
	{
		folder: "vae",
		name: WAN_5B_MODELS.vae,
		minBytes: 1_409_400_960,
		sha256: "e40321bd36b9709991dae2530eb4ac303dd168276980d3e9bc4b6e2b75fed156",
		url: `https://huggingface.co/Comfy-Org/Wan_2.2_ComfyUI_Repackaged/resolve/5df3a4a3ed0628002308022198249dbbbd045d09/split_files/vae/${WAN_5B_MODELS.vae}`,
	},
];

/** What a small Mac does with Animate image and Text to video: the 5B here, or send them elsewhere. */
export type SmallMacChoice = "5b" | "cloud";
/** Which Wan runs Animate image and Text to video here: the 14B, the 5B, or none (elsewhere). */
export type WanModel = "14b" | "5b" | "cloud";

/**
 * The 14B whenever the computer can hold it (every non-Mac, and a Mac with 64 GB
 * or more, or whose memory is unknown); else the 5B, unless the person chose
 * elsewhere or the Mac has under 16 GB.
 */
export function wanModelFor(platform: ComfyPlatform, memoryGb: number | null, choice: SmallMacChoice = "5b"): WanModel {
	if (platform !== "apple" || memoryGb == null || memoryGb >= WAN_14B_MIN_MEMORY_GB) return "14b";
	if (choice === "cloud" || memoryGb < WAN_5B_MIN_MEMORY_GB) return "cloud";
	return "5b";
}

export interface Wan5bPlan {
	prompt: string;
	negative: string;
	width: number;
	height: number;
	frames: number;
	fps: number;
	steps: number;
	cfg: number;
	seed: number;
}

export interface Wan5bRequest {
	prompt?: string | null;
	durationSec?: number | null;
	quality?: string | null;
	seed?: number | null;
	/** The picture's size for Animate image; absent for Text to video. */
	imageWidth?: number | null;
	imageHeight?: number | null;
	ratio?: string | null;
	orientation?: string | null;
}

/** A 4n+1 count at 24 fps (the first frame plus the seconds'), at most 121: 5 s is the model's own 121. */
export function wan5bFrames(durationSec: number): number {
	const raw = Math.min(Math.max(1, Math.round(Number(durationSec) * WAN_5B_FPS) + 1), WAN_5B_MAX_FRAMES);
	return Math.floor((raw - 1) / 4) * 4 + 1;
}

export function planWan5b(req: Wan5bRequest, random: () => number = Math.random): Wan5bPlan {
	const image = Number(req.imageWidth) > 0 && Number(req.imageHeight) > 0;
	const duration = Math.min(5, Math.max(1, Number(req.durationSec) || 3));
	const size = image ? wanSize(Number(req.imageWidth), Number(req.imageHeight), WAN_5B_MULTIPLE, WAN_5B_MAX_SIDE) : scenePreset(req);
	return {
		prompt: image ? wanI2vPrompt(req.prompt) : wanT2vPrompt(req.prompt),
		negative: WAN_NEG,
		...size,
		frames: wan5bFrames(duration),
		fps: WAN_5B_FPS,
		steps: wanQualitySteps(req.quality),
		cfg: WAN_5B_CFG,
		seed: Number(req.seed) > 0 ? Math.floor(Number(req.seed)) : 1 + Math.floor(random() * 0xfffffffe),
	};
}

/** The 14B's scene presets (832×480, 480×832, 480×480) already step by 32. */
function scenePreset(req: Wan5bRequest): { width: number; height: number } {
	const r = String(req.ratio ?? "").trim();
	const o = String(req.orientation ?? "").trim().toLowerCase();
	if (r === "9:16" || o === "portrait" || o === "vertical") return { ...SCENE_PRESETS["9:16"] };
	if (r === "1:1" || o === "square") return { ...SCENE_PRESETS["1:1"] };
	return { ...SCENE_PRESETS["16:9"] };
}

type GraphNode = { class_type: string; inputs: Record<string, unknown> };

/** Animate image with a picture, Text to video without one; frames saved for the app's encoder. */
export function wan5bGraph(plan: Wan5bPlan, image: string | null, prefix = "action_editor_wan5b"): Record<string, GraphNode> {
	const m = WAN_5B_MODELS;
	return {
		"1": { class_type: "UnetLoaderGGUF", inputs: { unet_name: m.unet } },
		"3": { class_type: "ModelSamplingSD3", inputs: { model: ["1", 0], shift: WAN_SHIFT } },
		"5": { class_type: "CLIPLoaderGGUF", inputs: { clip_name: m.textEncoder, type: "wan" } },
		"6": { class_type: "CLIPTextEncode", inputs: { clip: ["5", 0], text: plan.prompt } },
		"7": { class_type: "CLIPTextEncode", inputs: { clip: ["5", 0], text: plan.negative } },
		"8": { class_type: "VAELoader", inputs: { vae_name: m.vae } },
		"9": {
			class_type: "Wan22ImageToVideoLatent",
			inputs: { vae: ["8", 0], width: plan.width, height: plan.height, length: plan.frames, batch_size: 1, ...(image ? { start_image: ["10", 0] } : {}) },
		},
		...(image ? { "10": { class_type: "LoadImage", inputs: { image } } } : {}),
		"11": {
			class_type: "KSampler",
			inputs: {
				model: ["3", 0],
				seed: plan.seed,
				steps: plan.steps,
				cfg: plan.cfg,
				sampler_name: WAN_5B_SAMPLER,
				scheduler: WAN_5B_SCHEDULER,
				positive: ["6", 0],
				negative: ["7", 0],
				latent_image: ["9", 0],
				denoise: 1,
			},
		},
		"13": { class_type: "VAEDecode", inputs: { samples: ["11", 0], vae: ["8", 0] } },
		"14": { class_type: "SaveImage", inputs: { images: ["13", 0], filename_prefix: prefix } },
	};
}

/** The node classes the 5B graph uses, with and without a picture, for the checklist. */
export function wan5bNodes(): string[] {
	const plan = planWan5b({ seed: 1 });
	const graphs = [wan5bGraph(plan, null), wan5bGraph(plan, "x.png")];
	return [...new Set(graphs.flatMap((g) => Object.values(g).map((n) => n.class_type)))].sort();
}
