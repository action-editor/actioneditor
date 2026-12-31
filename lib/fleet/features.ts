/**
 * Tool → machine feature map.
 *
 * A picture is always a Comfy job (Qwen-Image); nothing draws one in Chrome
 * since SD-Turbo was removed (2026-11-21). A local tab keeps its model-free
 * animation (a camera move). On a worker whose Comfy I2V is pass, animation is
 * a Comfy job — the Chrome page must not claim it. editor_generate_mesh, editor_animate_scene, and
 * editor_upscale_video are worker-only; a local WebGPU session does not
 * satisfy them.
 *
 * Until a machine has comfy_txt2img=pass *and* comfy_install=pass, a picture
 * job waits for one.
 * Weight-only pass (Wan on disk, first-boot Comfy still failing) is not runnable.
 * editor_generate_product_mesh is TRELLIS packshot (comfy_trellis); clearGlass
 * also needs comfy_image_edit on the same box. editor_generate_mesh is the
 * same TRELLIS bake, then the worker's built-in biped rig + visemes.
 */

import { isOwnMachineStudioJob } from "./own-machine-studio";
import { namesExternalProvider } from "../generators/external-marker";
import { type ImageFamily, machineFamily } from "./image-family";
import { isMachineTranslateJob } from "./machine-translate";
import { PRESENCE_WINDOW_MS, type FeatureStatus, type JobClass, type MachineView } from "./types";

export const CHROME_FEATURES = [
	"webgpu_adapter",
	"webgpu_f16",
	"webcodecs_h264",
	"tts_kokoro",
	"stt_whisper",
	"llm_svg",
	"txt2img",
	"i2v",
	"talking_portrait",
	"voice_clone",
	"render_export",
	"hw_decode_safe",
] as const;

export const COMFY_FEATURES = [
	"comfy_txt2img",
	"comfy_image_edit",
	"comfy_image_edit_2511",
	"comfy_i2v",
	"comfy_t2v",
	"comfy_s2v",
	"comfy_i2v_draft",
	"comfy_ti2v_5b",
	"comfy_trellis",
	"comfy_upscale",
	"comfy_set_cuboid",
] as const;

export const LLM_FEATURES = [
	"llm_qwen38",
	"llm_qwen38_vision",
	"llm_qwen9b",
	"llm_qwen4b",
	"llm_gemma270m",
] as const;
/**
 * face_compare: AuraFace v1 on disk, the only face recognition model a box
 * uses, stamped from the heartbeat's `faceCompare`. The Salad vision image
 * bakes it; a Comfy box fetches it (workers/ai-image-video/src/face-models.mjs) and
 * fails this until the fetch is done. It is the one thing
 * editor_compare_media asks of a box (lib/mcp/tools/editor/generation.ts).
 */
/**
 * segments_clip: the CLIP ViT-B/32 files for sentence windows and their
 * search on a box (workers/ai-image-video/src/segment-embed.mjs), stamped from the
 * heartbeat's `segmentsClip`. A box on an image from before CLIP replaced
 * Cosmos-Embed1 does not report it and is never given a segment job.
 */
export const SIDECAR_FEATURES = [
	"nudenet",
	"vision_index",
	"segments_clip",
	"face_compare",
	"speakers",
] as const;

export type MachineFeature =
	| (typeof CHROME_FEATURES)[number]
	| (typeof COMFY_FEATURES)[number]
	| (typeof LLM_FEATURES)[number]
	| (typeof SIDECAR_FEATURES)[number];

const COMFY_TOOLS = new Set([
	"editor_generate_image",
	"editor_compose_image",
	"editor_animate_image",
	"editor_generate_mesh",
	"editor_generate_product_mesh",
	"editor_animate_scene",
	"editor_upscale_video",
	"editor_interview",
]);

export function isMeshGenerateTool(tool: string): boolean {
	return tool === "editor_generate_mesh" || tool === "editor_generate_product_mesh";
}

const LLM_TOOLS = new Set([
	"generate_social_meta",
	"clip_generate_ideas",
	"editor_add_svg",
	"queue_qc_render",
]);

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
	// Its own feature, not `nudenet`. The two CPU sidecar bundles carry
	// different weights and are pulled independently, so one flag for both is
	// wrong in whichever direction it resolves: it either withholds the nudity
	// gate from a box that has the nudity model, or advertises the gate on a box that has
	// only DINO/YOLOS — and that gate fails OPEN when its weights are missing.
	// Keeping this one-to-one is also what `FEATURE_TO_BUNDLE` relies on.
	"vision-index": "vision_index",
} as const;

