/**
 * video-template/talking-object.ts — Talking objects + uploaded-character 2.5D
 * talking avatars (Feature 4b).
 *
 * Default path is a fully in-browser 2.5D puppet (no GPU/Python): an AI-generated
 * or uploaded (background-removed) body image, a cartoon eye layer with blinks,
 * and a mouth layer that swaps among the Oculus-viseme mouth shapes driven by the
 * HeadTTS timeline — plus subtle idle motion (breathing / bob / tilt). The scene
 * is baked to a WebM (same approach as the avatar) for timeline + ShotStack
 * parity. The 3D tier reuses the AvatarLayerRenderer.
 */

import {
	generateSpeechWithVisemes,
	deriveWordTimingsFromAudio,
	visemeAtTime,
	type HeadTTSResult,
} from "../speech/headtts-bridge";
import { uploadMediaBlob } from "../editor/export-bridge";
import { generateSvg } from "./svg-generator";
import { removeBackgroundToPng } from "./cutout";
import { pickBakeMimeType, bakeAvatarVideo } from "./avatar";
import { ALPHA_MATTE_PACKING, createMattePacker } from "./alpha-bake";
import { recordCanvasBake } from "./bake-recorder";
import {
	type MouthKit,
	type FaceAnchors,
	CENTERED_ANCHORS,
	resolveKit,
	loadTalkingObjectAssets,
	drawTalkingObjectFrame,
} from "./talking-object-render";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import type {
	PresenterProgress,
	ResolvedTheme,
	VideoTemplateSettings,
} from "./types";
import type { TalkingObjectExt } from "../editor/extensions";
import type { FramedPresenter } from "@/packages/actioneditor-editor/editor/preview/avatar-layer-renderer";

export { loadMouthKits } from "./talking-object-render";
export type { FaceAnchors } from "./talking-object-render";

// ─── Face anchoring ───────────────────────────────────────────────────────────

/** Detect face anchors on an image (normalized 0..1); centered fallback. */
export async function detectFaceAnchors(imageUrl: string): Promise<FaceAnchors> {
	try {
		const { createFaceDetector } = await import(
			"@/packages/actioneditor-core/src/ai/face-detector-provider"
		);
		const res = await fetch(imageUrl, { credentials: "omit" });
		const bmp = await createImageBitmap(await res.blob());
		const detector = await createFaceDetector();
		await detector.initialize();
		const faces = await detector.detect(bmp);
		detector.dispose();
		if (faces.length > 0) {
			const f = faces[0];
			const fx = f.x / bmp.width;
			const fy = f.y / bmp.height;
			const fw = f.width / bmp.width;
			const fh = f.height / bmp.height;
			return {
				mouth: { x: fx + fw / 2, y: fy + fh * 0.78, scale: fw * 0.55 },
				leftEye: { x: fx + fw * 0.34, y: fy + fh * 0.4, scale: fw * 0.32 },
				rightEye: { x: fx + fw * 0.66, y: fy + fh * 0.4, scale: fw * 0.32 },
			};
		}
	} catch (err) {
		console.warn("[talking-object] face detection failed; centered anchors:", err);
	}
	return { ...CENTERED_ANCHORS };
}

// ─── Body resolution ──────────────────────────────────────────────────────────

interface ResolvedBody {
	imageUrl: string;
	cutoutUrl?: string;
	anchors: FaceAnchors;
}

/**
 * How long the AI body may spend in the LLM before the deterministic shape is
 * used instead. The character is one ingredient of a presenter, and a 1GB model
 * download is not worth an unbounded wait for it.
 */
const AI_BODY_BUDGET_MS = 90_000;

async function resolveBody(
	settings: VideoTemplateSettings,
	theme: ResolvedTheme,
): Promise<ResolvedBody | null> {
	if (settings.talkingObjectSource === "upload" && settings.uploadedCharacterUrl) {
		// Feature I: defer the one-time cutout matting to idle time.
		const { scheduleIdleBake } = await import("./idle-bakes");
		const cut = await scheduleIdleBake(
			() => removeBackgroundToPng(settings.uploadedCharacterUrl!, { allowMl: true }),
			{ immediateIfHidden: true },
		);
		if (!cut) return null;
		const anchors = await detectFaceAnchors(cut.url);
		return { imageUrl: cut.url, cutoutUrl: cut.url, anchors };
	}

	// AI body: generate an SVG prop and rasterize to a data URL.
	const svg = await generateSvg({
		concept: settings.talkingObjectSubject || "a friendly cartoon mascot character, front view, centered",
		settings,
		theme,
		timeoutMs: AI_BODY_BUDGET_MS,
	});
	const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
	return { imageUrl: dataUrl, anchors: { ...CENTERED_ANCHORS } };
}

// ─── 2.5D bake ────────────────────────────────────────────────────────────────

