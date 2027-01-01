/**
 * Generating pictures, portraits, meshes and animated scenes, and upscaling video.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import type { Transform } from "@actioneditor/core";
import { portraitQuality } from "@/lib/mcp/quality-defaults";
import { waitForEditorReady } from "@/lib/editor/automation";
import { clamp01, num, requireStr, str } from "../mcp-arg-coercion";
import {
	type MediaEditorContext,
	type NewClipRow,
	type ProjectStore,
	type Report,
	addClipAndGet,
	addTrackAndGet,
	bumpTimelineDuration,
	extFromMime,
	getStoreForMutation,
	importAndGetMediaId,
	markMcpOwnsStore,
	noop,
	rowForNewClip,
	setClipTiming,
	setMediaOriginalUrl,
	withSynthHeartbeat,
} from "./shared";

// ── image generation ──────────────────────────────────────────────────────────

/**
 * The init image for an img2img run.
 *
 * A caller either names something already in the project (`mediaId`) or passes a
 * URL. Preferring the library lookup matters because a generated image's own
 * `mediaId` is what the previous call returned, so "generate, then edit what you
 * just generated" needs no upload round trip.
 */
/** `store` null: the job has no open project (own-machine.ts runToolOnMachine), so a picture comes by address. */
export async function resolveInitImage(
	store: ProjectStore | null,
	ref: string,
): Promise<{ blob: Blob; source: "library" | "url" }> {
	const item = store
		?.getState()
		.project.mediaLibrary.items.find((m) => m.id === ref);
	if (item) {
		const { loadMediaBlob } = await import("../media-storage");
		const blob = item.blob ?? (await loadMediaBlob(item.id));
		if (!blob) {
			throw new Error(
				`initImage '${ref}' is in the media library but its data is not available in this tab.`,
			);
		}
		return { blob, source: "library" };
	}
	if (ref.startsWith("local://")) {
		// A still kept in this browser (a guest's avatar or storyline still, local-storylines.ts).
		const { blobOfMediaUrl } = await import("../local-storylines");
		return { blob: await blobOfMediaUrl(ref), source: "url" };
	}
	if (!/^https?:|^blob:|^data:/.test(ref)) {
		if (!store) throw new Error(`This job has no open project, so '${ref}' names no picture in one. Pass the picture's URL.`);
		throw new Error(
			`initImage '${ref}' is neither a mediaId in this project nor a URL. Use editor_set_project op:'listMedia' to see ids.`,
		);
	}
	const res = await fetch(ref, { credentials: "omit" });
	if (!res.ok) throw new Error(`Fetch initImage ${ref} → ${res.status}`);
	const blob = await res.blob();
	if (!blob.type.startsWith("image/") && blob.size < 100) {
		throw new Error(
			`initImage ${ref} did not return an image (${blob.size} bytes)`,
		);
	}
	return { blob, source: "url" };
}

/**
 * Said when editor_generate_image reaches a tab. Pictures are drawn by
 * Qwen-Image on a cloud box; the in-tab engine (SD-Turbo) was removed
 * 2026-11-21, so a tab has nothing to draw with. The relay sends the tool to a
 * box (lib/mcp/image-provider-rule.ts); this answers a job claimed before that.
 */
export const IMAGE_GENERATION_NOT_IN_TAB =
	'Pictures are no longer drawn in the browser tab. Call editor_generate_image again without provider (or with provider: "comfy"): it runs on a cloud box.';

/** editor_generate_image in the connected tab: refused, see IMAGE_GENERATION_NOT_IN_TAB. */
export async function editorGenerateImage(
	_context: MediaEditorContext,
	_args: Record<string, unknown>,
	_report: Report = noop,
): Promise<Record<string, unknown>> {
	throw new Error(IMAGE_GENERATION_NOT_IN_TAB);
}

/**
 * Put a generated video on the timeline and describe where it went. Shared by
 * editor_animate_image and editor_generate_portrait: both produce a clip whose
 * duration is decided by the generator, not by the caller.
 */