export const FEATURE_LABELS: Record<string, string> = {
	comfy_trellis: "Photo → 3D (TRELLIS)",
	comfy_txt2img: "Qwen-Image text-to-image",
	comfy_image_edit: "FLUX.2 klein 4B (compose)",
	comfy_image_edit_2511: "Qwen Image Edit 2511 (edit, by choice)",
	comfy_ti2v_5b: "Wan 2.2 TI2V 5B (fast video, by choice)",
	comfy_i2v: "Wan 2.2 I2V 14B (walk a still)",
	comfy_t2v: "Wan 2.2 T2V 14B (prompt only)",
	comfy_s2v: "Wan 2.2 S2V 14B (talking: motion and lip-sync)",
	comfy_i2v_draft: "Wan 2.2 4-step draft LoRA (preview tier)",
	comfy_upscale: "Real-ESRGAN 2× / 4× (Video2X sidecar)",
	comfy_set_cuboid: "Photo room cuboid (Blender)",
	comfy_install: "Comfy/Torch/Blender first-boot install",
	livestream: "Livestream (mediaMTX)",
	llm_qwen38: "Qwen 3.8 27B (llama-server)",
	llm_qwen38_vision: "Qwen3-VL 8B (vision)",
	llm_qwen9b: "Qwen 3.5 9B (in-Chrome WebLLM)",
	llm_qwen4b: "Qwen 3.5 4B (in-Chrome WebLLM, 8 GB editor)",
	llm_gemma270m: "Qwen 3 0.6B (in-Chrome, light editor)",
	nudenet: "Marqo NSFW 384 (CPU nudity gate)",
	vision_index: "DINOv2 + YOLOS-tiny (CPU appearance / objects)",
	segments_clip: "CLIP ViT-B/32 (looks-like windows and search)",
	face_compare: "Face recognition model (face compare)",
	speakers: "Who is talking (pyannote + TitaNet)",
};

const TOOL_FEATURE: Record<string, MachineFeature> = {
	editor_generate_image: "comfy_txt2img",
	editor_compose_image: "comfy_image_edit",
	editor_animate_image: "comfy_i2v",
	editor_generate_mesh: "comfy_trellis",
	editor_generate_product_mesh: "comfy_trellis",
	editor_animate_scene: "comfy_i2v",
	editor_upscale_video: "comfy_upscale",
	set_generate_room: "comfy_set_cuboid",
	object_bake_blender: "comfy_set_cuboid",
	object_edit_mesh: "comfy_set_cuboid",
	editor_generate_portrait: "talking_portrait",
	ai_create_cloned_voice: "voice_clone",
	template_render_video: "render_export",
	generate_run: "render_export",
	generate_videos_from_clips: "render_export",
	generate_videos_from_csv: "render_export",
	queue_render_frames: "render_export",
	queue_qc_render: "llm_qwen38_vision",
	media_understand: "llm_qwen38_vision",
	// Scene captions for search: Qwen3-VL over each keyframe.
	source_index_moments: "llm_qwen38_vision",
	// A face recognition model on the box, which the box reports itself as
	// face_compare. It was keyed to the MuseTalk bundle while the model lived
	// inside it; a box can now hold the model without that bundle, and one
	// whose talking-scene check has not run can still compare. Without the
	// model the face embed is null and every candidate is discarded as
	// "no-face", so this is a real dependency rather than a degrade.
	editor_compare_media: "face_compare",
	// The weights this actually loads: DINOv2 + YOLOS from the vision-index
	// bundle. It ran under `nudenet` only because that was the nearest sidecar
	// flag, which meant routing tracked the nudity model it never opens.
	source_index_vision: "vision_index",
	// sherpa-onnx and the two voice models (workers/ai-image-video/src/speakers.mjs),
	// stamped from the heartbeat's `speakers`. Only the vision image bakes them.
	source_index_speakers: "speakers",
	source_transcribe: "stt_whisper",
	project_transcribe: "stt_whisper",
};

/** Chrome-path feature when Comfy is not yet commissioned for that tool. */
const CHROME_FALLBACK_FEATURE: Partial<Record<string, MachineFeature>> = {
	editor_animate_image: "i2v",
};

export function isComfyTool(tool: string): boolean {
	return COMFY_TOOLS.has(tool);
}

