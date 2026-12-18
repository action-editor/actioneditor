/**
 * What each Local AI feature needs from a person's own ComfyUI
 * (the desktop ComfyUI plan, "What is installed: the checklist").
 *
 * Built from the same files the GPU boxes use, so the two cannot drift: the
 * model files (source, revision, folder, name, size, checksum) come from
 * workers/ai-image-video/src/stack-plan.mjs by bundle, and the nodes are the
 * class names in the locked workflow the job sends.
 *
 * Pure: no Node, no Electron.
 */
import { INTERVIEW_ON_DESKTOP } from "./fleet-job";
import { bundleEntries } from "../../../workers/ai-image-video/src/stack-plan.mjs";
import kleinWorkflow from "../../../workers/ai-image-video/comfy/workflows/flux2_klein_edit.json";
import qwenEdit2511Workflow from "../../../workers/ai-image-video/comfy/workflows/qwen_image_edit_2511.json";
import txt2imgWorkflow from "../../../workers/ai-image-video/comfy/workflows/txt2img.json";
import { GGUF_UNET_NODE } from "./variants";
import { TRIPOSR_MODEL, TRIPOSR_NODES, TRIPOSR_WORKFLOW } from "./triposr";
import {
	WAN_BUILTIN_I2V_MODELS,
	WAN_DRAFT_KIND,
	WAN_DRAFT_LORAS,
	WAN_DRAFT_LORAS_T2V,
	WAN_BUILTIN_I2V_WORKFLOW,
	WAN_BUILTIN_T2V_MODELS,
	WAN_BUILTIN_T2V_WORKFLOW,
	wanBuiltinI2vNodes,
	wanBuiltinT2vNodes,
} from "./wan-builtin";
import { WAN_S2V_FILES, WAN_S2V_WORKFLOW, wanS2vNodes } from "./wan-s2v-builtin";
import { VIDEO_5B_KIND, WAN_5B_FILES, WAN_5B_WORKFLOW, wan5bNodes } from "./wan-5b";
import { EDIT_2511_KIND } from "./kinds";

/** The ready kind for Qwen Image Edit 2511 (an `image_edit` job with model qwen-edit-2511). */
export { EDIT_2511_KIND };

export type LocalAiFeatureId =
	| "generate-image"
	| "edit-image"
	| "edit-image-2511"
	| "animate-image"
	| "fast-video"
	| "text-to-video"
	| "talking-video"
	| "talking-scene"
	| "product-3d"
	| "upscale"
	| "picture-checks"
	| "interview"
	| "fast-previews";

/** One model file a feature needs, where ComfyUI looks for it and where we fetch it from. */
export interface ModelFile {
	/** ComfyUI's model folder: diffusion_models, text_encoders, vae, … */
	folder: string;
	/** The file name ComfyUI lists and the workflow names. */
	name: string;
	/** The size the file is at least (the boxes' own check). */
	minBytes: number;
	/** Checked after a download when the table has it. */
	sha256?: string;
	url: string;
}

export interface LocalAiFeature {
	id: LocalAiFeatureId;
	/** The machine job kinds it serves (`/api/v1/jobs` kind, MACHINE_TOOL_KINDS in the editor). */
	jobKinds: string[];
	/** False until a later stage builds it: the checklist shows it and the cloud runs it. */
	built: boolean;
	/**
	 * "helper": a program the app downloads and runs itself, not ComfyUI
	 * (Upscale: Real-ESRGAN ncnn, lib/desktop/comfy/upscale.ts). Its row reads
	 * the helper's state, not ComfyUI's nodes and models.
	 */
	engine?: "comfy" | "helper";
	/** The locked workflow its jobs send. */
	workflow?: string;
	/** Every node class the workflow needs; ours (OUR_PACK_NODES) come from "Install Action Editor nodes". */
	nodes: string[];
	files: ModelFile[];
	/**
	 * Graphics memory below which it still runs but slowly (ComfyUI moves weights
	 * between the card and system memory). An estimate from the model sizes until
	 * a real card at that size has run it.
	 */
	comfortableVramGb?: number;
	/** System memory it needs to load at all; same caveat. */
	minRamGb?: number;
}

interface StackRow {
	destFolder?: string;
	destName?: string;
	minBytes?: number;
	sha256?: string;
	repo?: string;
	revision?: string;
	hfPath?: string;
	url?: string;
	optional?: boolean;
	absPath?: string;
}