/** The clip's last frame as a PNG in the person's storage, or null when the browser cannot read it. */
export async function uploadLastFrame(context: MediaEditorContext, video: Blob): Promise<string | null> {
	if (typeof document === "undefined") return null;
	const src = URL.createObjectURL(video);
	try {
		const el = document.createElement("video");
		el.muted = true;
		el.preload = "auto";
		el.src = src;
		await new Promise<void>((resolve, reject) => {
			el.onloadedmetadata = () => resolve();
			el.onerror = () => reject(new Error("unreadable clip"));
		});
		await new Promise<void>((resolve, reject) => {
			el.onseeked = () => resolve();
			el.onerror = () => reject(new Error("unreadable clip"));
			el.currentTime = Math.max(0, (Number.isFinite(el.duration) ? el.duration : 0) - 0.05);
		});
		const canvas = document.createElement("canvas");
		canvas.width = el.videoWidth;
		canvas.height = el.videoHeight;
		if (!canvas.width || !canvas.height) return null;
		canvas.getContext("2d")?.drawImage(el, 0, 0);
		const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
		if (!png) return null;
		const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
		const url = await uploadMediaBlob({ blob: png, filename: `last-frame-${Date.now()}.png`, contentType: "image/png", templateId: "editor-animate-scene", context });
		// A guest's is a blob: in this tab, which their Storyline keeps (local-storylines.ts).
		return /^(https?:\/\/|blob:)/i.test(url) ? url : null;
	} finally {
		URL.revokeObjectURL(src);
	}
}

/** `store` null: the job has no open project (own-machine.ts runToolOnMachine), so the clip is saved and named by its address. */
export async function addGeneratedVideo(
	context: MediaEditorContext,
	store: ProjectStore | null,
	args: Record<string, unknown>,
	opts: {
		blob: Blob;
		kind: string;
		durationSec: number;
		report: Report;
	},
): Promise<Record<string, unknown>> {
	const { blob, kind, durationSec, report } = opts;
	report({ phase: "upload", message: "Uploading the clip…", progress: 72 });
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	const contentType = blob.type || "video/webm";
	const filename = `${kind}-${Date.now()}.${extFromMime(contentType)}`;
	const url = await uploadMediaBlob({
		blob,
		filename,
		contentType,
		templateId: `editor-${kind}`,
		context,
	});
	if (!store) {
		report({ phase: "done", message: "Clip generated", progress: 100 });
		return {
			url,
			added: false,
			durationSec,
			...(args.add === false
				? {}
				: { note: "Saved in the person's files and in no project: the call named no edit. Put it in one with editor_add_media { src: url, sessionId }." }),
		};
	}

	const file = new File([blob], filename, { type: contentType });
	const mediaId = await importAndGetMediaId(store, file);
	setMediaOriginalUrl(store, mediaId, url);

	if (args.add === false) {
		markMcpOwnsStore();
		report({ phase: "done", message: "Clip generated", progress: 100 });
		return { mediaId, url, added: false, durationSec };
	}

	report({
		phase: "adding",
		message: "Adding the clip to the timeline…",
		progress: 90,
	});
	const start = Math.max(0, num(args.start, 0));
	// The track, the clip, its length and place are one undo step.
	const history = store.getState().actionHistory;
	history.beginGroup("Add generated clip");
	let row: NewClipRow;
	let clipId: string;
	try {
		row = await rowForNewClip(store, args.trackId, "video", () => addTrackAndGet(store, "video", 0));
		clipId = await addClipAndGet(store, row.trackId, mediaId, start);
		setClipTiming(store, clipId, start, durationSec, 0);
		const width = store.getState().project.settings.width;
		const height = store.getState().project.settings.height;
		const x = clamp01(args.x, 0.5);
		const y = clamp01(args.y, 0.5);
		store.getState().updateClipTransform(clipId, {
			position: { x: (x - 0.5) * width, y: (y - 0.5) * height },
			scale: { x: clamp01(args.scale, 1), y: clamp01(args.scale, 1) },
			opacity: clamp01(args.opacity, 1),
			fitMode: str(args.fit, "cover") as Transform["fitMode"],
		});
	} finally {
		history.endGroup();
	}
	bumpTimelineDuration(store, start + durationSec);
	markMcpOwnsStore();
	report({ phase: "done", message: "Clip added", progress: 100 });
	return {
		mediaId,
		url,
		added: true,
		clipId,
		...row,
		start,
		duration: durationSec,
		durationSec,
	};
}