/** One director question. Runs where clip ideas and social copy run. */
export const DIRECTOR_ASK_TOOL = "director_ask";

/**
 * Language prompts: the user's tab, or Qwen 3.5 9B in
 * the editor page. The name is historical; no box runs Qwen 3.8 27B any more.
 */
export const QWEN38_TEXT_TOOLS = [
	"clip_generate_ideas",
	"generate_social_meta",
	DIRECTOR_ASK_TOOL,
] as const;

export function isQwen38TextTool(tool: string): boolean {
	return (QWEN38_TEXT_TOOLS as readonly string[]).includes(tool);
}

/**
 * Language jobs a browser page runs whole, on a box too: clip ideas and social
 * copy. The box's
 * controller still claims one and opens the person's page, then hands it the
 * job (`pageRun` on the pending reply's entry); the page asks its own model and
 * reads and saves through the job's routes. Director questions stay stepped.
 */
export const PAGE_LANGUAGE_TOOLS = ["clip_generate_ideas", "generate_social_meta"] as const;

export function isPageLanguageTool(tool: string | null | undefined): boolean {
	return typeof tool === "string" && (PAGE_LANGUAGE_TOOLS as readonly string[]).includes(tool);
}

/**
 * Runs in the Qwen 3.5 9B editor page.
 * The pending route must mint an editor login for these.
 */
export function textJobUsesEditorPage(tool: string): boolean {
	return (
		tool === "generate_social_meta" ||
		tool === DIRECTOR_ASK_TOOL ||
		tool === "clip_generate_ideas"
	);
}

/**
 * Every Clore box on the ComfyUI image takes ComfyUI jobs, including a street
 * interview. Whichever box polls first and
 * still sees the row pending wins it (workerJobWriteGate); a box without the
 * weights holds the job and leaves it for the others. worker_cordon takes one
 * out of the pool.
 */
export function cloreRunsComfy(machine: {
	provider: string;
	imageFamily?: ImageFamily | null;
	imageTag?: string | null;
}): boolean {
	return machine.provider === "clore" && machineFamily(machine) === "ai-image-video";
}

export function cloreRunsStreetInterview(
	machine: Parameters<typeof cloreRunsComfy>[0],
): boolean {
	return cloreRunsComfy(machine);
}

/**
 * The box to pin a street interview to. A pinned job waits for that box alone,
 * so only a live box that has finished its install counts, and one that is not
 * already in ComfyUI goes first.
 */
export function liveInterviewComfyBox<
	T extends Parameters<typeof cloreRunsComfy>[0] & {
		enabled: boolean;
		status: string;
		lastSeenAt: number;
		instanceId: string;
		gpuMode?: string | null;
		features?: Record<string, FeatureStatus>;
	},
>(machines: T[], now = Date.now()): T | null {
	const ready = liveInterviewComfyBoxes(machines, now);
	return ready.find((machine) => machine.gpuMode !== "comfy") ?? ready[0] ?? null;
}

/**
 * Every box a street interview could run on right now. The count is
 * stamped on the job (`__parallelBoxes`): with more than one, the worker
 * offers each line to the fleet once the plate exists.
 */
export function liveInterviewComfyBoxes<
	T extends Parameters<typeof cloreRunsComfy>[0] & {
		enabled: boolean;
		status: string;
		lastSeenAt: number;
		instanceId: string;
		gpuMode?: string | null;
		features?: Record<string, FeatureStatus>;
	},
>(machines: T[], now = Date.now()): T[] {
	return machines.filter(
		(machine) =>
			cloreRunsStreetInterview(machine) &&
			machine.enabled &&
			(machine.status === "ready" || machine.status === "degraded") &&
			now - machine.lastSeenAt <= PRESENCE_WINDOW_MS &&
			machine.features?.comfy_install === "pass",
	);
}

/** Stamp `__comfyJob` so leftover Chrome cannot claim this row. */
export function shouldStampComfyJob(
	tool: string,
	args: Record<string, unknown> = {},
): boolean {
	if (!isComfyTool(tool)) return false;
	// Handed to the person's own machine's page, which sends it to their Hugging Face studio.
	if (isOwnMachineStudioJob(tool, args)) return false;
	// A person's own AI account (HeyGen, Higgsfield) makes it: no box of ours, so no Comfy stamp.
	if (namesExternalProvider(args)) return false;
	const provider = String(args.provider ?? "").trim().toLowerCase();
	// The relay never leaves a picture as `provider: "chrome"` (it resolves to Comfy
	// or refuses, lib/mcp/image-provider-rule.ts), so these chrome branches are not
	// reached by a new job. They stay because the database restates them (the lane,
	// runner-kind and light-editor functions in supabase/migrations); a tab that
	// does claim one answers with IMAGE_GENERATION_NOT_IN_TAB.
	if (tool === "editor_generate_image") return provider === "comfy";
	// The relay resolves `provider` (lib/mcp/image-provider-rule.ts): a chrome
	// animation runs the tab's I2V, so it is not a Comfy job.
	if (tool === "editor_animate_image") return provider !== "chrome";
	return true;
}

