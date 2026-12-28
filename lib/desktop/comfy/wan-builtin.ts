/**
 * Animate image (Wan 2.2 I2V 14B) on ComfyUI's own nodes, no custom pack
 * (the desktop ComfyUI plan, stage 3, D2). The box runs the same model
 * through kijai's WanVideoWrapper (workers/ai-image-video/comfy/custom_nodes/
 * openreel_locked/nodes.py `_run_wan_i2v`); everything that decides the clip
 * here is a port of that code, and test/desktop-comfy-wan-builtin.test.ts runs
 * the Python originals against these to keep them equal:
 *
 * - frames: `_wan_num_frames` (at most 81, 4n+1);
 * - steps and guidance by quality: `_wan_quality_steps`, `_wan_quality_cfg`;
 * - where the high-noise expert hands over: `_wan_step_split` (a sigma
 *   boundary at shift 8, not half the steps);
 * - size: `_resolve_scene_size`, the shape the job asks for, else the
 *   picture's own through `_wan_size` (long side 832, never enlarged, 16s);
 * - the prompt: `_with_body_lock`, DEFAULT_WALK_PROMPT, WAN_NEG.
 *
 * - the sampler: the box's default `dpm++_sde` (`_wan_scheduler`) is the
 *   wrapper's FlowDPMSolverMultistepScheduler with `sde-dpmsolver++`, order 2:
 *   DPM-Solver++(2M) SDE, which is ComfyUI's own `dpmpp_2m_sde`. Its sigmas
 *   (linear, then `shift*s / (1 + (shift-1)*s)`, a final zero) are what the
 *   `simple` schedule picks under ModelSamplingSD3 at the same shift. Each
 *   expert starts its own solver history on both, as two samplers do. Only
 *   the SDE noise differs (ComfyUI's Brownian tree against torch's generator),
 *   so a seed gives a like clip, not the same one. Beta until a desktop clip
 *   and a box clip from the same inputs are compared.
 *
 * The graph ends in SaveImage, one PNG per frame: the app joins them with its
 * own FFmpeg and H.264 encoder (no SaveVideo, whose format option changes
 * between ComfyUI versions).
 *
 * Text to video (stage 7) is the same pair of experts from Wan 2.2 T2V 14B on
 * an empty latent (EmptyHunyuanLatentVideo, as ComfyUI's own T2V example), the
 * box's `_run_wan_t2v`: its hand-over boundary (WAN_BOUNDARY_T2V), the same
 * size rule (16:9 when nothing is asked) and the prompt as written (no body
 * lock: there is no body to hold).
 *
 * Pure: no Node, no Electron.
 */

export const WAN_BUILTIN_I2V_WORKFLOW = "wan22_i2v_builtin";

/** The box's `dpm++_sde` as ComfyUI's own sampler and schedule (see above). */
export const WAN_BUILTIN_SAMPLER = "dpmpp_2m_sde";
export const WAN_BUILTIN_SCHEDULER = "simple";

/** The model files, by ComfyUI's own repackaged names (stack-plan rows). */
export const WAN_BUILTIN_I2V_MODELS = {
	high: "wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors",
	low: "wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors",
	vae: "wan_2.1_vae.safetensors",
	// ComfyUI's CLIPLoader (type wan) reads this one; the box's wrapper reads Wan-AI's .pth instead.
	textEncoder: "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
} as const;

export const WAN_BUILTIN_T2V_WORKFLOW = "wan22_t2v_builtin";

/** T2V's own experts; the VAE and text encoder are the I2V ones. */
export const WAN_BUILTIN_T2V_MODELS = {
	high: "wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors",
	low: "wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors",
	vae: WAN_BUILTIN_I2V_MODELS.vae,
	textEncoder: WAN_BUILTIN_I2V_MODELS.textEncoder,
} as const;

