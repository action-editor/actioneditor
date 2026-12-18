/**
 * The account's jobs on the desktop app (the desktop ComfyUI plan,
 * stage 5): which fleet jobs a signed-in desktop takes as the account's own
 * GPU machine (`gpu-desktop-…`), how a job's arguments become a Local AI job,
 * and the result the app's job route expects back.
 *
 * Pure: lib/fleet/own-gpu.ts reads `desktopRunsArgs` so routing and the
 * desktop agree; desktop/src/comfy-fleet.ts runs the rest. Its one import is
 * the box's own rule for the words a prompt asks to see (reference-pick.mjs,
 * itself without imports).
 */
import { requiredText } from "../../../workers/ai-image-video/src/reference-pick.mjs";

/** The fleet tool and the Local AI kind that runs it (lib/desktop/comfy/job-api.ts). */
export const DESKTOP_TOOL_KIND: Readonly<Record<string, "txt2img" | "image_edit" | "upscale">> = {
	editor_generate_image: "txt2img",
	editor_compose_image: "image_edit",
	// Real-ESRGAN, not ComfyUI (stage 6).
	editor_upscale_video: "upscale",
};

/** The source an upscale job names: a video, or a still. */
function upscaleSource(a: Record<string, unknown>): { url: string; video: boolean } | null {
	const video = [a.video, a.url].find(url);
	if (video) return { url: video.trim(), video: !/\.(png|jpe?g|webp|bmp)(\?|$)/i.test(video) };
	return url(a.image) ? { url: a.image.trim(), video: false } : null;
}

/** At most this many reference pictures: the edit workflow's three image slots. */
export const DESKTOP_MAX_IMAGES = 3;

const url = (v: unknown): v is string => typeof v === "string" && /^https?:\/\//i.test(v.trim());

/** A Kokoro voice the app ships and has pronunciation rules for (lib/speech-g2p voiceLanguage). */
const KOKORO_VOICE = /^[abefhijpz][fm]_[a-z]+$/;

/**
 * The Local AI kind a desktop reports once it can run the box's own still job
 * (desktop/src/comfy-jobs-host.ts, stage 7): its face venv is made, so the
 * cutout, the face and body checks and the composites run as on a box.
 */
export const STILL_HOST_KIND = "still_host";

/**
 * The kind a desktop reports once the job host also has the box's vision model
 * ("Picture checks", Qwen3-VL 8B on the app's llama-server).
 */
export const STILL_VISION_KIND = "still_vision";

/** The words the box's still job checks the picture for (applyRequiredText reads the scene prompt, else the prompt). */
function promptWords(a: Record<string, unknown>): string[] {
	const caption = [a.scenePrompt, a.prompt].find((v) => typeof v === "string" && v.trim());
	return requiredText(String(caption ?? ""));
}

/** What the box's still job adds around the model, beyond a prompt, a count, a size and pictures. */
function stillVariant(a: Record<string, unknown>): boolean {
	return Boolean(
		a.extendFrame ||
			a.backgroundImage ||
			a.keepScene === true ||
			a.removeBackground === true ||
			a.requiredText ||
			a.referenceImage ||
			a.holdPhysique === true ||
			// A box reads the still for quoted words and writes in any that are missing.
			promptWords(a).length > 0,
	);
}

/**
 * Whether the box's still job would check the still for words and write in
 * any that are missing (applyRequiredText, frame-extend.mjs). It writes them
 * with FFmpeg's drawtext, which only the boxes' FFmpeg has (FreeType is in
 * the server build alone, scripts/desktop/ffmpeg-lgpl): on a desktop the
 * words would be left out without a word, so these stills stay in the cloud.
 */
export function stillWritesWords(a: Record<string, unknown>): boolean {
	return Boolean(a.requiredText) || promptWords(a).length > 0;
}

/**
 * Whether the box's still job would read the still with its vision model:
 * frame extension, and the composites (a background plate, keep-scene), which
 * tell a person from an animal or an object with it and choose a setting among
 * several photos. A cutout, a reference face and a held physique use only the
 * face and matte models.
 */
export function stillNeedsVision(tool: string, a: Record<string, unknown>): boolean {
	if (a.extendFrame) return true;
	return tool === "editor_compose_image" && Boolean(a.backgroundImage || a.keepScene === true);
}

/**
 * Whether the desktop takes this job. The plain still (a prompt, a count, a
 * size and up to three pictures) runs on Local AI's own job route. The still
 * variants run only through the job host (`host`), which runs the box's still
 * job itself; those that read the still with the box's vision model
 * (stillNeedsVision) also need it there (`vision`), or they stay in the cloud,
 * as do stills with words to write (stillWritesWords),
 * so the router never hands the desktop a job it would do differently. A
 * cloud-GPU pick stays there too.
 */