/** WebGPU or nothing: these three models have no cloud counterpart. */
async function requireWebGpu(what: string): Promise<void> {
	const { isWebGpuAvailable } = await import("../browser-ai/gpu-arbitration");
	if (!(await isWebGpuAvailable())) {
		throw new Error(
			`${what} runs on the connected tab's GPU and needs WebGPU (Chrome/Edge 113+ with a GPU). There is no cloud fallback for it.`,
		);
	}
}

/**
 * editor_animate_image — image-to-video in the connected tab.
 *
 * A geometric warp over the still: the camera move the prompt names, or a
 * parallax drift. No model and no GPU; the result says so rather than letting
 * an agent report "animated" for a pan.
 */
export async function editorAnimateImage(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
): Promise<Record<string, unknown>> {
	const store = await getStoreForMutation();
	const imageRef = requireStr(args.image, "image", "editor_animate_image");
	const motionPrompt = str(args.motionPrompt).trim();
	const fps = Math.min(30, Math.max(8, Math.round(num(args.fps, 12))));
	const seconds = Math.min(6, Math.max(1, num(args.durationSec, 2)));
	const frames = Math.max(2, Math.round(seconds * fps));

	report({
		phase: "prepare",
		message: "Reading the source image…",
		progress: 8,
	});
	await waitForEditorReady();
	const { blob: image } = await resolveInitImage(store, imageRef);
	// None named: the clip keeps its still's shape, as on a machine (own-machine.ts askedShape).
	const { askedClipShape } = await import("@/lib/compute/hf-studio");
	const shape = askedClipShape({ width: num(args.width, 0), height: num(args.height, 0), ratio: str(args.ratio), orientation: str(args.orientation) }) || undefined;

	const { generateI2V } = await import("../browser-i2v/client");
	const res = await withSynthHeartbeat(
		report,
		{
			phase: "generating",
			message: motionPrompt
				? `Animating: "${motionPrompt}"…`
				: "Animating the image…",
			progress: 30,
		},
		() =>
			generateI2V(
				{
					image,
					motionPrompt: motionPrompt || undefined,
					strengthX: num(args.strengthX, 12),
					strengthY: num(args.strengthY, 8),
					frames,
					fps,
					shape,
				},
				(p) =>
					report({
						phase: p.phase,
						message: p.message ?? p.phase,
						progress: p.pct ?? 45,
					}),
			),
	);
	if (!res.ok) throw new Error(res.message);

	const placed = await addGeneratedVideo(context, store, args, {
		blob: res.blob,
		kind: "animate-image",
		durationSec: frames / fps,
		report,
	});
	return {
		ok: true,
		mode: res.mode,
		// An agent recommending this to a user should know which it got: the
		// geometric path is a camera move over a still, not generated motion.
		note: res.cameraMove
			? `The prompt asks only for a camera move (${res.cameraMove}), so the geometric path drew that move over the still: smooth, at once, with no model loaded. It does not invent new content.`
			: "Rendered with the geometric path (a parallax camera move over the still). It is real motion, but it does not invent new content. For generated motion, run it on a cloud box (provider: \"comfy\").",
		...(res.cameraMove ? { cameraMove: res.cameraMove } : {}),
		fps,
		frames,
		...placed,
	};
}