/**
 * Draft previews ("Fast previews"): lightx2v's own Apache-2.0 4-step distill
 * pair for Wan 2.2 I2V (stack-plan bundle wan-draft-lora, the boxes' files),
 * through ComfyUI's LoraLoaderModelOnly on each expert. Draft only, as on a
 * box (nodes.py _draft_loras): the distill flattens expression and pins CFG
 * at 1.0. Without the pair, draft runs the ordinary 12 steps.
 */
export const WAN_DRAFT_LORAS = {
	high: "wan2.2_i2v_A14b_high_noise_lora_rank64_lightx2v_4step_1022.safetensors",
	low: "wan2.2_i2v_A14b_low_noise_lora_rank64_lightx2v_4step_1022.safetensors",
} as const;
/** Text to video's pair from the same release (1217 build), same licence. */
export const WAN_DRAFT_LORAS_T2V = {
	high: "wan2.2_t2v_A14b_high_noise_lora_rank64_lightx2v_4step_1217.safetensors",
	low: "wan2.2_t2v_A14b_low_noise_lora_rank64_lightx2v_4step_1217.safetensors",
} as const;
export const WAN_DRAFT_LORA_STEPS = 4;
/** The ready kind the Fast previews row adds when the pair and the loader are there. */
export const WAN_DRAFT_KIND = "i2v_draft";

/** `_is_draft`: the qualities a box renders as a preview. */
export function isDraftQuality(quality?: string | null): boolean {
	return ["fast", "draft", "motion"].includes(String(quality || "full").trim().toLowerCase());
}

export const WAN_SHIFT = 8.0;
export const WAN_BOUNDARY_I2V = 0.9;
export const WAN_BOUNDARY_T2V = 0.875;
export const WAN_FPS = 16;
export const WAN_MAX_FRAMES = 81;
export const WAN_MAX_SIDE = 832;

export const DEFAULT_WALK_PROMPT =
	"the same character lowers the waving hand, then walks slowly from left to " +
	"right across the frame, camera locked, stays facing the camera, hat brim " +
	"in front, arms swing gently and slowly at his sides, no waving, no fast " +
	"hand motion, full body visible, feet plant on the floor, same clothes and face, " +
	"same body size and build, same weight, same body proportions";

export const BODY_LOCK_SUFFIX = "same body size and build, same weight, same body proportions";

export const WAN_NEG =
	"blurry, morphing, extra limbs, distorted face, watermark, text, " +
	"low quality, jitter, morphing clothes, turning away from camera, " +
	"back of head, backwards cap, melting feet, extra fingers, " +
	"camera orbit, profile view, standing still, frozen pose, waving, " +
	"hand on face, hand covering mouth, finger on lips";

/** `_wan_num_frames`: a 4n+1 count Wan takes, at most 81. */
export function wanNumFrames(durationSec: number, fps: number): number {
	const raw = Math.min(Math.max(1, pyRound(Number(durationSec) * Math.trunc(fps))), WAN_MAX_FRAMES);
	return Math.floor((raw - 1) / 4) * 4 + 1;
}

/** `_wan_quality_steps`: draft 12, standard 20, final 30. */
export function wanQualitySteps(quality?: string | null): number {
	const q = String(quality || "full").trim().toLowerCase();
	if (q === "fast" || q === "draft" || q === "motion") return 12;
	if (q === "final" || q === "best" || q === "max") return 30;
	return 20;
}

/** `_wan_quality_cfg`: guidance above 1.0 only on final. */
export function wanQualityCfg(quality?: string | null): number {
	const q = String(quality || "full").trim().toLowerCase();
	return q === "final" || q === "best" || q === "max" ? 3.5 : 1.0;
}