export function desktopRunsArgs(
	tool: string,
	args: Record<string, unknown> | null | undefined,
	opts: { host?: boolean; vision?: boolean } = {},
): boolean {
	const kind = DESKTOP_TOOL_KIND[tool];
	if (!kind) return false;
	const a = args ?? {};
	if (a.__cloudGpu === true) return false;
	// An account's Qwen Image Edit 2511 stays on the boxes for now: this route sends klein's kind.
	if (/2511/.test(String(a.editModel ?? ""))) return false;
	if (kind === "upscale") return !stillVariant(a) && upscaleSource(a) !== null;
	if (stillWritesWords(a)) return false;
	if (stillVariant(a)) return opts.host === true && desktopHostRunsStill(tool, a) && (opts.vision === true || !stillNeedsVision(tool, a));
	const images = Array.isArray(a.images) ? a.images : [];
	if (kind === "txt2img") return images.length === 0;
	return images.length > 0 && images.length <= DESKTOP_MAX_IMAGES && images.every(url);
}

/** The variants the job host runs: pictures it can download, and a compose with something to compose. */
export function desktopHostRunsStill(tool: string, a: Record<string, unknown>): boolean {
	const images = Array.isArray(a.images) ? a.images : [];
	if (!images.every(url)) return false;
	if (a.backgroundImage != null && !url(a.backgroundImage)) return false;
	if (tool === "editor_compose_image") return images.length > 0 || url(a.backgroundImage);
	return tool === "editor_generate_image";
}

/** A Local AI job's form, before the pictures are downloaded. */
export interface DesktopFleetForm {
	kind: "txt2img" | "image_edit" | "upscale";
	/** Upscale: whether the source is a video. */
	video?: boolean;
	fields: Record<string, string>;
	/** image, image2, image3 in order. */
	imageUrls: string[];
}

type Frame = readonly [string, number, number] | readonly (string | number)[];

/**
 * The Local AI form for a fleet job, or the reason it cannot run here.
 * `frames` is the still frame table (workers/gpu-panel/panel-host.mjs
 * STILL_FRAMES), for a job that names a ratio and no size.
 */
export function desktopFleetForm(
	tool: string,
	args: Record<string, unknown> | null | undefined,
	frames: readonly Frame[],
): DesktopFleetForm | { error: string } {
	if (!desktopRunsArgs(tool, args)) return { error: "This computer does not run that job." };
	const kind = DESKTOP_TOOL_KIND[tool];
	const a = args ?? {};
	const pick = (...values: unknown[]) => values.find((v) => typeof v === "string" && v.trim()) as string | undefined;
	if (kind === "upscale") {
		const source = upscaleSource(a) as { url: string; video: boolean };
		const fields: Record<string, string> = {};
		if (Number(a.width) >= 2) fields.width = String(Math.round(Number(a.width)));
		else fields.scale = String(Math.min(4, Math.max(1.1, Number(a.scale) || 2)));
		return { kind, video: source.video, fields, imageUrls: [source.url] };
	}
	const prompt =
		kind === "image_edit" ? pick(a.editPrompt, a.prompt, a.scenePrompt) : pick(a.prompt, a.scenePrompt);
	if (!prompt) return { error: "The job needs a prompt." };
	const fields: Record<string, string> = { prompt: prompt.trim() };
	if (kind === "txt2img" && Number(a.count) > 0) fields.count = String(Math.min(16, Math.round(Number(a.count))));
	if (Number(a.seed) > 0) fields.seed = String(Math.floor(Number(a.seed)));
	if (Number(a.width) > 0 && Number(a.height) > 0) {
		fields.width = String(Math.round(Number(a.width)));
		fields.height = String(Math.round(Number(a.height)));
	} else {
		const ratio = pick(a.aspectRatio, a.ratio, a.shape);
		const frame = ratio ? frames.find((f) => String(f[0]) === ratio.trim()) : undefined;
		// An edit with no size draws at Picture 1's shape (the local job reads it); a new picture defaults to square.
		if (frame) {
			fields.width = String(frame[1]);
			fields.height = String(frame[2]);
		}
	}
	const imageUrls = kind === "image_edit" ? (a.images as string[]).map((u) => u.trim()) : [];
	return { kind, fields, imageUrls };
}

