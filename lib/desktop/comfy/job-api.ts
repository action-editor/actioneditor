/**
 * The small job API the desktop app serves in front of a person's own ComfyUI
 * (the desktop ComfyUI plan, "Running jobs"): the same `/api/v1/info`
 * and `/api/v1/jobs` the GPU panel serves, so the editor's "My GPU" client
 * (packages/actioneditor-editor/services/gpu-machine.ts) sends work to this
 * computer with no code of its own.
 *
 * Pure: the catalog, a form's fields as the locked workflow's inputs, and a
 * job's public shape. The main process (desktop/src/comfy.ts) runs them.
 */
import { seedAt } from "../../image/seed";
import { STILL_FRAMES, VIDEO_FRAMES } from "../../../workers/gpu-panel/panel-host.mjs";

/** The `/api/v1/info` machine name; the editor shows where a job ran from `ranOn`, not this. */
export const LOCAL_MACHINE_NAME = "action-editor-desktop";

/** A key in the shape the editor's machine client accepts (`lg_` + hex). */
export const LOCAL_KEY_PATTERN = /^lg_[a-f0-9]{32}$/;

export interface CatalogField {
	name: string;
	type: "text" | "image" | "images" | "audio" | "number" | "frame";
	label: string;
	min?: number;
	max?: number;
	options?: { ratio: string; width: number; height: number }[];
}

export interface CatalogKind {
	kind: string;
	label: string;
	output: "image" | "video" | "model";
	fields: CatalogField[];
}

const framesOf = (list: readonly (readonly (string | number)[])[]) =>
	list.map(([ratio, width, height]) => ({ ratio: String(ratio), width: Number(width), height: Number(height) }));
const frames = framesOf(STILL_FRAMES);
/**
 * A clip's shape. The editor sends only the fields a kind lists, so a kind without this one never
 * hears the shape a call asked for. None chosen: the clip keeps its picture's own shape.
 */
const clipShape: CatalogField = { name: "aspectRatio", type: "frame", label: "Aspect ratio", options: framesOf(VIDEO_FRAMES) };

/** Each kind this computer can run, in the form the panel's catalog gives it (workers/gpu-panel/panel-host.mjs). */
const KINDS: Record<string, CatalogKind> = {
	txt2img: {
		kind: "txt2img",
		label: "Text to Image",
		output: "image",
		fields: [
			{ name: "prompt", type: "text", label: "Prompt" },
			{ name: "aspectRatio", type: "frame", label: "Aspect ratio", options: frames },
			{ name: "count", type: "number", label: "Images", min: 1, max: 16 },
		],
	},
	image_edit: {
		kind: "image_edit",
		label: "Edit Image",
		output: "image",
		fields: [
			{ name: "prompt", type: "text", label: "Prompt" },
			{ name: "image", type: "image", label: "Image" },
			{ name: "images", type: "images", label: "More images" },
			{ name: "aspectRatio", type: "frame", label: "Aspect ratio", options: frames },
		],
	},
	// ComfyUI's own Wan 2.2 nodes (lib/desktop/comfy/wan-builtin.ts); the fields the GPU panel's i2v takes.
	i2v: {
		kind: "i2v",
		label: "Animate image",
		output: "video",
		fields: [
			{ name: "image", type: "image", label: "Image" },
			// Optional: the frame the clip travels to (WanFirstLastFrameToVideo; the 14B only).
			{ name: "endImage", type: "image", label: "End frame" },
			{ name: "motionPrompt", type: "text", label: "Motion" },
			{ name: "durationSec", type: "number", label: "Seconds", min: 1, max: 5 },
			clipShape,
		],
	},
	// The same nodes with no picture: a clip from its words (desktop/src/comfy.ts submitT2v).
	t2v: {
		kind: "t2v",
		label: "Text to video",
		output: "video",
		fields: [
			{ name: "motionPrompt", type: "text", label: "Prompt" },
			{ name: "durationSec", type: "number", label: "Seconds", min: 1, max: 5 },
			clipShape,
		],
	},
	// Wan 2.2 S2V on ComfyUI's own nodes (lib/desktop/comfy/wan-s2v-builtin.ts): a still and its
	// speech, moved and lip-synced in one pass. talking_scene is the same job sent by the editor's
	// scene tool, which speaks the script in the tab first.
	talking_s2v: {
		kind: "talking_s2v",
		label: "Talking video",
		output: "video",
		fields: [
			{ name: "image", type: "image", label: "Image" },
			{ name: "audio", type: "audio", label: "Speech" },
			{ name: "motionPrompt", type: "text", label: "Motion" },
			clipShape,
		],
	},
	talking_scene: {
		kind: "talking_scene",
		label: "Talking scene",
		output: "video",
		fields: [
			{ name: "image", type: "image", label: "Image" },
			{ name: "audio", type: "audio", label: "Speech" },
			{ name: "motionPrompt", type: "text", label: "Motion" },
			clipShape,
		],
	},
	// TripoSR through our pack's node (lib/desktop/comfy/triposr.ts); the GPU panel's product_mesh takes the same field.
	product_mesh: {
		kind: "product_mesh",
		label: "Product mesh",
		output: "model",
		fields: [{ name: "image", type: "image", label: "Image" }],
	},
	// The box's street interview through the job host (desktop/src/comfy.ts submitInterview): the
	// editor_interview arguments as JSON. Offered only once D19 is met (fleet-job.ts INTERVIEW_ON_DESKTOP).
	interview: {
		kind: "interview",
		label: "Street interview",
		output: "video",
		fields: [{ name: "args", type: "text", label: "Interview (JSON)" }],
	},
	// Real-ESRGAN, not ComfyUI (lib/desktop/comfy/upscale.ts). The source rides in `image`, a photo or a video.
	upscale: {
		kind: "upscale",
		label: "Upscale",
		output: "image",
		fields: [
			{ name: "image", type: "image", label: "Photo or video" },
			{ name: "scale", type: "text", label: "Multiplier (up to 4)" },
			{ name: "width", type: "number", label: "Or a width", min: 2, max: 3840 },
		],
	},
};