/**
 * editor_generate_portrait — a talking-head clip from one photo and a script.
 *
 * Kokoro speaks the script, JoyVASA turns that audio into motion, LivePortrait
 * renders the frames. When those models aren't published the lite path animates
 * the mouth from the audio envelope, which is a different thing — so, as with
 * animation, the result says which ran.
 */
export async function editorGenerateMesh(
	_context: MediaEditorContext,
	_args: Record<string, unknown>,
	_report: Report = noop,
): Promise<Record<string, unknown>> {
	const headless =
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker ===
			true;
	if (!headless) {
		throw new Error(
			"Image-to-3D runs on the cloud worker only — there is no in-browser path. Enable the cloud fallback or wait for a Comfy-capable machine.",
		);
	}
	throw new Error(
		"This job is claimed by the ComfyUI controller, not the Chrome page.",
	);
}

export async function editorGenerateProductMesh(
	_context: MediaEditorContext,
	_args: Record<string, unknown>,
	_report: Report = noop,
): Promise<Record<string, unknown>> {
	const headless =
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker ===
			true;
	if (!headless) {
		throw new Error(
			"Product packshot (TRELLIS) runs on the cloud worker only — there is no in-browser path. Wait until comfy_trellis is downloaded.",
		);
	}
	throw new Error(
		"This job is claimed by the ComfyUI controller, not the Chrome page.",
	);
}

export async function editorAnimateScene(
	_context: MediaEditorContext,
	_args: Record<string, unknown>,
	_report: Report = noop,
): Promise<Record<string, unknown>> {
	const headless =
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker ===
			true;
	if (!headless) {
		throw new Error(
			"Scene animation (Wan I2V, or Wan S2V with speech) runs on the cloud worker only — there is no in-browser path. Enable the cloud fallback or wait for a Comfy-capable machine.",
		);
	}
	throw new Error(
		"This job is claimed by the ComfyUI controller, not the Chrome page.",
	);
}

/**
 * editor_upscale_video on this computer (Local AI's Upscale, desktop app,
 * stage 6): Real-ESRGAN through the app's own job API, guests included, no
 * credits. Null when Local AI has no Upscale ready, so the caller goes on as
 * before. The result goes into the media library; editor_add_media places it.
 */
export async function upscaleOnThisComputer(
	_context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
	signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
	const { localMachineFor, runMachineJob } = await import("../gpu-machine");
	const local = await localMachineFor("upscale");
	if (!local) return null;
	const ref = str(args.video) || str(args.url) || str(args.image) || str(args.mediaId);
	if (!ref) throw new Error("editor_upscale_video needs video (or image): a URL or a mediaId.");
	const store = await getStoreForMutation();
	await waitForEditorReady();
	report({ phase: "prepare", message: "Reading the source…", progress: 5 });
	const { blob } = await resolveInitImage(store, ref);
	const video = blob.type.startsWith("video/") || (!blob.type.startsWith("image/") && Boolean(str(args.video) || str(args.url)));
	const type = blob.type || (video ? "video/mp4" : "image/png");
	const source = new File([blob], `upscale-source.${video ? (type.includes("webm") ? "webm" : type.includes("quicktime") ? "mov" : "mp4") : extFromMime(type)}`, { type });
	const values: Record<string, string | number | File> = { image: source };
	if (args.width != null && str(args.width)) values.width = num(args.width, 0);
	else values.scale = String(Math.min(4, Math.max(1.1, num(args.scale, 2))));
	report({ phase: "generating", message: "Upscaling on this computer…", progress: 10 });
	const { job, files } = await runMachineJob(local, "upscale", values, {
		signal,
		onUpdate: (next) => {
			const pct = next.progress?.max ? Math.round((next.progress.value / next.progress.max) * 100) : null;
			report({ phase: "generating", message: `Upscaling on this computer${pct !== null ? ` ${pct}%` : ""}…`, progress: pct !== null ? 10 + Math.round(pct * 0.7) : 15 });
		},
	});
	const file = files[0];
	if (!file) throw new Error("Upscale on this computer finished without a file.");
	report({ phase: "saving", message: "Adding to the media library…", progress: 85 });
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	const url = await uploadMediaBlob({ blob: file, filename: file.name, contentType: file.type, templateId: "editor-machine", context: _context });
	const mediaId = await importAndGetMediaId(store, file);
	setMediaOriginalUrl(store, mediaId, url);
	markMcpOwnsStore();
	report({ phase: "done", message: "In the media library", progress: 100 });
	return {
		ok: true,
		ranOn: "this computer",
		machineJobId: job.id,
		mediaId,
		url,
		kind: file.type.startsWith("video/") ? "video" : "image",
		note: "Upscaled on this computer with Real-ESRGAN and added to the media library. Put it on the timeline with editor_add_media.",
	};
}