export function isBlenderObjectTool(tool: string): boolean {
	return tool === "object_bake_blender" || tool === "object_edit_mesh";
}

export function isSidecarTool(
	tool: string,
	args: Record<string, unknown> = {},
): boolean {
	return (
		tool === "queue_qc_render" ||
		tool === "editor_compare_media" ||
		tool === "media_understand" ||
		tool === "source_index_vision" ||
		tool === "source_index_moments" ||
		tool === "source_index_segments" ||
		tool === "source_search_vision" ||
		tool === "source_index_speakers" ||
		// Listed with its lane (vision_index, and the soft-pin list in the lanes
		// SQL). No box takes one: a card job is a tab's alone (lib/mcp/relay.ts).
		tool === "source_embed_cards" ||
		tool === "set_generate_room" ||
		isBlenderObjectTool(tool) ||
		// A HighLevel workflow's: the loop of its machine makes it, and no page (machine-translate.ts).
		isMachineTranslateJob(tool, args)
	);
}

export function fleetHasComfyFeature(
	machines: Pick<MachineView, "features" | "status" | "enabled">[],
	feature: MachineFeature,
): boolean {
	return machines.some(
		(m) =>
			m.status === "ready" &&
			m.enabled &&
			featurePasses(m, feature),
	);
}

const LLM_GPU_EXCLUDE = new Set([
	"editor_generate_mesh",
	"editor_generate_product_mesh",
	"editor_animate_scene",
	"editor_animate_image",
	"editor_generate_image",
	"editor_compose_image",
	"editor_generate_portrait",
	"editor_upscale_video",
	"editor_compare_media",
]);

/**
 * GPU-less Chrome may keep running after llama owns the card: editor session
 * tools are a JS/MCP relay, not a second GPU client. Comfy/WebGPU generators
 * are excluded — those need the card or a mode switch.
 */
export function isLlmChromeRelayTool(tool: string): boolean {
	if (LLM_TOOLS.has(tool)) return true;
	if (tool === "editor_begin") return true;
	if (!tool.startsWith("editor_")) return false;
	return !LLM_GPU_EXCLUDE.has(tool);
}

/**
 * Feature this job needs on a cloud machine. Animate stays on Chrome until
 * any ready machine has the Comfy equivalent; a picture always needs Comfy.
 */
/** `editModel` on editor_compose_image: "klein" (default) or "qwen-edit-2511". */
export function wantsQwenEdit2511(args: Record<string, unknown> = {}): boolean {
	return /2511/.test(String(args.editModel ?? ""));
}

/** `videoModel` on a silent Animate image / scene: "wan-14b" (default) or "wan-5b". */
export function wantsWan5b(args: Record<string, unknown> = {}): boolean {
	return String(args.videoModel ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "") === "wan5b";
}

function sceneBackend(args: Record<string, unknown> = {}): string {
	return String(args.backend ?? "").trim().toLowerCase();
}