/** The locked workflow a kind sends. */
export const KIND_WORKFLOW: Record<string, string> = {
	txt2img: "txt2img",
	image_edit: "flux2_klein_edit",
	// An image_edit with `model: "qwen-edit-2511"` (desktop/src/comfy.ts editKindFor).
	image_edit_2511: "qwen_image_edit_2511",
};

/** The kind an image_edit form really is: Qwen Image Edit 2511 when its `model` names it. */
export function editKindFor(kind: string, fields: Record<string, string>): string {
	return kind === "image_edit" && /2511/.test(String(fields.model ?? "")) ? "image_edit_2511" : kind;
}

/** An i2v / t2v form that asks for Wan 2.2 TI2V 5B. */
export function wantsWan5bForm(model: unknown): boolean {
	return String(model ?? "").trim().toLowerCase().replace(/[^a-z0-9]/g, "") === "wan5b";
}

/** `/api/v1/info` for the kinds ready now (the checklist's `readyKinds`). */
export function localInfo(readyKinds: readonly string[], running: boolean) {
	return {
		machine: LOCAL_MACHINE_NAME,
		host: "desktop",
		instanceId: null,
		ready: { narration: false, comfy: readyKinds.length > 0 },
		running,
		restPath: "/api/v1/jobs",
		kinds: readyKinds.filter((kind) => KINDS[kind]).map((kind) => KINDS[kind]),
		voices: [],
	};
}

/** A job's form, read from the multipart body: text fields and the picture files' paths on disk. */
export interface JobForm {
	fields: Record<string, string>;
	/** image, image2, image3 → a file the main process wrote. */
	images: Record<string, string>;
}

/** One run of a locked workflow. txt2img with count N is N runs, on seeds S, S+1, S+2… */
export interface WorkflowRun {
	workflow: string;
	inputs: Record<string, unknown>;
}

const MAX_PROMPT = 4000;

function seedOf(raw: string | undefined, random: () => number): number {
	const n = Number(raw);
	if (Number.isFinite(n) && n > 0) return Math.floor(n);
	return Math.floor(random() * 2147483646) + 1;
}