function filesOf(bundle: string): ModelFile[] {
	return (bundleEntries(bundle) as StackRow[]).filter((row) => row.destFolder && row.destName && !row.optional).map(toFile);
}

/** Rows by file name from any of these bundles, optional or not (a built-in graph names its own files). */
function filesNamed(bundles: string[], names: readonly string[]): ModelFile[] {
	const rows = bundles.flatMap((bundle) => bundleEntries(bundle) as StackRow[]);
	return names.map((name) => {
		const row = rows.find((r) => r.destName === name);
		if (!row?.destFolder) throw new Error(`stack-plan has no row for ${name}`);
		return toFile(row);
	});
}

function toFile(row: StackRow): ModelFile {
	return {
		folder: String(row.destFolder),
		name: String(row.destName),
		minBytes: Number(row.minBytes) || 0,
		...(row.sha256 ? { sha256: row.sha256 } : {}),
		url: row.url || `https://huggingface.co/${row.repo}/resolve/${row.revision || "main"}/${row.hfPath}`,
	};
}

function nodesOf(workflow: Record<string, { class_type?: string }>): string[] {
	return [...new Set(Object.values(workflow).map((node) => String(node.class_type || "")).filter(Boolean))].sort();
}

/**
 * Edit image adds up to two more pictures by wiring more of the same nodes
 * (comfy-runtime.mjs wireKleinRef); they are already in the graph's list.
 */