/** `_wan_step_split`: the step where the low-noise expert takes over. */
export function wanStepSplit(steps: number, shift = WAN_SHIFT, boundary = WAN_BOUNDARY_I2V): { steps: number; mid: number } {
	const n = Math.max(4, Math.trunc(steps));
	const sh = shift && shift > 0 ? shift : 1.0;
	const denom = sh - (sh - 1.0) * boundary;
	const frac = denom <= 0 ? 0.5 : 1.0 - boundary / denom;
	const mid = Math.max(1, Math.min(n - 1, pyRound(n * frac)));
	return { steps: n, mid };
}

/** `_wan_size` (no enlarging): the long side at most 832, both sides on 16s. */
export function wanSize(width: number, height: number, multiple = 16, maxSide = WAN_MAX_SIDE): { width: number; height: number } {
	const step = Math.max(16, Math.trunc(multiple));
	const scale = Math.min(1.0, maxSide / Math.max(height, width, 1));
	return {
		width: Math.max(step, Math.floor(Math.trunc(width * scale) / step) * step),
		height: Math.max(step, Math.floor(Math.trunc(height * scale) / step) * step),
	};
}

/** `_with_body_lock`, after the box's own swap of a "hold still" prompt for the walk. */
export function wanI2vPrompt(prompt?: string | null): string {
	let text = String(prompt ?? "").trim() || DEFAULT_WALK_PROMPT;
	if (["slow camera push in", "still", "hold", "no motion"].includes(text.toLowerCase())) text = DEFAULT_WALK_PROMPT;
	const lower = text.toLowerCase();
	if (lower.includes("body proportions") || lower.includes("same body size")) return text;
	return `${text.replace(/[ ,.]+$/, "")}, ${BODY_LOCK_SUFFIX}`;
}

/** The box's SCENE_PRESETS and caps (`_resolve_scene_size`). */
export const SCENE_PRESETS = { "16:9": { width: 832, height: 480 }, "9:16": { width: 480, height: 832 }, "1:1": { width: 480, height: 480 } } as const;
const SCENE_MAX_LONG = 832;
const SCENE_MAX_SHORT = 480;

function snap16(n: number): number {
	return Math.max(16, Math.floor(Math.trunc(n) / 16) * 16);
}