function sizeOf(fields: Record<string, string>): { width: number; height: number } | null {
	const width = Number(fields.width);
	const height = Number(fields.height);
	if (!(width > 0 && height > 0)) return null;
	// Each side a multiple of 16 and at most 2048: what both models draw at.
	const fit = (v: number) => Math.min(2048, Math.max(256, Math.round(v / 16) * 16));
	return { width: fit(width), height: fit(height) };
}

/**
 * The runs a form asks for, or a message for the person when it cannot run.
 * `random` is Math.random outside tests.
 */
export function workflowRuns(kind: string, form: JobForm, random: () => number = Math.random): WorkflowRun[] | { error: string } {
	const workflow = KIND_WORKFLOW[kind];
	if (!workflow) return { error: `This computer does not run ${kind || "that"} jobs.` };
	const prompt = String(form.fields.prompt ?? "").trim().slice(0, MAX_PROMPT);
	if (!prompt) return { error: "The job needs a prompt." };
	const size = sizeOf(form.fields);
	if (kind === "txt2img") {
		const count = Math.min(16, Math.max(1, Math.round(Number(form.fields.count) || 1)));
		const first = seedOf(form.fields.seed, random);
		return Array.from({ length: count }, (_, index) => ({
			workflow,
			inputs: { prompt, seed: seedAt(first, index), ...(size ?? {}) },
		}));
	}
	const image1 = form.images.image;
	if (!image1) return { error: "The job needs an image." };
	const inputs: Record<string, unknown> = { prompt, seed: seedOf(form.fields.seed, random), image1, ...(size ?? {}) };
	if (form.images.image2) inputs.image2 = form.images.image2;
	if (form.images.image3) inputs.image3 = form.images.image3;
	return [{ workflow, inputs }];
}

export type LocalJobStatus = "queued" | "running" | "done" | "failed";

export interface LocalJob {
	id: string;
	kind: string;
	status: LocalJobStatus;
	error: string | null;
	/** Files on disk, in the order they were made. */
	files: { path: string; name: string; type: string }[];
	progress: { value: number; max: number } | null;
	createdAt: number;
	/** A job that answers more than files (a street interview): the box's result, its addresses on this server. */
	result?: Record<string, unknown>;
}

/** A job as `/api/v1/jobs/<id>` answers it: the editor downloads each file from its path on this server. */
export function publicLocalJob(job: LocalJob) {
	const label = KINDS[job.kind]?.label ?? job.kind;
	const paths = job.files.map((_, index) => `/api/v1/jobs/${job.id}/files/${index}`);
	return {
		id: job.id,
		kind: job.kind,
		label,
		status: job.status,
		error: job.error,
		file: paths[0] ?? null,
		files: paths,
		outputName: job.files[0]?.name ?? null,
		progress: job.progress,
		...(job.result ? { result: job.result } : {}),
	};
}

/** The width and height a PNG, JPEG or WebP says it has, from its first bytes; null for anything else. */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const at = (i: number) => bytes[i];
	if (bytes.length >= 24 && at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) {
		return { width: view.getUint32(16), height: view.getUint32(20) };
	}
	if (bytes.length >= 30 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") {
		const chunk = String.fromCharCode(...bytes.subarray(12, 16));
		if (chunk === "VP8X") return { width: 1 + (at(24) | (at(25) << 8) | (at(26) << 16)), height: 1 + (at(27) | (at(28) << 8) | (at(29) << 16)) };
		if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
		if (chunk === "VP8L") {
			const b = view.getUint32(21, true);
			return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
		}
		return null;
	}
	if (bytes.length >= 4 && at(0) === 0xff && at(1) === 0xd8) {
		let i = 2;
		while (i + 9 < bytes.length) {
			if (at(i) !== 0xff) return null;
			const marker = at(i + 1);
			const length = view.getUint16(i + 2);
			// Start-of-frame markers, apart from DHT (C4), JPG (C8) and DAC (CC).
			if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
				return { width: view.getUint16(i + 7), height: view.getUint16(i + 5) };
			}
			i += 2 + length;
		}
	}
	return null;
}
