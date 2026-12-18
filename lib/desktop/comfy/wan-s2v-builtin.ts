/**
 * Talking video and Talking scene (Wan 2.2 S2V 14B) on ComfyUI's own nodes,
 * no custom pack (the desktop ComfyUI plan, D14). The boxes run the same
 * native nodes through our pack's SpeechToVideo
 * (workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py
 * `_run_wan_s2v`); this is a port of that code, and
 * test/desktop-comfy-wan-s2v.test.ts runs the Python originals against it:
 *
 * - one chunk: `_s2v_num_frames` (at most 77 frames, 4n+1); the chunks of
 *   a longer line: `_s2v_chunks` at 16 fps;
 * - steps by quality: `_wan_quality_steps`; guidance S2V_CFG 6.0; uni_pc,
 *   simple schedule, no shift node (the box applies none);
 * - size: `_wan_size` (long side 832, never enlarged, 16s);
 * - the prompt: `_with_body_lock`, DEFAULT_WALK_PROMPT, WAN_NEG.
 *
 * A line longer than one chunk goes on in more chunks with
 * WanSoundImageToVideoExtend, each carrying on from the motion so far and the
 * next stretch of the audio, joined on the time axis (LatentConcat) and
 * decoded once, as ComfyUI's own S2V template does (the box the same since
 * 2026-12-03).
 *
 * The graph ends in SaveImage, one PNG per frame; the app joins them with the
 * speech using its own FFmpeg (desktop/src/native/frames-video.ts).
 *
 * Pure: no Node, no Electron.
 */
import type { ModelFile } from "./features";
import { BODY_LOCK_SUFFIX, DEFAULT_WALK_PROMPT, WAN_MAX_SIDE, WAN_NEG, wanQualitySteps, wanSize } from "./wan-builtin";

export const WAN_S2V_WORKFLOW = "wan22_s2v_builtin";

/** S2V's audio buckets are cut for 16 frames a second (ComfyUI nodes_wan.py wan_sound_to_video). */
export const S2V_FPS = 16;
/** One chunk, as the box samples it: `S2V_CHUNK_FRAMES`. */
export const S2V_CHUNK_FRAMES = 77;
/** Audio frames one chunk of 77 consumes: its 20 latents × 4. */
export const S2V_CHUNK_AUDIO_FRAMES = 80;
export const S2V_CFG = 6.0;
/** Four chunks, 20 s: a longer line is a second scene. */
export const S2V_MAX_CHUNKS = 4;
export const S2V_MAX_SEC = (S2V_MAX_CHUNKS * S2V_CHUNK_AUDIO_FRAMES) / S2V_FPS;
/** After the last word, so the mouth closes on screen. */
export const S2V_TAIL_SEC = 0.3;

/**
 * The files, pinned to Comfy-Org/Wan-2.2 at this commit (Apache-2.0; the
 * repo was Comfy-Org/Wan_2.2_ComfyUI_Repackaged, which redirects there). The
 * box's stack plan names the same files at `main`; the desktop pins them.
 */
export const WAN_S2V_REVISION = "5df3a4a3ed0628002308022198249dbbbd045d09";
const hf = (p: string) => `https://huggingface.co/Comfy-Org/Wan-2.2/resolve/${WAN_S2V_REVISION}/split_files/${p}`;

export const WAN_S2V_MODELS = {
	unet: "wan2.2_s2v_14B_fp8_scaled.safetensors",
	audioEncoder: "wav2vec2_large_english_fp16.safetensors",
	textEncoder: "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
	vae: "wan_2.1_vae.safetensors",
} as const;

export const WAN_S2V_FILES: readonly ModelFile[] = [
	{
		folder: "diffusion_models",
		name: WAN_S2V_MODELS.unet,
		minBytes: 16_394_832_474,
		sha256: "140e75af5534ac3d91e710d9df756f7032addd64b341ba2c1c70e3e6da9aa216",
		url: hf(`diffusion_models/${WAN_S2V_MODELS.unet}`),
	},
	{
		folder: "audio_encoders",
		name: WAN_S2V_MODELS.audioEncoder,
		minBytes: 630_997_322,
		sha256: "f0017a43ea57ef6b3d4866be607844bbd8cada6d30966f7d70044ed0d63d3f9e",
		url: hf(`audio_encoders/${WAN_S2V_MODELS.audioEncoder}`),
	},
	{
		folder: "text_encoders",
		name: WAN_S2V_MODELS.textEncoder,
		minBytes: 6_735_906_897,
		sha256: "c3355d30191f1f066b26d93fba017ae9809dce6c627dda5f6a66eaa651204f68",
		url: hf(`text_encoders/${WAN_S2V_MODELS.textEncoder}`),
	},
	{
		folder: "vae",
		name: WAN_S2V_MODELS.vae,
		minBytes: 253_815_318,
		sha256: "2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b",
		url: hf(`vae/${WAN_S2V_MODELS.vae}`),
	},
];