/** The `result` a finished still sends to PATCH /api/worker/jobs: the shape the box's fleetJobResult gives. */
export function desktopStillResult(
	tool: string,
	urls: (string | null)[],
	recipe: { seed?: number; prompt?: string; width?: number; height?: number },
) {
	const kept = urls.map((u) => ({ url: u, nsfw: false, face: null, body: null }));
	return {
		ok: urls.some(Boolean),
		provider: "comfy",
		mode: tool === "editor_compose_image" ? "compose" : "txt2img",
		usedBlender: false,
		tool,
		url: urls.find(Boolean) ?? null,
		kept,
		backgroundRemoved: false,
		discarded: [],
		ranOn: "desktop",
		...(recipe.seed ? { seed: recipe.seed } : {}),
		...(recipe.width ? { width: recipe.width } : {}),
		...(recipe.height ? { height: recipe.height } : {}),
		generationRecipe: recipe,
	};
}

/** The `result` a finished upscale sends: the shape the GPU panel's fleetJobResult gives for kind "upscale". */
export function desktopUpscaleResult(url: string | null, out: { width: number; height: number; scale: number | null }) {
	return {
		ok: Boolean(url),
		provider: "comfy",
		usedBlender: false,
		tool: "editor_upscale_video",
		url,
		seed: null,
		generationRecipe: { seed: null, prompt: "", width: out.width, height: out.height },
		width: out.width,
		height: out.height,
		scale: out.scale,
		ranOn: "desktop",
	};
}

// ─── Animate image and product 3D (stage 7) ─────────────────────────────────

/**
 * Whether a desktop runs this account Animate image: the box's own
 * `runSceneJob` through the job host (`host`), with Animate image (`i2v`) and
 * the klein edit (`klein`, for a stand-up or shot-change still) ready there.
 * A clip to re-use, a talking or text-to-video scene, a picture only a
 * browser holds, a camera move in the tab (provider "chrome") or a cloud-GPU
 * pick stays in the cloud.
 */
export function desktopRunsScene(
	tool: string,
	args: Record<string, unknown> | null | undefined,
	opts: { host?: boolean; i2v?: boolean; klein?: boolean } = {},
): boolean {
	if (tool !== "editor_animate_image" || opts.host !== true || opts.i2v !== true || opts.klein !== true) return false;
	const a = args ?? {};
	if (a.__cloudGpu === true || String(a.provider ?? "").toLowerCase() === "chrome") return false;
	if (!url(a.image)) return false;
	for (const key of ["endImage", "continueFrom"]) if (a[key] != null && a[key] !== "" && !url(a[key])) return false;
	// A speaking scene is desktopRunsTalkingScene's.
	if (a.videoUrl || a.wanPlateUrl || a.script || a.backend === "t2v" || (Array.isArray(a.cast) && a.cast.length)) return false;
	// An account's Wan 5B stays on the boxes for now: the job host swaps in the 14B's built-in graph.
	if (String(a.videoModel ?? "").toLowerCase().replace(/[^a-z0-9]/g, "") === "wan5b") return false;
	return true;
}

/**
 * Whether a desktop runs this account product 3D (D16: TripoSR, where a box
 * runs TRELLIS): a photo it can download, Product 3D ready there (`mesh`).
 * Clear glass stays in the cloud: the box draws a solid stand-in first, which
 * the desktop's route does not.
 */
export function desktopRunsProductMesh(
	tool: string,
	args: Record<string, unknown> | null | undefined,
	opts: { mesh?: boolean } = {},
): boolean {
	if (tool !== "editor_generate_product_mesh" || opts.mesh !== true) return false;
	const a = args ?? {};
	if (a.__cloudGpu === true || a.clearGlass === true) return false;
	return url(productMeshImage(a));
}

/** The photo a product 3D job names, as the box reads it (runProductMeshJob). */
export function productMeshImage(a: Record<string, unknown>): unknown {
	return a.image ?? a.imageUrl ?? a.initImage;
}

/** The `result` a finished desktop product 3D sends: the box's shape, and which model made it. */
export function desktopProductMeshResult(url: string | null) {
	return { ok: Boolean(url), url, glbUrl: url, glassStandIn: false, tool: "editor_generate_product_mesh", model: "triposr", ranOn: "desktop" };
}

// ─── Talking scene (stage 7) ────────────────────────────────────────────────

/** The Local AI kind that draws a talking clip: Wan 2.2 S2V on ComfyUI's own nodes. */
export const TALKING_KIND = "talking_s2v";

/** Whether a scene speaks: a script, or a cast line (the box's castHasSpeech). */
export function sceneSpeaks(a: Record<string, unknown>): boolean {
	if (typeof a.script === "string" && a.script.trim()) return true;
	return Array.isArray(a.cast) && a.cast.some((c) => Array.isArray(c?.lines) && c.lines.some((l: unknown) => String(l ?? "").trim()));
}