export interface BakeTalkingObjectOptions {
	body: ResolvedBody;
	kit: MouthKit;
	visemes: HeadTTSResult["visemes"];
	duration: number;
	width?: number;
	height?: number;
	fps?: number;
	motionIntensity?: number;
	/**
	 * Opaque card color painted behind the character. Only used when transparency
	 * cannot be carried (see `alphaMatte`).
	 */
	background?: string;
	/**
	 * Carry the character's alpha in the pixels, since MediaRecorder's WebM has no
	 * alpha channel of its own. Default. Set false to get the flat card instead.
	 */
	alphaMatte?: boolean;
	/** 0..1 through the bake, which is the long part of adding a presenter. */
	onProgress?: (frac: number) => void;
	signal?: AbortSignal;
}

export interface BakeTalkingObjectResult {
	blob: Blob;
	/** Set when the blob's transparency is packed and needs unpacking to decode. */
	alphaPacking?: typeof ALPHA_MATTE_PACKING;
}

/**
 * Bake the 2.5D talking object/character to a WebM, keeping its transparency by
 * packing the alpha into the frame. Falls back to painting `background` behind
 * the character when packing is unavailable.
 */
export async function bakeTalkingObjectVideo(
	opts: BakeTalkingObjectOptions,
): Promise<BakeTalkingObjectResult | null> {
	if (typeof document === "undefined") return null;
	const mime = pickBakeMimeType();
	if (!mime) return null;

	const W = opts.width ?? 512;
	const H = opts.height ?? 512;
	const fps = opts.fps ?? 24;
	const motion = opts.motionIntensity ?? 1;

	const assets = await loadTalkingObjectAssets({
		bodyImageUrl: opts.body.imageUrl,
		kit: opts.kit,
		anchors: opts.body.anchors,
	});
	if (!assets) return null;

	const canvas = document.createElement("canvas");
	canvas.width = W;
	canvas.height = H;
	const ctx = canvas.getContext("2d");
	if (!ctx) return null;

	// Pack the alpha into the recorded frames so the character can sit over the
	// footage rather than on a coloured rectangle.
	const packer = opts.alphaMatte === false ? null : createMattePacker(W, H);
	const drawFace = (t: number, mouthV: string) => {
		drawTalkingObjectFrame(ctx, {
			W,
			H,
			assets,
			t,
			viseme: mouthV,
			motion,
			// Painting a card behind the character would fill in the very alpha the
			// packing exists to carry.
			background: packer ? undefined : opts.background,
		});
		packer?.pack(canvas);
	};

	const blob = await recordCanvasBake({
		canvas: packer?.canvas ?? canvas,
		fps,
		durationSec: opts.duration,
		mimeType: mime,
		drawFrame: (t) => drawFace(t, visemeAtTime(opts.visemes, t)),
		onProgress: opts.onProgress,
		signal: opts.signal,
	});
	packer?.dispose();
	if (!blob) return null;
	return packer ? { blob, alphaPacking: ALPHA_MATTE_PACKING } : { blob };
}

// ─── High-level: prepare a talking object ─────────────────────────────────────

export interface PrepareTalkingObjectResult {
	speech: HeadTTSResult;
	videoBlob: Blob | null;
	videoUrl: string | null;
	audioUrl: string | null;
	ext: TalkingObjectExt & FramedPresenter;
	/** Set when the baked video's transparency is packed into its pixels. */
	alphaPacking?: typeof ALPHA_MATTE_PACKING;
}

/**
 * Resolve the body (AI or upload+cutout), generate speech+visemes, bake the
 * 2.5D scene, and upload assets. Returns assets + the TalkingObjectExt to
 * persist. Timeline insertion is left to the caller (idea router / hook).
 */