/** `_s2v_num_frames`: one chunk's 4n+1 frames, at most 77. */
export function s2vNumFrames(durationSec: number, fps: number): number {
	const raw = Math.min(Math.max(1, pyRound(Number(durationSec) * Math.trunc(fps))), S2V_CHUNK_FRAMES);
	return Math.floor((raw - 1) / 4) * 4 + 1;
}

/**
 * Each chunk's frame count for a clip this long. Every chunk but the last is
 * a full 77 and moves the audio on by 80 frames; the last is cut to what is
 * left of the line, so no seconds are sampled past it.
 */
export function s2vChunks(durationSec: number): number[] {
	const seconds = Math.min(S2V_MAX_SEC, Math.max(1 / S2V_FPS, Number(durationSec) || 0));
	const needed = Math.max(1, pyRound(seconds * S2V_FPS));
	const count = Math.min(S2V_MAX_CHUNKS, Math.max(1, Math.ceil(needed / S2V_CHUNK_AUDIO_FRAMES)));
	const chunks: number[] = [];
	for (let i = 0; i < count; i++) {
		const left = needed - i * S2V_CHUNK_AUDIO_FRAMES;
		chunks.push(i < count - 1 ? S2V_CHUNK_FRAMES : s2vNumFrames(left / S2V_FPS, S2V_FPS));
	}
	return chunks;
}

/** Frames VAEDecode gives for the joined latents: 1 + 4 per latent after the first. */
export function s2vDecodedFrames(chunks: readonly number[]): number {
	const latents = chunks.reduce((sum, frames) => sum + Math.floor((frames - 1) / 4) + 1, 0);
	return 1 + (latents - 1) * 4;
}

/** `_with_body_lock` on the motion prompt, DEFAULT_WALK_PROMPT when empty (the box's S2V does not swap "still"). */
export function s2vPrompt(prompt?: string | null): string {
	const text = String(prompt ?? "").trim() || DEFAULT_WALK_PROMPT;
	const lower = text.toLowerCase();
	if (lower.includes("body proportions") || lower.includes("same body size")) return text;
	return `${text.replace(/[ ,.]+$/, "")}, ${BODY_LOCK_SUFFIX}`;
}

/** Python's round(): halves to even. */
function pyRound(x: number): number {
	const floor = Math.floor(x);
	if (Math.abs(x - floor - 0.5) < 1e-9) return floor % 2 === 0 ? floor : floor + 1;
	return Math.round(x);
}

export interface WanS2vPlan {
	prompt: string;
	negative: string;
	width: number;
	height: number;
	chunks: number[];
	/** Frames in the finished clip, and its length at S2V_FPS. */
	frames: number;
	fps: number;
	steps: number;
	cfg: number;
	seed: number;
}

export interface WanS2vRequest {
	prompt?: string | null;
	/** The speech's length; the clip runs S2V_TAIL_SEC past it. */
	audioSec: number;
	/** A longer clip than the speech, when asked (silence after the line). */
	durationSec?: number | null;
	quality?: string | null;
	seed?: number | null;
	width?: number | null;
	height?: number | null;
	imageWidth: number;
	imageHeight: number;
}

export function planWanS2v(req: WanS2vRequest, random: () => number = Math.random): WanS2vPlan {
	const spoken = Math.max(0, Number(req.audioSec) || 0) + S2V_TAIL_SEC;
	const chunks = s2vChunks(Math.max(spoken, Number(req.durationSec) || 0));
	const size =
		Number(req.width) > 0 && Number(req.height) > 0
			? wanSize(Number(req.width), Number(req.height), 16, WAN_MAX_SIDE)
			: wanSize(req.imageWidth, req.imageHeight, 16, WAN_MAX_SIDE);
	const seed = Number(req.seed) > 0 ? Math.floor(Number(req.seed)) : 1 + Math.floor(random() * 0xfffffffe);
	return {
		prompt: s2vPrompt(req.prompt),
		negative: WAN_NEG,
		...size,
		chunks,
		frames: s2vDecodedFrames(chunks),
		fps: S2V_FPS,
		steps: wanQualitySteps(req.quality),
		cfg: S2V_CFG,
		seed,
	};
}

