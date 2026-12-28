/**
 * video-template/avatar.ts — AI Avatar Presenter (Feature 4).
 *
 * Resolves a VRM avatar, bakes a transparent talking-head overlay video synced
 * to a viseme timeline (HeadTTS), and inserts it as a normal video clip + a
 * narration audio clip so the saved template keeps full ShotStack parity. The
 * compact viseme timeline + avatar params persist via the `avatars` block in the
 * `__OPENREEL_EXT__` merge so the editor can rebuild the live layer and
 * regeneration can re-bake.
 *
 * VRM avatars sourced from CC0 100Avatars collection (opensourceavatars.com)
 * or user-uploaded .vrm files (created via studio.m3org.com).
 */

import {
	AvatarLayerRenderer,
	type FramedPresenter,
	type PresenterFraming,
} from "@/packages/actioneditor-editor/editor/preview/avatar-layer-renderer";
import { generateSpeechWithVisemes, visemeAtTime, type HeadTTSResult } from "../speech/headtts-bridge";
import { uploadMediaBlob } from "../editor/export-bridge";
import { assetUrl } from "../storage/asset-url";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import type { AvatarExt, VisemeKeyframe } from "../editor/extensions";
import type { PresenterProgress, VideoTemplateSettings } from "./types";
import { ALPHA_MATTE_PACKING, createMattePacker } from "./alpha-bake";
import { recordCanvasBake } from "./bake-recorder";

export interface AvatarManifestEntry {
	id: string;
	label: string;
	/** Local VRM file path (e.g. /avatars/rose.vrm). */
	file: string;
	thumbnail: string | null;
}

export interface AvatarManifest {
	version: number;
	format: string;
	browseMoreUrl?: string;
	createYourOwnUrl?: string;
	avatars: AvatarManifestEntry[];
}

let avatarManifestCache: AvatarManifest | null = null;

/** Load the preset avatar manifest (cached). Never throws. */
export async function loadAvatarManifest(): Promise<AvatarManifest> {
	if (avatarManifestCache) return avatarManifestCache;
	// The Claude artifact carries no built-in presenters (their models are too big for it):
	// the list is empty there, and a person's own .vrm still works.
	const { isClaudeArtifact } = await import("@/lib/llm/backends/claude-plan-backend");
	if (isClaudeArtifact()) {
		avatarManifestCache = { version: 2, format: "vrm", avatars: [] };
		return avatarManifestCache;
	}
	try {
		const res = await fetch("/avatars/manifest.json", { credentials: "omit" });
		if (res.ok) {
			const manifest = (await res.json()) as AvatarManifest;
			// The manifest is this app's own small file; the models and their
			// thumbnails it names are heavy and follow the asset origin.
			avatarManifestCache = {
				...manifest,
				avatars: (manifest.avatars ?? []).map((a) => ({
					...a,
					file: a.file?.startsWith("/") ? assetUrl(a.file) : a.file,
					thumbnail: a.thumbnail?.startsWith("/") ? assetUrl(a.thumbnail) : a.thumbnail,
				})),
			};
			return avatarManifestCache;
		}
	} catch {
		/* fall through */
	}
	avatarManifestCache = { version: 2, format: "vrm", avatars: [] };
	return avatarManifestCache;
}

/** Resolve the avatar URL for the configured avatar (preset VRM or custom upload). */
export async function resolveAvatarUrl(settings: VideoTemplateSettings): Promise<string | null> {
	if (settings.avatarSource === "custom" && settings.avatarCustomGlbUrl) {
		return settings.avatarCustomGlbUrl;
	}
	const manifest = await loadAvatarManifest();
	if (settings.avatarPresetId) {
		const found = manifest.avatars.find((a) => a.id === settings.avatarPresetId);
		if (found) return found.file;
	}
	return manifest.avatars[0]?.file ?? null;
}

/** @deprecated Use resolveAvatarUrl. Kept for backward compatibility. */
export const resolveAvatarGlb = resolveAvatarUrl;

// ─── Codec selection ──────────────────────────────────────────────────────────