export async function prepareTalkingObject(args: {
	narration: string;
	/** Spoken text when it differs from `narration`. The stored script stays the original. */
	spoken?: string;
	translation?: string;
	settings: VideoTemplateSettings;
	theme: ResolvedTheme;
	context: MediaEditorContext;
	width?: number;
	height?: number;
	fps?: number;
	motionIntensity?: number;
	/** Opaque card color painted behind the presenter in the exported WebM. */
	background?: string;
	/** Feature D: bring-your-own-voice — drive lip-sync from uploaded audio. */
	byoVoiceAudio?: Blob;
	onProgress?: PresenterProgress;
	signal?: AbortSignal;
}): Promise<PrepareTalkingObjectResult | null> {
	args.onProgress?.("character", 0);
	const body = await resolveBody(args.settings, args.theme);
	if (!body) return null;
	const kit = await resolveKit(args.settings.talkingObjectMouthSet);
	if (!kit) return null;
	args.onProgress?.("character", 1);

	// Bring-your-own-voice: derive word timings from the uploaded clip and skip
	// TTS so the user's own voice drives the mouth + captions.
	let byoTimings: Array<{ text: string; start: number; end: number }> | undefined;
	if (args.byoVoiceAudio) {
		byoTimings = (await deriveWordTimingsFromAudio(args.byoVoiceAudio)) ?? undefined;
	}

	args.onProgress?.("voice", 0);
	const speech = await generateSpeechWithVisemes(args.spoken?.trim() || args.narration, {
		voiceId: args.settings.avatarVoiceId || args.settings.voiceId,
		speed: args.settings.speechSpeed,
		exaggeration: args.settings.voiceExaggeration,
		...(byoTimings && args.byoVoiceAudio
			? { wordTimings: byoTimings, audioBlob: args.byoVoiceAudio }
			: {}),
	});
	args.onProgress?.("voice", 1);

	// Optional 3D tier: consume a conforming GLB (15 Oculus viseme morph targets)
	// through the avatar renderer. Auto-downgrades to the 2.5D bake otherwise.
	let bake: { blob: Blob; alphaPacking?: typeof ALPHA_MATTE_PACKING } | null = null;
	if (args.settings.talkingObjectMode === "3d" && args.settings.avatarCustomGlbUrl) {
		bake = await bakeAvatarVideo({
			glbUrl: args.settings.avatarCustomGlbUrl,
			visemes: speech.visemes,
			duration: speech.duration || 3,
			width: args.width,
			height: args.height,
			fps: args.fps,
			background: args.background,
			onProgress: (frac) => args.onProgress?.("bake", frac),
			signal: args.signal,
		});
	}
	if (!bake) {
		// Feature I: defer the heavy 2.5D bake to idle time so it doesn't block
		// interactive generation (runs immediately when the tab is hidden).
		const { scheduleIdleBake } = await import("./idle-bakes");
		bake = await scheduleIdleBake(
			() =>
				bakeTalkingObjectVideo({
					body,
					kit,
					visemes: speech.visemes,
					duration: speech.duration || 3,
					width: args.width,
					height: args.height,
					fps: args.fps,
					motionIntensity: args.motionIntensity,
					background: args.background,
					onProgress: (frac) => args.onProgress?.("bake", frac),
					signal: args.signal,
				}),
			{ immediateIfHidden: true },
		);
	}
	const videoBlob = bake?.blob ?? null;
	const alphaPacking = bake?.alphaPacking;
	args.onProgress?.("upload", 0);

	let videoUrl: string | null = null;
	if (videoBlob) {
		try {
			videoUrl = await uploadMediaBlob({
				blob: videoBlob,
				filename: "talking-object.webm",
				contentType: "video/webm",
				templateId: "video-template-asset",
				context: args.context,
			});
		} catch (err) {
			console.warn("[talking-object] video upload failed:", err);
		}
	}

	let cutoutUrl = body.cutoutUrl;
	if (body.cutoutUrl && body.cutoutUrl.startsWith("blob:")) {
		// Upload the cutout so it persists across reloads.
		try {
			const res = await fetch(body.cutoutUrl);
			const blob = await res.blob();
			cutoutUrl =
				(await uploadMediaBlob({
					blob,
					filename: "character-cutout.png",
					contentType: "image/png",
					templateId: "video-template-asset",
					context: args.context,
				})) || body.cutoutUrl;
		} catch {
			/* keep blob url */
		}
	}

	let audioUrl: string | null = null;
	try {
		audioUrl = await uploadMediaBlob({
			blob: speech.audioBlob,
			filename: "talking-object-narration.wav",
			contentType: speech.audioBlob.type || "audio/wav",
			templateId: "video-template-asset",
			context: args.context,
		});
	} catch (err) {
		console.warn("[talking-object] narration upload failed:", err);
	}
	args.onProgress?.("upload", 1);

	const ext: TalkingObjectExt & FramedPresenter = {
		mode: args.settings.talkingObjectMode === "3d" ? "3d" : "2d",
		source: args.settings.talkingObjectSource === "upload" ? "upload" : "ai",
		subject: args.settings.talkingObjectSubject,
		uploadedCharacterUrl: args.settings.uploadedCharacterUrl,
		cutoutUrl,
		bodyImageUrl: cutoutUrl ?? body.imageUrl,
		faceStyle: args.settings.faceStyle,
		eyeStyle: args.settings.eyeStyle,
		mouthSet: args.settings.talkingObjectMouthSet,
		anchors: body.anchors,
		motionPreset: "subtle",
		voiceId: args.settings.avatarVoiceId || args.settings.voiceId,
		exaggeration: args.settings.voiceExaggeration,
		position: args.settings.avatarPosition,
		size: args.settings.avatarSize,
		// Only meaningful when the bake fell back to a flat card.
		background: alphaPacking ? undefined : args.background,
		alphaPacking,
		visemes: speech.visemes,
		script: args.narration,
		...(args.translation?.trim() ? { translation: args.translation.trim() } : {}),
		wordTimings: speech.words.map((w, i) => ({
			text: w,
			start: speech.wtimes[i] ?? 0,
			end: (speech.wtimes[i] ?? 0) + (speech.wdurations[i] ?? 0),
		})),
		...(args.settings.talkingObjectMode === "3d" && args.settings.avatarCustomGlbUrl
			? { glbUrl: args.settings.avatarCustomGlbUrl, framing: "head" as const }
			: {}),
	};

	return { speech, videoBlob, videoUrl, audioUrl, ext, alphaPacking };
}