/**
 * Whether a desktop runs this account talking scene: the box's own
 * `runSceneJob` in the job host (`host`), which speaks the lines with the
 * app's Kokoro and draws them with S2V on ComfyUI's own nodes (`s2v`), closing
 * the start still's mouth with the klein edit first (`klein`). Kokoro voices
 * only: a cloned voice or a recording to copy needs the boxes' Chatterbox, so
 * it stays in the cloud. A still it can download, no end frame and no clip
 * (the box refuses both for a speaking scene), and speech it is handed only
 * by an address it can fetch.
 */
export function desktopRunsTalkingScene(
	tool: string,
	args: Record<string, unknown> | null | undefined,
	opts: { host?: boolean; s2v?: boolean; klein?: boolean } = {},
): boolean {
	if (tool !== "editor_animate_scene" && tool !== "editor_animate_image") return false;
	if (opts.host !== true || opts.s2v !== true || opts.klein !== true) return false;
	const a = args ?? {};
	if (!sceneSpeaks(a)) return false;
	if (a.__cloudGpu === true || String(a.provider ?? "").toLowerCase() === "chrome") return false;
	const still = [a.image, a.startFrameUrl, a.startImageUrl, a.imageUrl].find((v) => v != null && v !== "");
	if (!url(still)) return false;
	if (a.continueFrom != null && a.continueFrom !== "" && !url(a.continueFrom)) return false;
	if (a.endImage || a.videoUrl || a.wanPlateUrl) return false;
	const cast = Array.isArray(a.cast) && a.cast.length ? (a.cast as Record<string, unknown>[]) : [{}];
	for (const c of cast) {
		const voice = c?.voiceId ?? a.voiceId;
		if (voice != null && voice !== "" && !KOKORO_VOICE.test(String(voice).trim())) return false;
		if (c?.referenceAudioUrl || a.referenceAudioUrl) return false;
		const speech = c?.speechUrl ?? a.speechUrl;
		if (speech != null && speech !== "" && !url(speech)) return false;
	}
	return true;
}

// ─── Street interview (stage 7, D19) ────────────────────────────────────────

/** The kind a desktop reports once the job host can run the box's interview (the ambient beds are in). */
export const INTERVIEW_KIND = "interview";

/**
 * D19: a desktop takes no interview until one has passed end to end on a box
 * with the same code, then after one desktop run on NVIDIA. Name the passing
 * box job in the commit that turns it on.
 */
export const INTERVIEW_ON_DESKTOP = false;

/** The Local AI kinds the box's interview draws with: its stills, its motion and its talking clips. */
export const INTERVIEW_NEEDS_KINDS: readonly string[] = ["txt2img", "image_edit", "i2v", "talking_s2v"];

/**
 * Whether the editor tab can send this interview to Local AI on its own
 * computer (the `interview` job kind): what `desktopRunsInterview` asks, and
 * every photo it names is an http(s) address the job host can fetch (a file
 * only this browser holds stays with the cloud).
 */
export function tabRunsInterviewLocally(args: Record<string, unknown> | null | undefined, enabled = INTERVIEW_ON_DESKTOP): boolean {
	if (!desktopRunsInterview("editor_interview", args, { host: true, interview: true, enabled })) return false;
	const a = args ?? {};
	for (const [key, value] of Object.entries(a)) {
		if (!/ImageUrl$|^backgroundImage$|^image$/.test(key) || value == null || value === "") continue;
		if (typeof value !== "string" || !/^https?:\/\//i.test(value.trim())) return false;
	}
	return true;
}

/**
 * Whether a desktop runs this interview: the whole interview, never one line
 * or plate of another box's (`__line`, `__plate`), with Kokoro voices only (a
 * cloned Chatterbox voice needs the boxes' torch), with the job host and its
 * interview tools there, and only once D19 is met.
 */
export function desktopRunsInterview(
	tool: string,
	args: Record<string, unknown> | null | undefined,
	opts: { host?: boolean; interview?: boolean; enabled?: boolean } = {},
): boolean {
	if (!(opts.enabled ?? INTERVIEW_ON_DESKTOP)) return false;
	if (tool !== "editor_interview" || opts.host !== true || opts.interview !== true) return false;
	const a = args ?? {};
	if (a.__cloudGpu === true || a.__line || a.__plate) return false;
	for (const side of ["left", "right"]) {
		if (a[`${side}Engine`] === "chatterbox") return false;
		const voice = a[`${side}Voice`];
		if (voice != null && voice !== "" && !KOKORO_VOICE.test(String(voice).trim())) return false;
	}
	return true;
}