/** Pick the best supported WebM codec for the bake (prefers VP9 for alpha). */
export function pickBakeMimeType(): string | null {
	if (typeof MediaRecorder === "undefined") return null;
	// VP9 encodes alpha from canvas captureStream. Prefer it.
	const candidates = [
		"video/webm;codecs=vp9",
		"video/webm;codecs=vp8",
		"video/webm",
	];
	for (const c of candidates) {
		try {
			if (MediaRecorder.isTypeSupported(c)) return c;
		} catch {
			/* ignore */
		}
	}
	return null;
}

export interface BakeAvatarOptions {
	glbUrl: string;
	visemes: VisemeKeyframe[];
	duration: number;
	width?: number;
	height?: number;
	fps?: number;
	/**
	 * Opaque card color painted behind the avatar. Only used when transparency
	 * cannot be carried (see `alphaMatte`) — an avatar on a coloured rectangle is
	 * a worse result than one cut out of the footage, but a better one than a
	 * black box.
	 */
	background?: string;
	/**
	 * Carry the avatar's alpha in the pixels, since MediaRecorder's WebM has no
	 * alpha channel of its own. Default. Set false to get the flat card instead.
	 */
	alphaMatte?: boolean;
	/** Only a re-bake of an older clip names it: that clip's own framing. */
	framing?: PresenterFraming;
	/** 0..1 through the bake, which is the long part of adding a presenter. */
	onProgress?: (frac: number) => void;
	signal?: AbortSignal;
}

export interface BakeAvatarResult {
	blob: Blob;
	/** Set when the blob's transparency is packed and needs unpacking to decode. */
	alphaPacking?: typeof ALPHA_MATTE_PACKING;
}

/**
 * Bake the avatar to a WebM (video-only), keeping its transparency by packing the
 * alpha into the frame — the encoder has no alpha channel to put it in. Falls
 * back to compositing onto `background` when packing is unavailable. Returns null
 * when WebGL / MediaRecorder / the GLB is unavailable so the caller can fall back.
 */
export async function bakeAvatarVideo(
	opts: BakeAvatarOptions,
): Promise<BakeAvatarResult | null> {
	const width = opts.width ?? 512;
	const height = opts.height ?? 512;
	const fps = opts.fps ?? 24;
	const mime = pickBakeMimeType();
	if (!mime || typeof document === "undefined") return null;

	let renderer: AvatarLayerRenderer | null = null;
	try {
		renderer = new AvatarLayerRenderer(width, height);
		const ok = await renderer.loadAvatar(opts.glbUrl, opts.framing);
		if (!ok) {
			console.warn("[avatar] bake: loadAvatar returned false");
			renderer.dispose();
			return null;
		}

		// The WebGL canvas has alpha; the encoder does not. Pack the alpha into the
		// recorded frames so the avatar can sit over the footage instead of on a
		// rectangle. `alphaMatte: false` (or no 2D context) falls back to the card.
		const wantMatte = opts.alphaMatte !== false;
		const packer = wantMatte ? createMattePacker(width, height) : null;
		const useCard =
			!packer && typeof opts.background === "string" && opts.background.length > 0;
		let stageCtx: CanvasRenderingContext2D | null = null;
		let captureSource: HTMLCanvasElement = packer?.canvas ?? renderer.canvas;
		if (useCard) {
			const stage = document.createElement("canvas");
			stage.width = width;
			stage.height = height;
			stageCtx = stage.getContext("2d");
			if (stageCtx) captureSource = stage;
		}
		const paintStage = () => {
			if (!renderer) return;
			if (packer) {
				packer.pack(renderer.canvas);
				return;
			}
			if (!stageCtx) return;
			stageCtx.globalAlpha = 1;
			stageCtx.fillStyle = opts.background as string;
			stageCtx.fillRect(0, 0, width, height);
			stageCtx.drawImage(renderer.canvas, 0, 0);
		};

		// Do an initial render to prime the pipeline.
		renderer.render();
		paintStage();

		console.log("[avatar] bake started:", { fps, duration: opts.duration, mime });

		// Verify alpha is working: read a corner pixel (should be transparent).
		try {
			const testCanvas = document.createElement("canvas");
			testCanvas.width = 4;
			testCanvas.height = 4;
			const testCtx = testCanvas.getContext("2d");
			if (testCtx) {
				testCtx.drawImage(renderer.canvas, 0, 0, 4, 4);
				const px = testCtx.getImageData(0, 0, 1, 1).data;
				console.log("[avatar] bake alpha check — corner pixel:", Array.from(px),
					px[3] === 0 ? "(transparent ✓)" : `(alpha=${px[3]} — may have background)`);
			}
		} catch { /* non-critical diagnostic */ }

		const blob = await recordCanvasBake({
			canvas: captureSource,
			fps,
			durationSec: opts.duration,
			mimeType: mime,
			drawFrame: (t) => {
				if (!renderer) return;
				renderer.blendToViseme(visemeAtTime(opts.visemes, t), 0.5);
				renderer.render();
				paintStage();
			},
			onProgress: opts.onProgress,
			signal: opts.signal,
		});
		console.log("[avatar] bake finished:", {
			blobSize: blob?.size ?? 0,
			alpha: packer ? ALPHA_MATTE_PACKING : "card",
		});
		renderer.dispose();
		renderer = null;
		packer?.dispose();
		if (!blob) return null;
		return packer
			? { blob, alphaPacking: ALPHA_MATTE_PACKING }
			: { blob };
	} catch (err) {
		console.warn("[avatar] bake failed:", err);
		if (renderer) renderer.dispose();
		return null;
	}
}