function sceneSkipsWan(args: Record<string, unknown> = {}): boolean {
	const videoUrl = typeof args.videoUrl === "string" ? args.videoUrl.trim() : "";
	if (videoUrl && /^https?:\/\//i.test(videoUrl)) return true;
	const prompt = String(args.motionPrompt ?? args.prompt ?? "").trim();
	const closeUp = args.closeUp === true;
	if (closeUp && !prompt) return true;
	if (closeUp && /^(still|hold|no motion)$/i.test(prompt)) return true;
	return false;
}

function sceneHasSpeech(args: Record<string, unknown> = {}): boolean {
	if (typeof args.script === "string" && args.script.trim()) return true;
	if (!Array.isArray(args.cast)) return false;
	return args.cast.some((c) => {
		if (!c || typeof c !== "object") return false;
		const lines = (c as { lines?: unknown }).lines;
		return Array.isArray(lines) && lines.some((l) => String(l ?? "").trim());
	});
}

/**
 * The backend a scene runs on. Every speaking scene is Wan 2.2 S2V, motion and
 * lip-sync in one audio-conditioned pass, whatever backend was asked: MuseTalk,
 * the only other lip-sync, was removed on 2026-12-03 (its training data, HDTF,
 * is not cleared for commercial use). A silent scene keeps the caller's backend.
 */
export function defaultSceneBackend(args: Record<string, unknown> = {}): string {
	if (sceneHasSpeech(args)) return "s2v";
	return sceneBackend(args);
}

export function requiredMachineFeature(
	tool: string,
	machines: Pick<MachineView, "features" | "status" | "enabled">[],
	args: Record<string, unknown> = {},
): MachineFeature | null {
	if (LLM_TOOLS.has(tool)) return null;
	const mapped = TOOL_FEATURE[tool];
	if (!mapped) return null;
	if (mapped.startsWith("comfy_")) {
		if (tool === "editor_generate_mesh") return "comfy_trellis";
		if (tool === "editor_generate_product_mesh") return "comfy_trellis";
		if (tool === "editor_upscale_video") return "comfy_upscale";
		if (tool === "editor_compose_image" && wantsQwenEdit2511(args)) return "comfy_image_edit_2511";
		if (tool === "editor_animate_scene") {
			// Every speaking scene is S2V (defaultSceneBackend); a scene
			// without speech has no business routing to an S2V box.
			if (sceneHasSpeech(args)) return "comfy_s2v";
			if (wantsWan5b(args) && !sceneSkipsWan(args)) return "comfy_ti2v_5b";
			if (sceneBackend(args) === "t2v") return "comfy_t2v";
			if (sceneSkipsWan(args)) return null;
			return "comfy_i2v";
		}
		if (tool === "editor_animate_image" && wantsWan5b(args)) return "comfy_ti2v_5b";
		if (fleetHasComfyFeature(machines, mapped)) return mapped;
		return CHROME_FALLBACK_FEATURE[tool] ?? mapped;
	}
	return mapped;
}

/** Extra features the same machine must already pass. clearGlass needs
 * the compose model. */
export function extraRequiredMachineFeatures(
	tool: string,
	args: Record<string, unknown> = {},
): MachineFeature[] {
	if (tool === "editor_generate_product_mesh" && args.clearGlass === true) {
		return ["comfy_image_edit"];
	}
	// A narrated render speaks every slide through Kokoro before it encodes.
	// A box that never proved the voice stalls at "Narrating slide 1" until
	// the watchdog kills it, so the job stays with a surface that has.
	if (isNarratedRender(tool, args)) return ["tts_kokoro"];
	return [];
}

const NARRATED_RENDER_TOOLS = new Set([
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	"template_render_video",
]);

/** A render that narrates its slides in the browser (Kokoro) before encoding. */
export function isNarratedRender(
	tool: string,
	args: Record<string, unknown> = {},
): boolean {
	return NARRATED_RENDER_TOOLS.has(tool) && args.narrateSlides === true;
}

export function machineSatisfiesTool(
	machine: Pick<MachineView, "features">,
	tool: string,
	machines: Pick<MachineView, "features" | "status" | "enabled">[],
	args: Record<string, unknown> = {},
): boolean {
	const feature = requiredMachineFeature(tool, machines, args);
	if (!featurePasses(machine, feature)) return false;
	return extraRequiredMachineFeatures(tool, args).every((f) =>
		featurePasses(machine, f),
	);
}

/**
 * A vision job stamped for the browser-editor box's Chrome
 * (lib/fleet/editor-vision-fallback.ts) needs a seat there. The two older
 * stamp names stay readable for one release.
 */
const EDITOR_VISION_SEAT_TOOLS = new Set([
	"media_understand",
	"queue_qc_render",
	"editor_compare_media",
	"source_index_moments",
	"source_index_vision",
	"source_index_segments",
	"source_search_vision",
	"source_index_speakers",
]);
function isChromeIndexJob(tool: string, args: Record<string, unknown>): boolean {
	if (!EDITOR_VISION_SEAT_TOOLS.has(tool)) return false;
	return (
		typeof args.__editorVision === "string" ||
		typeof args.__chromeIndex === "string" ||
		typeof args.__chromeUnderstand === "string"
	);
}

/** Occupancy / pin class from the tool alone — no fleet scan. LLM tools
 * pin to an llm lease when one exists and otherwise stay unpinned so a
 * leftover Chrome export cannot send Wan to the wrong box. */
export function occupancyClassForTool(
	tool: string,
	args: Record<string, unknown> = {},
): JobClass {
	// A job on a person's own AI account occupies no box. It is never queued for one, so the
	// class is only ever asked by mistake; the answer is the one that reserves no GPU.
	if (namesExternalProvider(args)) return chromeClass(args);
	// The person's own machine's page sends it to their Hugging Face studio: a page seat, no GPU of ours.
	if (isOwnMachineStudioJob(tool, args)) return chromeClass(args);
	if (isQwen38TextTool(tool)) return "llm_interactive";
	if (isChromeIndexJob(tool, args)) return "chrome_interactive";
	if (isSidecarTool(tool, args)) return "chrome_background";
	// A background Comfy job still needs a GPU box; Chrome cannot run it.
	if (isComfyTool(tool)) {
		if (tool === "editor_generate_image") {
			const provider = String(args.provider ?? "").trim().toLowerCase();
			if (provider === "chrome") return chromeClass(args);
		}
		return "comfy_interactive";
	}
	return chromeClass(args);
}

function chromeClass(args: Record<string, unknown>): JobClass {
	return args.__background === true ? "chrome_background" : "chrome_interactive";
}

export function jobClassForFeature(feature: string | null): JobClass {
	if (!feature) return "chrome_interactive";
	if (feature.startsWith("comfy_")) return "comfy_interactive";
	if (feature === "llm_qwen38" || feature === "llm_qwen38_vision") {
		return "llm_interactive";
	}
	return "chrome_interactive";
}

export function jobClassFor(
	tool: string,
	args: Record<string, unknown>,
	machines: Pick<MachineView, "features" | "status" | "enabled">[],
): JobClass {
	// As in occupancyClassForTool: a person's own AI account makes it, no box does.
	if (namesExternalProvider(args)) return chromeClass(args);
	if (isOwnMachineStudioJob(tool, args)) return chromeClass(args);
	if (isQwen38TextTool(tool)) return "llm_interactive";
	if (isChromeIndexJob(tool, args)) return "chrome_interactive";
	if (isSidecarTool(tool, args)) return "chrome_background";
	// A background Comfy job still needs a GPU box; Chrome cannot run it.
	if (isComfyTool(tool)) {
		if (tool === "editor_generate_image") {
			// See shouldStampComfyJob: only a row written before SD-Turbo's removal says chrome.
			const provider = String(args.provider ?? "").trim().toLowerCase();
			if (provider === "chrome") return chromeClass(args);
			return "comfy_interactive";
		}
		return "comfy_interactive";
	}
	const feature = requiredMachineFeature(tool, machines, args);
	if (feature?.startsWith("comfy_")) return "comfy_interactive";
	return chromeClass(args);
}

export function featurePasses(
	machine: Pick<MachineView, "features">,
	feature: MachineFeature | null,
): boolean {
	if (!feature) return true;
	if (machine.features[feature] !== "pass") return false;
	// Drain holds Comfy jobs until first-boot install writes the stamp.
	// Treating weight-only pass as ready assigns walks to a box that then
	// yields a 10-minute release hold while idle GPUs sit unused.
	if (isComfyFeature(feature)) {
		// Blender alone on a box with no Comfy at all (a person's own Docker Space, studio-space-blender.md
		// stage 4): the probe passes only once /opt/blender/blender is there, so nothing more to wait for.
		if (feature === "comfy_set_cuboid" && machine.features.comfy_install === undefined) return true;
		return machine.features.comfy_install === "pass";
	}
	return true;
}

export function isComfyFeature(feature: string): boolean {
	return feature.startsWith("comfy_");
}

/** Chrome set that must pass for a machine to leave warming. Comfy-only boxes skip it. */
export const COMMISSION_REQUIRED: MachineFeature[] = [
	"webgpu_adapter",
	"webgpu_f16",
];

export function commissionOutcome(
	results: Record<string, FeatureStatus>,
): "ready" | "unhealthy" {
	const chromeOk = COMMISSION_REQUIRED.every((f) => results[f] === "pass");
	if (chromeOk) return "ready";
	// Clore Comfy boxes often have no WebGPU adapter. A passing Comfy feature
	// is enough to take comfy_interactive work (walk/mesh/txt2img).
	const comfyOk = COMFY_FEATURES.some((f) => results[f] === "pass");
	return comfyOk ? "ready" : "unhealthy";
}