export async function editorUpscaleVideo(
	_context: MediaEditorContext,
	_args: Record<string, unknown>,
	_report: Report = noop,
): Promise<Record<string, unknown>> {
	const headless =
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker ===
			true;
	if (!headless) {
		throw new Error(
			"Real-ESRGAN upscale runs on the cloud worker only — there is no in-browser path. Enable the cloud fallback or wait for a Comfy-capable machine.",
		);
	}
	throw new Error(
		"This job is claimed by the ComfyUI controller, not the Chrome page.",
	);
}

export async function editorGeneratePortrait(
	context: MediaEditorContext,
	args: Record<string, unknown>,
	report: Report = noop,
): Promise<Record<string, unknown>> {
	const store = await getStoreForMutation();
	const imageRef = requireStr(args.image, "image", "editor_generate_portrait");
	const script = requireStr(args.script, "script", "editor_generate_portrait");
	// Always a talking clip, so 512px unless the caller opts into preview.
	const quality = portraitQuality(args.quality);
	const fps = Math.min(30, Math.max(8, Math.round(num(args.fps, 12))));
	const speed = Math.max(0.5, Math.min(2, num(args.speed, 1)));
	const exaggeration = Math.max(0, Math.min(1.5, num(args.exaggeration, 0.5)));

	report({ phase: "prepare", message: "Reading the portrait…", progress: 6 });
	await waitForEditorReady();
	await requireWebGpu("Talking-portrait generation");
	const { blob: image } = await resolveInitImage(store, imageRef);

	const { generateTalkingPortrait } = await import(
		"../browser-talking-portrait/client"
	);
	const res = await withSynthHeartbeat(
		report,
		{
			phase: "generating",
			message: "Speaking the script and animating the face…",
			progress: 25,
		},
		() =>
			generateTalkingPortrait(
				{
					image,
					script,
					voiceId: str(args.voiceId) || undefined,
					fps,
					quality,
					speed,
					exaggeration,
				},
				(p) =>
					report({
						phase: p.phase,
						message: p.message ?? p.phase,
						progress: p.pct ?? 45,
					}),
			),
	);
	if (!res.ok) throw new Error(res.message);

	const placed = await addGeneratedVideo(context, store, args, {
		blob: res.blob,
		kind: "generate-portrait",
		durationSec: res.audioDuration,
		report,
	});
	const clipId = typeof placed.clipId === "string" ? placed.clipId : "";
	if (clipId) {
		const { writeTalkingPortrait } = await import("../../editor/ai-scene-ext");
		writeTalkingPortrait(clipId, {
			script,
			voiceId: str(args.voiceId) || "af_heart",
			speed,
			exaggeration,
			quality,
			fps,
			stillUrl: str(args.image) || undefined,
			renderedMode: res.mode,
			status: "done",
		});
	}
	return {
		ok: true,
		mode: res.mode,
		note:
			res.mode === "lite"
				? "Rendered with the lite path: the mouth is driven by the audio envelope because the JoyVASA/LivePortrait models are not published on this deployment. Speech is real; head motion is not."
				: "Rendered with the JoyVASA + LivePortrait neural path.",
		quality,
		fps,
		speed,
		exaggeration,
		width: res.width,
		height: res.height,
		...placed,
	};
}