// ─── Position mapping ─────────────────────────────────────────────────────────

export interface AvatarPlacement {
	/** Center, normalized 0..1. */
	position: { x: number; y: number };
	size: number;
}

export function avatarPlacement(settings: VideoTemplateSettings): AvatarPlacement {
	const size = settings.avatarSize ?? 0.3;
	switch (settings.avatarPosition) {
		case "center":
			return { position: { x: 0.5, y: 0.55 }, size: Math.max(size, 0.5) };
		case "side":
			return { position: { x: 0.78, y: 0.6 }, size: Math.max(size, 0.4) };
		case "full":
			return { position: { x: 0.5, y: 0.5 }, size: 1 };
		case "corner":
		default:
			return { position: { x: 0.82, y: 0.78 }, size };
	}
}

// ─── High-level: speech + bake + AvatarExt ────────────────────────────────────

export interface PrepareAvatarResult {
	speech: HeadTTSResult;
	videoBlob: Blob | null;
	videoUrl: string | null;
	audioUrl: string | null;
	/** The resolved GLB/VRM, needed by an in-scene presenter that never bakes. */
	avatarUrl: string;
	ext: AvatarExt & FramedPresenter;
	/** Set when the baked video's transparency is packed into its pixels. */
	alphaPacking?: typeof ALPHA_MATTE_PACKING;
}

/**
 * Generate narration + visemes, bake the avatar overlay, and upload both the
 * baked video and the narration audio. Returns the assets + the AvatarExt to
 * persist. The caller inserts the clips into the timeline (so this stays
 * timeline-agnostic and reusable by the deck build + the clip-pipeline hook).
 */