function sceneRatio(raw?: string | null): keyof typeof SCENE_PRESETS | "" {
	const s = String(raw ?? "").trim().replace(/ /g, "").replace(/\//g, ":");
	if (["16:9", "1.777", "widescreen"].includes(s)) return "16:9";
	if (["9:16", "0.5625", "vertical"].includes(s)) return "9:16";
	if (["1:1", "1", "square"].includes(s)) return "1:1";
	return "";
}

/** What a job says about its clip's shape, and the size of the still it starts from (none for T2V). */
export interface WanShape {
	width?: number | null;
	height?: number | null;
	ratio?: string | null;
	orientation?: string | null;
	imageWidth?: number | null;
	imageHeight?: number | null;
}

/**
 * `_resolve_scene_size`: the shape the job asks for (pixels, then ratio, then orientation), else the
 * still's own, else 16:9. ComfyUI's Wan nodes crop the still around its middle to that size.
 */
export function wanSceneSize(req: WanShape): { width: number; height: number } {
	const w = Math.trunc(Number(req.width) || 0);
	const h = Math.trunc(Number(req.height) || 0);
	if (w >= 16 && h >= 16) {
		const long = Math.max(w, h);
		const short = Math.min(w, h);
		const scale = Math.min(SCENE_MAX_LONG / long, SCENE_MAX_SHORT / short, 1.0);
		return { width: snap16(w * scale), height: snap16(h * scale) };
	}
	const preset = sceneRatio(req.ratio);
	if (preset) return { ...SCENE_PRESETS[preset] };
	const o = String(req.orientation ?? "").trim().toLowerCase();
	if (o === "portrait" || o === "vertical") return { ...SCENE_PRESETS["9:16"] };
	if (o === "square") return { ...SCENE_PRESETS["1:1"] };
	const still = Number(req.imageWidth) > 0 && Number(req.imageHeight) > 0;
	if (still && o !== "landscape" && o !== "horizontal") return wanSize(Number(req.imageWidth), Number(req.imageHeight));
	return { ...SCENE_PRESETS["16:9"] };
}

/** `_run_wan_t2v`'s prompt: as written, the walk when empty. */
export function wanT2vPrompt(prompt?: string | null): string {
	return String(prompt ?? "").trim() || DEFAULT_WALK_PROMPT;
}

/** Python's round(): halves to even, so 4.5 → 4 as the box computes it. */
function pyRound(x: number): number {
	const floor = Math.floor(x);
	const diff = x - floor;
	if (Math.abs(diff - 0.5) < 1e-9) return floor % 2 === 0 ? floor : floor + 1;
	return Math.round(x);
}

export interface WanI2vPlan {
	prompt: string;
	negative: string;
	width: number;
	height: number;
	frames: number;
	fps: number;
	steps: number;
	mid: number;
	cfg: number;
	seed: number;
	/** The draft distill pair on both experts (Fast previews). */
	lora?: boolean;
}

/** What a job asks for, as the box's ImageToVideo node reads it. */
export interface WanI2vRequest extends WanShape {
	prompt?: string | null;
	durationSec?: number | null;
	fps?: number | null;
	quality?: string | null;
	seed?: number | null;
	/** The picture's size, read from its bytes. */
	imageWidth: number;
	imageHeight: number;
	/** Fast previews is ready here: a draft takes the 4-step distill pair. */
	draftLora?: boolean;
}

export function planWanI2v(req: WanI2vRequest, random: () => number = Math.random): WanI2vPlan {
	const fps = Math.min(30, Math.max(8, Math.trunc(Number(req.fps) || WAN_FPS)));
	const duration = Math.min(12, Math.max(1, Number(req.durationSec) || 2));
	const lora = req.draftLora === true && isDraftQuality(req.quality);
	const { steps, mid } = wanStepSplit(lora ? WAN_DRAFT_LORA_STEPS : wanQualitySteps(req.quality));
	const seed = Number(req.seed) > 0 ? Math.floor(Number(req.seed)) : 1 + Math.floor(random() * 0xfffffffe);
	return {
		prompt: wanI2vPrompt(req.prompt),
		negative: WAN_NEG,
		...wanSceneSize(req),
		frames: wanNumFrames(duration, fps),
		fps,
		steps,
		mid,
		// The distill is trained at CFG 1.0 (wanQualityCfg is already 1.0 for draft).
		cfg: lora ? 1 : wanQualityCfg(req.quality),
		seed,
		...(lora ? { lora: true } : {}),
	};
}

type GraphNode = { class_type: string; inputs: Record<string, unknown> };

export interface WanT2vRequest extends Omit<WanShape, "imageWidth" | "imageHeight"> {
	prompt?: string | null;
	durationSec?: number | null;
	fps?: number | null;
	quality?: string | null;
	seed?: number | null;
	/** Fast previews is ready here: a draft takes the 4-step distill pair. */
	draftLora?: boolean;
}

export function planWanT2v(req: WanT2vRequest, random: () => number = Math.random): WanI2vPlan {
	const fps = Math.min(30, Math.max(8, Math.trunc(Number(req.fps) || WAN_FPS)));
	const duration = Math.min(12, Math.max(1, Number(req.durationSec) || 3));
	const lora = req.draftLora === true && isDraftQuality(req.quality);
	const { steps, mid } = wanStepSplit(lora ? WAN_DRAFT_LORA_STEPS : wanQualitySteps(req.quality), WAN_SHIFT, WAN_BOUNDARY_T2V);
	const seed = Number(req.seed) > 0 ? Math.floor(Number(req.seed)) : 1 + Math.floor(random() * 0xfffffffe);
	return {
		prompt: wanT2vPrompt(req.prompt),
		negative: WAN_NEG,
		...wanSceneSize(req),
		frames: wanNumFrames(duration, fps),
		fps,
		steps,
		mid,
		cfg: lora ? 1 : wanQualityCfg(req.quality),
		seed,
		...(lora ? { lora: true } : {}),
	};
}

function twoExperts(plan: WanI2vPlan, latent: [string, number], positive: [string, number], negative: [string, number]): Record<string, GraphNode> {
	const sampler = (model: string, from: [string, number], start: number, end: number, first: boolean): GraphNode => ({
		class_type: "KSamplerAdvanced",
		inputs: {
			model: [model, 0],
			add_noise: first ? "enable" : "disable",
			noise_seed: plan.seed,
			steps: plan.steps,
			cfg: plan.cfg,
			sampler_name: WAN_BUILTIN_SAMPLER,
			scheduler: WAN_BUILTIN_SCHEDULER,
			positive,
			negative,
			latent_image: from,
			start_at_step: start,
			end_at_step: end,
			return_with_leftover_noise: first ? "enable" : "disable",
		},
	});
	return { "11": sampler("3", latent, 0, plan.mid, true), "12": sampler("4", ["11", 0], plan.mid, 10000, false) };
}

/**
 * Text to video: the I2V graph's loaders, encoders and two-expert hand-over,
 * on T2V's experts and an empty latent instead of WanImageToVideo.
 */
export function wanBuiltinT2vGraph(plan: WanI2vPlan, prefix = "action_editor_t2v"): Record<string, GraphNode> {
	const m = WAN_BUILTIN_T2V_MODELS;
	return {
		"1": { class_type: "UNETLoader", inputs: { unet_name: m.high, weight_dtype: "default" } },
		"2": { class_type: "UNETLoader", inputs: { unet_name: m.low, weight_dtype: "default" } },
		"3": { class_type: "ModelSamplingSD3", inputs: { model: [plan.lora ? "16" : "1", 0], shift: WAN_SHIFT } },
		"4": { class_type: "ModelSamplingSD3", inputs: { model: [plan.lora ? "17" : "2", 0], shift: WAN_SHIFT } },
		...(plan.lora
			? {
					"16": { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: WAN_DRAFT_LORAS_T2V.high, strength_model: 1 } },
					"17": { class_type: "LoraLoaderModelOnly", inputs: { model: ["2", 0], lora_name: WAN_DRAFT_LORAS_T2V.low, strength_model: 1 } },
				}
			: {}),
		"5": { class_type: "CLIPLoader", inputs: { clip_name: m.textEncoder, type: "wan", device: "default" } },
		"6": { class_type: "CLIPTextEncode", inputs: { clip: ["5", 0], text: plan.prompt } },
		"7": { class_type: "CLIPTextEncode", inputs: { clip: ["5", 0], text: plan.negative } },
		"8": { class_type: "VAELoader", inputs: { vae_name: m.vae } },
		"9": { class_type: "EmptyHunyuanLatentVideo", inputs: { width: plan.width, height: plan.height, length: plan.frames, batch_size: 1 } },
		...twoExperts(plan, ["9", 0], ["6", 0], ["7", 0]),
		"13": { class_type: "VAEDecode", inputs: { samples: ["12", 0], vae: ["8", 0] } },
		"14": { class_type: "SaveImage", inputs: { images: ["13", 0], filename_prefix: prefix } },
	};
}