export const LOCAL_AI_FEATURES: readonly LocalAiFeature[] = [
	{
		id: "generate-image",
		jobKinds: ["txt2img"],
		built: true,
		workflow: "txt2img",
		nodes: nodesOf(txt2imgWorkflow),
		files: filesOf("qwen-image"),
		comfortableVramGb: 24,
		minRamGb: 32,
	},
	{
		id: "edit-image",
		jobKinds: ["image_edit"],
		built: true,
		workflow: "flux2_klein_edit",
		nodes: nodesOf(kleinWorkflow),
		files: filesOf("flux2-klein"),
		comfortableVramGb: 12,
		minRamGb: 16,
	},
	// Qwen Image Edit 2511 + Lightning, the caller's choice beside klein (2026-12-07):
	// the box's locked graph and files (stack-plan
	// bundle qwen-image-edit, which shares Generate image's VL encoder and VAE).
	{
		id: "edit-image-2511",
		jobKinds: [EDIT_2511_KIND],
		built: true,
		workflow: "qwen_image_edit_2511",
		nodes: nodesOf(qwenEdit2511Workflow),
		files: filesOf("qwen-image-edit"),
		comfortableVramGb: 24,
		minRamGb: 32,
	},
	// Wan 2.2 TI2V 5B as a choice on any computer (2026-12-07): the small-Mac stand-in's
	// graph and GGUF files (wan-5b.ts), asked for with `model: "wan-5b"`.
	{
		id: "fast-video",
		jobKinds: [VIDEO_5B_KIND],
		built: true,
		workflow: WAN_5B_WORKFLOW,
		nodes: wan5bNodes(),
		files: [...WAN_5B_FILES],
		comfortableVramGb: 12,
		minRamGb: 16,
	},
	// ComfyUI's own Wan nodes (lib/desktop/comfy/wan-builtin.ts), no custom pack.
	{
		id: "animate-image",
		jobKinds: ["i2v"],
		built: true,
		workflow: WAN_BUILTIN_I2V_WORKFLOW,
		nodes: wanBuiltinI2vNodes(),
		files: filesNamed(["wan-i2v-14b", "wan-s2v-14b"], Object.values(WAN_BUILTIN_I2V_MODELS)),
		comfortableVramGb: 24,
		minRamGb: 64,
	},
	// Draft Animate image and Text to video in 4 steps: lightx2v's Apache-2.0 distill pairs on ComfyUI's
	// own LoRA loader (wan-builtin.ts WAN_DRAFT_LORAS, WAN_DRAFT_LORAS_T2V). Optional: without them a draft runs 12 steps.
	{
		id: "fast-previews",
		jobKinds: [WAN_DRAFT_KIND],
		built: true,
		nodes: ["LoraLoaderModelOnly"],
		files: filesNamed(["wan-draft-lora"], [...Object.values(WAN_DRAFT_LORAS), ...Object.values(WAN_DRAFT_LORAS_T2V)]),
	},
	// Wan 2.2 T2V 14B on the same built-in nodes, an empty latent for the still (stage 7).
	{
		id: "text-to-video",
		jobKinds: ["t2v"],
		built: true,
		workflow: WAN_BUILTIN_T2V_WORKFLOW,
		nodes: wanBuiltinT2vNodes(),
		files: filesNamed(["wan-t2v-14b", "wan-i2v-14b", "wan-s2v-14b"], Object.values(WAN_BUILTIN_T2V_MODELS)),
		comfortableVramGb: 24,
		minRamGb: 64,
	},
	// Wan 2.2 S2V on ComfyUI's own nodes (lib/desktop/comfy/wan-s2v-builtin.ts, D14), what the
	// boxes run for a talking scene. Talking video takes a still and speech; Talking scene is the
	// editor's scene tool, whose tab speaks the script first. Same graph and files.
	{
		id: "talking-video",
		jobKinds: ["talking_s2v"],
		built: true,
		workflow: WAN_S2V_WORKFLOW,
		nodes: wanS2vNodes(),
		files: [...WAN_S2V_FILES],
		comfortableVramGb: 24,
		minRamGb: 64,
	},
	{
		id: "talking-scene",
		jobKinds: ["talking_scene"],
		built: true,
		workflow: WAN_S2V_WORKFLOW,
		nodes: wanS2vNodes(),
		files: [...WAN_S2V_FILES],
		comfortableVramGb: 24,
		minRamGb: 64,
	},
	// TripoSR through our pack's node (lib/desktop/comfy/triposr.ts, D16), not the boxes' TRELLIS:
	// plain PyTorch, so it runs on any graphics. The cutout is a backdrop key with no model (D18).
	{
		id: "product-3d",
		jobKinds: ["product_mesh"],
		built: true,
		workflow: TRIPOSR_WORKFLOW,
		nodes: [...TRIPOSR_NODES],
		files: [TRIPOSR_MODEL],
		comfortableVramGb: 8,
		minRamGb: 16,
	},
	{ id: "upscale", jobKinds: ["upscale"], built: true, engine: "helper", nodes: [], files: [] },
	// The boxes' vision model (Qwen3-VL 8B, Apache-2.0) on the app's own llama-server: the job host
	// reads stills with it (frame extension, composites, required text), as a box does. No job kind
	// of its own: it widens which still variants the host takes (fleet-job.ts STILL_VISION_KIND).
	{ id: "picture-checks", jobKinds: [], built: true, engine: "helper", nodes: [], files: [] },
	// The boxes' street interview through the job host, with the ambient beds (CC0/PD); no frame
	// interpolation (RIFE was removed, D20). Runs on Create image, Edit image, Animate image and Talking video's files.
	// Not offered until an interview has passed on a box (D19, fleet-job.ts INTERVIEW_ON_DESKTOP).
	{ id: "interview", jobKinds: [], built: INTERVIEW_ON_DESKTOP, engine: "helper", nodes: [], files: [] },
];

/**
 * The vision model's two files, from the boxes' own rows (stack-plan bundle
 * qwen3vl-8b). `folder` is the box's /opt subfolder: the job host keeps them
 * where opt-path.mjs maps /opt/llm, so llm-runtime.mjs finds them unchanged.
 */
export const VISION_MODEL_FILES: readonly ModelFile[] = (bundleEntries("qwen3vl-8b") as StackRow[]).map((row) => {
	const parts = String(row.absPath).split("/");
	return { ...toFile(row), folder: parts.slice(2, -1).join("/"), name: parts[parts.length - 1] };
});

/** Node classes "Install Action Editor nodes" adds (openreel_locked, ComfyUI-GGUF): a row missing only these asks for the pack, not a newer ComfyUI. */
export const OUR_PACK_NODES: readonly string[] = ["TripoSRProductMesh", GGUF_UNET_NODE, "CLIPLoaderGGUF"];

export function featureById(id: string): LocalAiFeature | undefined {
	return LOCAL_AI_FEATURES.find((feature) => feature.id === id);
}

/** Every model folder some built feature reads, for the probe. */
export function modelFoldersNeeded(): string[] {
	return [...new Set(LOCAL_AI_FEATURES.flatMap((feature) => feature.files.map((file) => file.folder)))].sort();
}