export async function prepareAvatar(args: {
	narration: string;
	/** Spoken text when it differs from `narration`. The stored script stays the original. */
	spoken?: string;
	translation?: string;
	settings: VideoTemplateSettings;
	context: MediaEditorContext;
	width?: number;
	height?: number;
	fps?: number;
	/** Opaque card color painted behind the presenter in the exported WebM. */
	background?: string;
	/** Feature D: bring-your-own-voice — drive lip-sync from uploaded audio. */
	byoVoiceAudio?: Blob;
	/**
	 * Skip the WebM bake and return only the speech + the model URL. Used by an
	 * in-scene presenter, where the same avatar is rendered live inside the 3D
	 * scene every frame — baking it to a flat video and laying that over the
	 * scene would put a second, differently-lit copy of the character on screen.
	 */
	skipBake?: boolean;
	onProgress?: PresenterProgress;
	signal?: AbortSignal;
}): Promise<PrepareAvatarResult | null> {
	const avatarUrl = await resolveAvatarUrl(args.settings);
	console.log("[avatar] resolved avatar URL:", avatarUrl);
	if (!avatarUrl) return null;

	let byoTimings: Array<{ text: string; start: number; end: number }> | undefined;
	if (args.byoVoiceAudio) {
		const { deriveWordTimingsFromAudio } = await import("../speech/headtts-bridge");
		byoTimings = (await deriveWordTimingsFromAudio(args.byoVoiceAudio)) ?? undefined;
	}

	console.log("[avatar] generating speech with visemes…");
	args.onProgress?.("voice", 0);
	const speech = await generateSpeechWithVisemes(args.spoken?.trim() || args.narration, {
		voiceId: args.settings.avatarVoiceId || args.settings.voiceId,
		speed: args.settings.speechSpeed,
		exaggeration: args.settings.voiceExaggeration,
		...(byoTimings && args.byoVoiceAudio
			? { wordTimings: byoTimings, audioBlob: args.byoVoiceAudio }
			: {}),
	});
	console.log("[avatar] speech generated:", { duration: speech.duration, wordCount: speech.words.length, visemeCount: speech.visemes.length });
	args.onProgress?.("voice", 1);

	// Feature I: defer the heavy avatar bake to idle time so it doesn't block
	// interactive generation (runs immediately when the tab is hidden).
	const { scheduleIdleBake } = await import("./idle-bakes");
	const bake = args.skipBake
		? null
		: await (async () => {
				console.log("[avatar] starting video bake…");
				return scheduleIdleBake(
					() =>
						bakeAvatarVideo({
							glbUrl: avatarUrl,
							visemes: speech.visemes,
							duration: speech.duration || 3,
							width: args.width,
							height: args.height,
							fps: args.fps,
							background: args.background,
							onProgress: (frac) => args.onProgress?.("bake", frac),
							signal: args.signal,
						}),
					{ immediateIfHidden: true },
				);
			})();
	const videoBlob = bake?.blob ?? null;
	const alphaPacking = bake?.alphaPacking;
	args.onProgress?.("upload", 0);
	console.log("[avatar] bake result:", videoBlob ? `${videoBlob.size} bytes` : "null");

	let videoUrl: string | null = null;
	if (videoBlob) {
		try {
			videoUrl = await uploadMediaBlob({
				blob: videoBlob,
				filename: "avatar-overlay.webm",
				contentType: "video/webm",
				templateId: "video-template-asset",
				context: args.context,
			});
		} catch (err) {
			console.warn("[avatar] overlay upload failed:", err);
		}
	}

	let audioUrl: string | null = null;
	try {
		audioUrl = await uploadMediaBlob({
			blob: speech.audioBlob,
			filename: "avatar-narration.wav",
			contentType: speech.audioBlob.type || "audio/wav",
			templateId: "video-template-asset",
			context: args.context,
		});
	} catch (err) {
		console.warn("[avatar] narration upload failed:", err);
	}
	args.onProgress?.("upload", 1);

	const ext: AvatarExt & FramedPresenter = {
		source: args.settings.avatarSource === "custom" ? "custom" : "preset",
		presetId: args.settings.avatarPresetId,
		customGlbUrl: args.settings.avatarCustomGlbUrl,
		voiceId: args.settings.avatarVoiceId || args.settings.voiceId,
		exaggeration: args.settings.voiceExaggeration,
		position: args.settings.avatarPosition,
		size: args.settings.avatarSize,
		// Only meaningful when the bake had to fall back to a flat card; a packed
		// bake is genuinely transparent and has no background of its own.
		background: alphaPacking ? undefined : args.background,
		alphaPacking,
		framing: "head",
		visemes: speech.visemes,
		script: args.narration,
		...(args.translation?.trim() ? { translation: args.translation.trim() } : {}),
		wordTimings: speech.words.map((w, i) => ({
			text: w,
			start: speech.wtimes[i] ?? 0,
			end: (speech.wtimes[i] ?? 0) + (speech.wdurations[i] ?? 0),
		})),
	};

	return { speech, videoBlob, videoUrl, audioUrl, avatarUrl, ext, alphaPacking };
}