export function wanBuiltinT2vNodes(): string[] {
	return [...new Set(Object.values(wanBuiltinT2vGraph(planWanT2v({ seed: 1 }))).map((n) => n.class_type))].sort();
}

/**
 * The API-format graph: two experts, each with ModelSamplingSD3 at shift 8,
 * sampled in turn by KSamplerAdvanced (the high-noise one hands its leftover
 * noise to the low-noise one at `mid`), decoded, saved frame by frame.
 * `image` is the name ComfyUI gave the uploaded picture. With `endImage` the
 * clip travels to that last frame, as the box's wrapper does with an
 * end_image (a caller's endImage, a drawn stand-up or shot-change still):
 * ComfyUI's own WanFirstLastFrameToVideo, which takes the same experts and
 * answers positive, negative and latent in WanImageToVideo's order.
 */
export function wanBuiltinI2vGraph(plan: WanI2vPlan, image: string, prefix = "action_editor_i2v", endImage?: string | null): Record<string, GraphNode> {
	const m = WAN_BUILTIN_I2V_MODELS;
	return {
		"1": { class_type: "UNETLoader", inputs: { unet_name: m.high, weight_dtype: "default" } },
		"2": { class_type: "UNETLoader", inputs: { unet_name: m.low, weight_dtype: "default" } },
		"3": { class_type: "ModelSamplingSD3", inputs: { model: [plan.lora ? "16" : "1", 0], shift: WAN_SHIFT } },
		"4": { class_type: "ModelSamplingSD3", inputs: { model: [plan.lora ? "17" : "2", 0], shift: WAN_SHIFT } },
		...(plan.lora
			? {
					"16": { class_type: "LoraLoaderModelOnly", inputs: { model: ["1", 0], lora_name: WAN_DRAFT_LORAS.high, strength_model: 1 } },
					"17": { class_type: "LoraLoaderModelOnly", inputs: { model: ["2", 0], lora_name: WAN_DRAFT_LORAS.low, strength_model: 1 } },
				}
			: {}),
		"5": { class_type: "CLIPLoader", inputs: { clip_name: m.textEncoder, type: "wan", device: "default" } },
		"6": { class_type: "CLIPTextEncode", inputs: { clip: ["5", 0], text: plan.prompt } },
		"7": { class_type: "CLIPTextEncode", inputs: { clip: ["5", 0], text: plan.negative } },
		"8": { class_type: "VAELoader", inputs: { vae_name: m.vae } },
		"9": {
			class_type: endImage ? "WanFirstLastFrameToVideo" : "WanImageToVideo",
			inputs: {
				positive: ["6", 0],
				negative: ["7", 0],
				vae: ["8", 0],
				width: plan.width,
				height: plan.height,
				length: plan.frames,
				batch_size: 1,
				start_image: ["10", 0],
				...(endImage ? { end_image: ["15", 0] } : {}),
			},
		},
		"10": { class_type: "LoadImage", inputs: { image } },
		...(endImage ? { "15": { class_type: "LoadImage", inputs: { image: endImage } } } : {}),
		...twoExperts(plan, ["9", 2], ["9", 0], ["9", 1]),
		"13": { class_type: "VAEDecode", inputs: { samples: ["12", 0], vae: ["8", 0] } },
		"14": { class_type: "SaveImage", inputs: { images: ["13", 0], filename_prefix: prefix } },
	};
}

/** The node classes the graph uses, with and without an end frame, for the checklist. */
export function wanBuiltinI2vNodes(): string[] {
	const sample = planWanI2v({ imageWidth: 832, imageHeight: 480, seed: 1 });
	const graphs = [wanBuiltinI2vGraph(sample, "x.png"), wanBuiltinI2vGraph(sample, "x.png", "x", "y.png")];
	return [...new Set(graphs.flatMap((graph) => Object.values(graph).map((n) => n.class_type)))].sort();
}

/** The saved frames in a finished prompt's history, in order. */
export function savedFrames(history: unknown, nodeId = "14"): { filename: string; subfolder: string; type: string }[] {
	const outputs = (history as { outputs?: Record<string, { images?: { filename: string; subfolder?: string; type?: string }[] }> })?.outputs;
	const images = outputs?.[nodeId]?.images ?? [];
	return images
		.map((i) => ({ filename: i.filename, subfolder: i.subfolder ?? "", type: i.type ?? "output" }))
		.sort((a, b) => a.filename.localeCompare(b.filename, "en", { numeric: true }));
}