type GraphNode = { class_type: string; inputs: Record<string, unknown> };

/**
 * The API-format graph. `image` and `audio` are the names ComfyUI gave the
 * uploads (LoadAudio lists the input folder's audio files, so the speech is
 * a .wav there). The frames are saved under node "90".
 */
export function wanS2vGraph(plan: WanS2vPlan, image: string, audio: string, prefix = "action_editor_s2v"): Record<string, GraphNode> {
	const m = WAN_S2V_MODELS;
	const graph: Record<string, GraphNode> = {
		"1": { class_type: "UNETLoader", inputs: { unet_name: m.unet, weight_dtype: "default" } },
		"2": { class_type: "CLIPLoader", inputs: { clip_name: m.textEncoder, type: "wan", device: "default" } },
		"3": { class_type: "VAELoader", inputs: { vae_name: m.vae } },
		"4": { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0], text: plan.prompt } },
		"5": { class_type: "CLIPTextEncode", inputs: { clip: ["2", 0], text: plan.negative } },
		"6": { class_type: "AudioEncoderLoader", inputs: { audio_encoder_name: m.audioEncoder } },
		"7": { class_type: "LoadAudio", inputs: { audio } },
		"8": { class_type: "AudioEncoderEncode", inputs: { audio_encoder: ["6", 0], audio: ["7", 0] } },
		"9": { class_type: "LoadImage", inputs: { image } },
		"10": {
			class_type: "WanSoundImageToVideo",
			inputs: {
				positive: ["4", 0],
				negative: ["5", 0],
				vae: ["3", 0],
				width: plan.width,
				height: plan.height,
				length: plan.chunks[0],
				batch_size: 1,
				audio_encoder_output: ["8", 0],
				ref_image: ["9", 0],
			},
		},
		"11": sampler(plan, "10"),
	};
	let joined: [string, number] = ["11", 0];
	plan.chunks.slice(1).forEach((length, index) => {
		const base = 20 + index * 3;
		const [extend, sample, concat] = [String(base), String(base + 1), String(base + 2)];
		graph[extend] = {
			class_type: "WanSoundImageToVideoExtend",
			inputs: {
				positive: ["4", 0],
				negative: ["5", 0],
				vae: ["3", 0],
				length,
				video_latent: joined,
				audio_encoder_output: ["8", 0],
				ref_image: ["9", 0],
			},
		};
		graph[sample] = sampler(plan, extend);
		graph[concat] = { class_type: "LatentConcat", inputs: { samples1: joined, samples2: [sample, 0], dim: "t" } };
		joined = [concat, 0];
	});
	graph["89"] = { class_type: "VAEDecode", inputs: { samples: joined, vae: ["3", 0] } };
	graph["90"] = { class_type: "SaveImage", inputs: { images: ["89", 0], filename_prefix: prefix } };
	return graph;
}

function sampler(plan: WanS2vPlan, cond: string): GraphNode {
	return {
		class_type: "KSampler",
		inputs: {
			model: ["1", 0],
			seed: plan.seed,
			steps: plan.steps,
			cfg: plan.cfg,
			sampler_name: "uni_pc",
			scheduler: "simple",
			positive: [cond, 0],
			negative: [cond, 1],
			latent_image: [cond, 2],
			denoise: 1.0,
		},
	};
}

/** The node classes a long clip uses, for the checklist. */
export function wanS2vNodes(): string[] {
	const sample = planWanS2v({ audioSec: 9, imageWidth: 832, imageHeight: 480, seed: 1 });
	return [...new Set(Object.values(wanS2vGraph(sample, "x.png", "x.wav")).map((n) => n.class_type))].sort();
}

/** Seconds of a 16-bit PCM WAV, from its header (the app writes the speech as one), or null. */
export function wavSeconds(bytes: Uint8Array): number | null {
	if (bytes.length < 44) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const tag = (at: number) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
	if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
	let byteRate = 0;
	for (let at = 12; at + 8 <= bytes.length; ) {
		const id = tag(at);
		const size = view.getUint32(at + 4, true);
		if (id === "fmt ") byteRate = view.getUint32(at + 16, true);
		if (id === "data") {
			if (!byteRate) return null;
			return Math.min(size, bytes.length - at - 8) / byteRate;
		}
		at += 8 + size + (size % 2);
	}
	return null;
}
