/**
 * video-template/build-slides-into-editor.ts — Compose a planned deck into the
 * OpenReel timeline as live, editable, animatable elements.
 *
 * Each slide is built from real timeline elements (NOT a baked image):
 *   - a shared gradient background image element (one reusable plate, no text),
 *   - an optional slide image clip,
 *   - a heading + body TitleEngine text clip with an entrance animation,
 *   - optional TTS narration on an audio track (drives slide duration),
 *   - optional karaoke captions (Whisper STT) as subtitles.
 *
 * Generated assets (background + narration audio) are uploaded and their
 * `originalUrl` recorded so the saved template re-opens in the editor and can be
 * regenerated from the Review column. Text stays editable; its entrance
 * animation is applied via the standard text-animation presets.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { waitForEditorReady } from "../editor/automation";
import {
	ensureTTSLoaded,
	generateTTS,
	ensureSTTLoaded,
	generateSTT,
} from "../editor/service-bridge";
import { uploadMediaBlob } from "../editor/export-bridge";
import {
	groupWordsIntoSubtitles,
	buildCaptionStyleFromSettings,
	DEFAULT_SUBTITLE_SETTINGS,
	type SubtitleSettings,
	type SubtitleWordInput,
} from "../caption/subtitle-builder";
import { buildThemeBackgroundSvg } from "./background-image";
import {
	resolveSlideLayout,
	detectImageTextRegions,
	fitTextToZone,
	placeInZone,
	type FitTextStyle,
} from "./layout-engine";
import type { LayoutZoneRect } from "./types";
import { generateSvg } from "./svg-generator";
import { resolveHandOverlay, buildFrontierSampler, type HandOverlay } from "./whiteboard";
import type {
	PlannedSlide,
	PresenterProgress,
	ResolvedTheme,
	VideoTemplateSettings,
} from "./types";
import type { DeckSlideSpec, DeckSpecExt } from "../editor/extensions";
import { mergeExtensionBlocksIntoProject } from "../editor/ext-sync";
import type { TextStyle, TextAnimationPreset } from "@actioneditor/core";

type ProjectStore = typeof import("@/packages/actioneditor-editor/stores/project-store");

async function getStore(): Promise<ProjectStore["useProjectStore"]> {
	const mod = await import("@/packages/actioneditor-editor/stores/project-store");
	return mod.useProjectStore;
}

// ─── Low-level store helpers ─────────────────────────────────────────────────

async function addTrackAndGet(
	store: ProjectStore["useProjectStore"],
	type: "image" | "audio" | "text" | "graphics" | "video" | "presenter" | "captions",
	position?: number,
): Promise<string> {
	const before = new Set(store.getState().project.timeline.tracks.map((t) => t.id));
	const res = await store.getState().addTrack(type, position);
	if (!res.success) throw new Error(`Failed to add ${type} track`);
	const created = store.getState().project.timeline.tracks.find((t) => !before.has(t.id));
	if (!created) throw new Error(`Could not locate new ${type} track`);
	return created.id;
}

async function importAndGetMediaId(
	store: ProjectStore["useProjectStore"],
	file: File,
): Promise<string> {
	const before = new Set(store.getState().project.mediaLibrary.items.map((m) => m.id));
	const res = await store.getState().importMedia(file);
	if (!res.success) throw new Error(`Failed to import media: ${res.error?.message ?? "unknown"}`);
	const items = store.getState().project.mediaLibrary.items;
	const created = items.find((m) => !before.has(m.id)) ?? items[items.length - 1];
	if (!created) throw new Error("Media item not found after import");
	return created.id;
}

async function addClipAndGet(
	store: ProjectStore["useProjectStore"],
	trackId: string,
	mediaId: string,
	startTime: number,
): Promise<string> {
	const t0 = store.getState().project.timeline.tracks.find((t) => t.id === trackId);
	const before = new Set((t0?.clips ?? []).map((c) => c.id));
	const res = await store.getState().addClip(trackId, mediaId, startTime);
	if (!res.success) throw new Error(`Failed to add clip: ${res.error?.message ?? "unknown"}`);
	const t1 = store.getState().project.timeline.tracks.find((t) => t.id === trackId);
	const created = (t1?.clips ?? []).find((c) => !before.has(c.id));
	if (!created) throw new Error("Clip not found after add");
	return created.id;
}

/** Patch a media/audio clip's start + duration directly (images default to 5s). */
function setClipTiming(
	store: ProjectStore["useProjectStore"],
	clipId: string,
	startTime: number,
	duration: number,
): void {
	const project = store.getState().project;
	const tracks = project.timeline.tracks.map((t) => ({
		...t,
		clips: t.clips.map((c) =>
			c.id === clipId ? { ...c, startTime, duration, inPoint: 0, outPoint: duration } : c,
		),
	}));
	store.setState({ project: { ...project, timeline: { ...project.timeline, tracks } } });
}

/** Record originalUrl on a media item so it survives saveProjectAsTemplate. */
function setMediaOriginalUrl(
	store: ProjectStore["useProjectStore"],
	mediaId: string,
	url: string,
): void {
	const project = store.getState().project;
	const items = project.mediaLibrary.items.map((m) =>
		m.id === mediaId ? { ...m, originalUrl: url } : m,
	);
	store.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items } } });
}

/**
 * Record that this media carries its transparency in its pixels, so every decode
 * path unpacks it instead of drawing the matte as if it were picture.
 */
function setMediaAlphaPacking(
	store: ProjectStore["useProjectStore"],
	mediaId: string,
	packing: "vertical-matte",
): void {
	const project = store.getState().project;
	const items = project.mediaLibrary.items.map((m) =>
		m.id === mediaId ? { ...m, alphaPacking: packing } : m,
	);
	store.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items } } });
}

function setTimelineDuration(store: ProjectStore["useProjectStore"], duration: number): void {
	const project = store.getState().project;
	store.setState({ project: { ...project, timeline: { ...project.timeline, duration } } });
}

function evenlyDistributeWords(text: string, duration: number): SubtitleWordInput[] {
	const words = text.split(/\s+/).filter(Boolean);
	if (words.length === 0) return [];
	const per = duration / words.length;
	return words.map((w, i) => ({ text: w, start: i * per, end: (i + 1) * per }));
}

function extFromMime(mime: string): string {
	if (mime.includes("png")) return "png";
	if (mime.includes("webp")) return "webp";
	if (mime.includes("gif")) return "gif";
	if (mime.includes("svg")) return "svg";
	return "jpg";
}

/**
 * Rasterize SVG markup to a TRANSPARENT PNG (blob + data URL) via an offscreen
 * canvas. Whiteboard hand/pen overlays ship as vector SVGs (transparent by
 * construction); the export image pipeline draws media through
 * `createImageBitmap`, which is unreliable on SVG blobs, so we bake a clean
 * alpha PNG here instead. The returned data URL is used as the media
 * `originalUrl` so the overlay round-trips through save/reload without
 * depending on the raster loader understanding SVG. Assets are square, so a
 * square target keeps proportions; the frontier sampler + tipOffset are
 * normalized and unaffected by the raster size.
 */
async function rasterizeSvgToPng(
	svgText: string,
	size: number,
): Promise<{ blob: Blob; dataUrl: string } | null> {
	if (typeof document === "undefined") return null;
	const svgBlob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
	const url = URL.createObjectURL(svgBlob);
	try {
		const img = new Image();
		img.decoding = "async";
		await new Promise<void>((resolve, reject) => {
			img.onload = () => resolve();
			img.onerror = () => reject(new Error("SVG image load failed"));
			img.src = url;
		});
		const canvas = document.createElement("canvas");
		canvas.width = size;
		canvas.height = size;
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;
		ctx.clearRect(0, 0, size, size);
		ctx.drawImage(img, 0, 0, size, size);
		const dataUrl = canvas.toDataURL("image/png");
		const blob = await new Promise<Blob | null>((resolve) =>
			canvas.toBlob((b) => resolve(b), "image/png"),
		);
		if (!blob) return null;
		return { blob, dataUrl };
	} catch {
		return null;
	} finally {
		URL.revokeObjectURL(url);
	}
}

// ─── SVG illustration insertion (Feature 2) ──────────────────────────────────

interface InsertSvgArgs {
	slide: PlannedSlide;
	zone: { x: number; y: number; w: number; h: number };
	theme: ResolvedTheme;
	settings: VideoTemplateSettings;
	trackId: string;
	startTime: number;
	duration: number;
	width: number;
	height: number;
	hand?: { trackId: string; overlay: HandOverlay; context: MediaEditorContext };
	/** Whether the whiteboard draw + overlay treatment applies to this slide. */
	whiteboard: boolean;
}

/**
 * Generate an AI SVG for the slide concept and insert it as a live graphics clip
 * fit into its reserved layout zone, then persist it to `_shotstack.svgClipData`
 * (mirroring the background-SVG path) so it round-trips on reload/regenerate.
 * When whiteboard mode is on, a `draw` entrance animation is applied; otherwise
 * a gentle `fade`.
 */
async function insertSlideSvg(
	store: ProjectStore["useProjectStore"],
	args: InsertSvgArgs,
): Promise<string | null> {
	const { slide, zone, theme, settings, trackId, startTime, duration, width, height } = args;
	const strokeOnly = args.whiteboard;
	const svgMarkup = await generateSvg({
		concept: slide.svgConcept || `${slide.heading} icon`,
		settings,
		theme,
		strokeOnly,
	});

	const svgClip = store.getState().importSVG(svgMarkup, trackId, startTime, duration);
	if (!svgClip) return null;

	// Parse the viewBox to compute fit; default to a 100×100 square.
	const vb = parseViewBox(svgMarkup);
	const aspect = vb.h > 0 ? vb.w / vb.h : 1;
	const placed = placeInZone(zone, aspect, { width, height });
	const zoneCenterX = zone.x + zone.w / 2;
	const zoneCenterY = zone.y + zone.h / 2;
	const scaleX = placed.width / vb.w;
	const scaleY = placed.height / vb.h;

	store.getState().updateSVGClip(svgClip.id, {
		transform: {
			...svgClip.transform,
			position: { x: zoneCenterX, y: zoneCenterY },
			scale: { x: scaleX, y: scaleY },
		},
		entryAnimation: args.whiteboard
			? { type: "draw", duration: Math.max(1, settings.whiteboardDrawSeconds || 4), easing: "linear" }
			: { type: "fade", duration: 0.6, easing: "ease-out" },
	});

	// Persist to svgClipData so saveProjectAsTemplate emits it + reload/regenerate.
	const project = store.getState().project as unknown as Record<string, unknown>;
	const shot = (project._shotstack ?? {}) as Record<string, unknown>;
	const svgClipData = (shot.svgClipData ?? {}) as Record<string, unknown>;
	svgClipData[svgClip.id] = {
		svgSrc: svgMarkup,
		startTime,
		duration,
		trackId,
		position: { x: zoneCenterX - 0.5, y: zoneCenterY - 0.5 },
		positionAnchor: "center",
		scale: 1,
		opacity: 1,
		clipWidth: placed.width,
		clipHeight: placed.height,
		canvasWidth: width,
		canvasHeight: height,
		originalAsset: { type: "svg", src: svgMarkup },
		originalClip: { width: vb.w, height: vb.h },
	};
	shot.svgClipData = svgClipData;
	store.setState({ project: { ...project, _shotstack: shot } as never });

	// Whiteboard: add a hand/pen overlay that follows the active stroke frontier.
	if (args.hand && args.whiteboard) {
		try {
			await insertHandOverlay(store, {
				hand: args.hand,
				svgMarkup,
				viewBox: vb,
				zoneCenterX,
				zoneCenterY,
				scaleX,
				scaleY,
				startTime,
				drawSeconds: Math.max(1, settings.whiteboardDrawSeconds || 4),
				width,
				height,
			});
		} catch (err) {
			console.warn("[video-template] Hand overlay failed:", err);
		}
	}

	return svgClip.id;
}

export interface InsertHandArgs {
	hand: { trackId: string; overlay: HandOverlay; context?: MediaEditorContext };
	svgMarkup: string;
	viewBox: { w: number; h: number; minX: number; minY: number };
	zoneCenterX: number;
	zoneCenterY: number;
	scaleX: number;
	scaleY: number;
	startTime: number;
	drawSeconds: number;
	width: number;
	height: number;
}

/**
 * Add the hand/pen overlay image clip and keyframe its position along the SVG
 * draw frontier so it appears to draw the strokes, then hide it once drawing
 * completes. Position keyframes use the video engine's `position.x`/`position.y`
 * properties (center-relative project pixels).
 */
export async function insertHandOverlay(
	store: ProjectStore["useProjectStore"],
	args: InsertHandArgs,
): Promise<void> {
	const { hand, svgMarkup, viewBox, zoneCenterX, zoneCenterY, scaleX, scaleY, startTime, drawSeconds, width, height } = args;
	if (!hand.overlay.file) return;

	const sampler = buildFrontierSampler(svgMarkup);

	// Fetch the overlay asset. Vector SVGs (the current assets) are rasterized
	// to a transparent PNG so the image pipeline composites clean alpha (no
	// backing box); the PNG data URL becomes the media originalUrl so it
	// round-trips. Legacy raster assets pass through unchanged.
	const res = await fetch(hand.overlay.file, { credentials: "omit", cache: "no-cache" });
	if (!res.ok) return;
	const rawBlob = await res.blob();
	const isSvg =
		/\.svg(?:$|\?)/i.test(hand.overlay.file) || rawBlob.type.includes("svg");
	let pngBlob = rawBlob;
	let originalUrl = hand.overlay.file;
	if (isSvg) {
		const raster = await rasterizeSvgToPng(await rawBlob.text(), 320);
		if (!raster) return;
		pngBlob = raster.blob;
		originalUrl = raster.dataUrl;
	}
	const file = new File([pngBlob], `hand-${hand.overlay.id}.png`, {
		type: "image/png",
	});
	const mediaId = await importAndGetMediaId(store, file);
	setMediaOriginalUrl(store, mediaId, originalUrl);
	const handClipId = await addClipAndGet(store, hand.trackId, mediaId, startTime);
	setClipTiming(store, handClipId, startTime, drawSeconds);

	const vbCx = viewBox.minX + viewBox.w / 2;
	const vbCy = viewBox.minY + viewBox.h / 2;
	const tip = hand.overlay.tipOffset ?? { x: 0.15, y: 0.05 };
	// Nudge the hand body away from the tip so the pen tip sits on the stroke.
	const nudgeX = (0.5 - tip.x) * Math.min(width, height) * 0.18;
	const nudgeY = (0.5 - tip.y) * Math.min(width, height) * 0.18;

	const toClipPos = (pt: { x: number; y: number }) => ({
		x: (zoneCenterX - 0.5) * width + (pt.x - vbCx) * scaleX + nudgeX,
		y: (zoneCenterY - 0.5) * height + (pt.y - vbCy) * scaleY + nudgeY,
	});

	if (sampler) {
		const STEPS = 24;
		const keyframes: Array<{ id: string; time: number; property: string; value: number; easing: string }> = [];
		for (let s = 0; s <= STEPS; s++) {
			const p = s / STEPS;
			const pos = toClipPos(sampler(p));
			const t = p * drawSeconds;
			keyframes.push({ id: `kf-hx-${s}`, time: t, property: "position.x", value: pos.x, easing: "linear" });
			keyframes.push({ id: `kf-hy-${s}`, time: t, property: "position.y", value: pos.y, easing: "linear" });
		}
		// Hide the hand right after drawing completes.
		keyframes.push({ id: "kf-op-0", time: Math.max(0, drawSeconds - 0.15), property: "opacity", value: 1, easing: "linear" });
		keyframes.push({ id: "kf-op-1", time: drawSeconds, property: "opacity", value: 0, easing: "linear" });

		// Patch the clip's keyframes + initial transform directly.
		const project = store.getState().project;
		const startPos = toClipPos(sampler(0));
		const tracks = project.timeline.tracks.map((tr) => ({
			...tr,
			clips: tr.clips.map((c) =>
				c.id === handClipId
					? {
							...c,
							keyframes: keyframes as never,
							transform: {
								...c.transform,
								position: { x: startPos.x, y: startPos.y },
								scale: { x: 0.18, y: 0.18 },
								opacity: 1,
							},
					  }
					: c,
			),
		}));
		store.setState({ project: { ...project, timeline: { ...project.timeline, tracks } } });
	} else {
		// No geometry — park the hand at the zone center and fade after drawing.
		store.getState().updateClipTransform(handClipId, {
			position: { x: (zoneCenterX - 0.5) * width, y: (zoneCenterY - 0.5) * height },
			scale: { x: 0.18, y: 0.18 },
			opacity: 1,
		});
	}
}

// ─── AI presenter overlay (Feature 4 / 4b) ───────────────────────────────────

export interface PresenterOverlayArgs {
	slides: PlannedSlide[];
	theme: ResolvedTheme;
	settings: VideoTemplateSettings;
	width: number;
	height: number;
	deckDuration: number;
	context: MediaEditorContext;
	/**
	 * Opaque card color painted behind the presenter in the baked WebM. The bake
	 * loses its alpha channel (MediaRecorder), so a transparent presenter renders
	 * as a black box; painting the project/theme background makes it read as an
	 * intentional picture-in-picture. Defaults to the deck theme background.
	 */
	background?: string;
	/** Stage-by-stage progress, so a caller's bar moves while the bake runs. */
	onProgress?: PresenterProgress;
	signal?: AbortSignal;
	/** Spoken text when the script language differs from the Kokoro voice. */
	translation?: string;
}

/**
 * Bake an AI avatar (Feature 4) or talking object (Feature 4b) that narrates the
 * deck and insert it as an overlay video clip positioned per
 * `avatarPosition`/`avatarSize`. The baked WebM is video-only, so it layers over
 * the existing per-slide narration without doubling audio. Talking-object mode
 * takes precedence when both are enabled. The compact viseme timeline + presenter
 * params persist via the `avatars` / `talkingObjects` block in `__OPENREEL_EXT__`
 * so the editor can rebuild the live layer and regeneration can re-bake.
 */
export async function addPresenterOverlay(
	store: ProjectStore["useProjectStore"],
	args: PresenterOverlayArgs,
): Promise<void> {
	const { slides, theme, settings, width, height, deckDuration, context, onProgress, signal } =
		args;

	// Narrate the full deck; fall back to the headings when narration is absent.
	const script =
		slides
			.map((s) => s.narration?.trim())
			.filter(Boolean)
			.join("  ") ||
		slides
			.map((s) => s.heading?.trim())
			.filter(Boolean)
			.join("  ");
	if (!script) {
		console.warn("[addPresenterOverlay] no script text, aborting");
		throw new Error("No script text found. Please enter text for the presenter to speak.");
	}
	const spoken = args.translation?.trim() || script;
	const translation = spoken === script ? undefined : spoken;

	console.log("[addPresenterOverlay] starting:", { scriptLen: script.length, isTalkingObject: !!settings.talkingObjectEnabled, bakeDim: Math.min(512, Math.max(width, height)) });

	// Square bake keeps the presenter crisp regardless of canvas aspect.
	const bakeDim = Math.min(512, Math.max(width, height));
	const isTalkingObject = !!settings.talkingObjectEnabled;
	// Fallback card, used only if the bake cannot pack its alpha into the frames.
	const presenterBg = args.background ?? theme.background ?? "#0b0b12";

	let videoUrl: string | null = null;
	let videoBlob: Blob | null = null;
	let speechDuration = deckDuration;
	let avatarsBlock: Record<string, unknown> | null = null;
	let talkingObjectsBlock: Record<string, unknown> | null = null;
	let speechResult: { audioBlob: Blob; words: string[]; wtimes: number[]; wdurations: number[] } | null = null;
	let audioUrl: string | null = null;
	let alphaPacking: "vertical-matte" | undefined;

	// A 2.5D talking object is a flat puppet with no body to stand anywhere, so
	// the in-scene request only means something for a real 3D avatar.
	const inScene = settings.presenterPlacement === "in-scene" && !isTalkingObject;

	if (inScene) {
		const { prepareAvatar } = await import("./avatar");
		const res = await prepareAvatar({
			narration: script,
			spoken,
			translation,
			settings,
			context,
			skipBake: true,
			onProgress,
			signal,
		});
		if (!res) {
			throw new Error(
				"Avatar preparation failed. No avatar GLB found — check that /avatars/manifest.json exists and contains entries, or set a custom GLB URL.",
			);
		}

		const start = Math.max(0, settings.presenterStart ?? 0);
		const speechDuration = Math.max(1, res.speech.duration || deckDuration);
		const objectClipId = await placeAvatarInScene(store, {
			avatarUrl: res.avatarUrl,
			sceneId: settings.presenterSceneId,
			existingClipId: settings.presenterObjectClipId,
			start,
			speechDuration,
			visemes: res.speech.visemes,
		});

		await insertPresenterNarration(store, {
			speech: res.speech,
			audioUrl: res.audioUrl,
			duration: speechDuration,
			start,
		});

		persistPresenterExt(store, objectClipId, {
			avatars: res.ext as unknown as Record<string, unknown>,
		});
		return;
	}

	if (isTalkingObject) {
		const { prepareTalkingObject } = await import("./talking-object");
		const res = await prepareTalkingObject({
			narration: script,
			spoken,
			translation,
			settings,
			theme,
			context,
			width: bakeDim,
			height: bakeDim,
			background: presenterBg,
			onProgress,
			signal,
		});
		if (!res) throw new Error("Talking object preparation failed. Check that character assets are available.");
		videoUrl = res.videoUrl;
		videoBlob = res.videoBlob;
		speechDuration = res.speech.duration || deckDuration;
		talkingObjectsBlock = res.ext as unknown as Record<string, unknown>;
		speechResult = res.speech;
		audioUrl = res.audioUrl;
		alphaPacking = res.alphaPacking;
	} else {
		const { prepareAvatar } = await import("./avatar");
		const res = await prepareAvatar({
			narration: script,
			spoken,
			translation,
			settings,
			context,
			width: bakeDim,
			height: bakeDim,
			background: presenterBg,
			onProgress,
			signal,
		});
		if (!res) throw new Error("Avatar preparation failed. No avatar GLB found — check that /avatars/manifest.json exists and contains entries, or set a custom GLB URL.");
		videoUrl = res.videoUrl;
		videoBlob = res.videoBlob;
		speechDuration = res.speech.duration || deckDuration;
		avatarsBlock = res.ext as unknown as Record<string, unknown>;
		speechResult = res.speech;
		audioUrl = res.audioUrl;
		alphaPacking = res.alphaPacking;
	}

	if (!videoBlob && !videoUrl) throw new Error("Presenter video bake produced no output. MediaRecorder may be unavailable in this browser.");

	// Import the baked overlay (prefer the hosted URL so it reloads later).
	let mediaId: string;
	if (videoBlob) {
		const file = new File([videoBlob], "presenter-overlay.webm", {
			type: videoBlob.type || "video/webm",
		});
		mediaId = await importAndGetMediaId(store, file);
		if (videoUrl) setMediaOriginalUrl(store, mediaId, videoUrl);
	} else {
		const res = await fetch(videoUrl as string, { credentials: "omit" });
		if (!res.ok) throw new Error(`Failed to fetch presenter video from URL: ${res.status}`);
		const blob = await res.blob();
		const file = new File([blob], "presenter-overlay.webm", {
			type: blob.type || "video/webm",
		});
		mediaId = await importAndGetMediaId(store, file);
		setMediaOriginalUrl(store, mediaId, videoUrl as string);
	}

	// The baked file is twice as tall as the presenter, carrying its alpha in the
	// lower half. Without this flag every decoder draws that matte as picture.
	if (alphaPacking) setMediaAlphaPacking(store, mediaId, alphaPacking);

	// Insert presenter track at position 0 (top) so it renders in front of
	// the background and slide content.
	//
	// `presenterStart` is what keeps a re-generate in place. The inspector
	// replaces the clip rather than editing it, so a bake that always landed at
	// zero would drag the presenter back to the top of the timeline every time
	// its script or character changed.
	const start = Math.max(0, settings.presenterStart ?? 0);
	const videoTrackId = await addTrackAndGet(store, "presenter", 0);
	const clipId = await addClipAndGet(store, videoTrackId, mediaId, start);
	const overlayDuration = Math.min(deckDuration, Math.max(1, speechDuration));
	setClipTiming(store, clipId, start, overlayDuration);

	// Position + size per the shared avatar placement mapping.
	const { avatarPlacement } = await import("./avatar");
	const place = avatarPlacement(settings);
	const scale = Math.max(0.1, Math.min(1, place.size));
	store.getState().updateClipTransform(clipId, {
		position: {
			x: (place.position.x - 0.5) * width,
			y: (place.position.y - 0.5) * height,
		},
		scale: { x: scale, y: scale },
		opacity: 1,
	});

	await insertPresenterNarration(store, {
		speech: speechResult,
		audioUrl,
		duration: overlayDuration,
		start,
	});

	persistPresenterExt(store, clipId, {
		...(talkingObjectsBlock ? { talkingObjects: talkingObjectsBlock } : {}),
		...(avatarsBlock ? { avatars: avatarsBlock } : {}),
	});
}

/**
 * Drops a rigged avatar into a 3D scene instead of baking it to a video.
 *
 * The scene renders it live every frame with the world's own camera and lights,
 * and the viseme timeline rides along on the clip — so the mouth is driven by
 * the same speech data an overlay bake would have burned into pixels, but the
 * character can be moved, turned and framed after the fact.
 */
async function placeAvatarInScene(
	store: ProjectStore["useProjectStore"],
	opts: {
		avatarUrl: string;
		sceneId?: string;
		/** Give the line to this character instead of adding another one. */
		existingClipId?: string;
		start: number;
		speechDuration: number;
		visemes: ReadonlyArray<{ v: string; t: number; d: number }>;
	},
): Promise<string> {
	const { sceneEngine } = await import("@actioneditor/core");
	const s = () => store.getState();

	const turn = {
		id: `turn-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
		start: opts.start,
		duration: opts.speechDuration,
		visemes: opts.visemes,
	};

	if (opts.existingClipId) {
		const updated = sceneEngine.addSpeechTurn(opts.existingClipId, turn);
		if (!updated) {
			// A model added as kind:"model" is on screen and looks like a valid
			// target, so say which of the two things went wrong.
			const existing = sceneEngine.getObjectClip(opts.existingClipId);
			throw new Error(
				existing
					? `3D object "${opts.existingClipId}" was added as kind:"${existing.source.kind}" and cannot speak. Re-add it with kind:"avatar" to give it a voice.`
					: `No in-scene presenter "${opts.existingClipId}" to give this line to.`,
			);
		}
		store.setState({ project: { ...s().project, modifiedAt: Date.now() } });
		return updated.id;
	}

	let scene = opts.sceneId
		? sceneEngine.getSceneClip(opts.sceneId)
		: sceneEngine.getAllSceneClips()[0];
	if (!scene) {
		const created = await s().addScene3DTrack();
		if (!created) throw new Error("Could not create a 3D scene for the presenter");
		scene = created;
		// Frame a standing person: eye level, a few metres back.
		s().updateSceneClip(scene.id, {
			duration: Math.max(scene.duration, opts.start + opts.speechDuration),
			camera: {
				...scene.camera,
				position: { x: 0, y: 1.6, z: 3 },
				pointOfInterest: { x: 0, y: 1.4, z: 0 },
			},
		});
	}

	const trackResult = await s().addTrack("object3d");
	if (!trackResult.success) throw new Error("Could not create a 3D object track");
	const track = [...s().project.timeline.tracks]
		.reverse()
		.find(
			(t) =>
				t.type === "object3d" &&
				sceneEngine.getObjectClipsForTrack(t.id).length === 0,
		);
	if (!track) throw new Error("Could not locate the new 3D object track");

	const clip = s().createObject3DClip(
		track.id,
		scene.id,
		{
			kind: "avatar",
			url: opts.avatarUrl,
			// This line only. Later lines append their own turns, and the gaps
			// between them are when this character is listening.
			speech: [turn],
		},
		{
			// The character is on screen from the top of the scene, not from
			// their first word — a presenter who pops in to speak and vanishes
			// again is the thing a separate speech span exists to avoid.
			startTime: scene.startTime,
			duration: Math.max(
				scene.duration,
				opts.start + opts.speechDuration - scene.startTime,
			),
			name: "Presenter",
		},
	);
	if (!clip) throw new Error("Could not create the presenter object");
	return clip.id;
}

/** Narration audio plus karaoke captions, shared by both presenter placements. */
async function insertPresenterNarration(
	store: ProjectStore["useProjectStore"],
	opts: {
		speech: {
			audioBlob: Blob;
			words: string[];
			wtimes: number[];
			wdurations: number[];
		} | null;
		audioUrl: string | null;
		duration: number;
		/** Timeline offset, non-zero for the later lines of a dialogue. */
		start?: number;
	},
): Promise<void> {
	const speechResult = opts.speech;
	const audioUrl = opts.audioUrl;
	const overlayDuration = opts.duration;
	const start = opts.start ?? 0;

	// ── Insert narration audio on an audio track ──────────────────────────────
	if (speechResult?.audioBlob) {
		try {
			const audioFile = new File(
				[speechResult.audioBlob],
				"presenter-narration.wav",
				{ type: speechResult.audioBlob.type || "audio/wav" },
			);
			const audioMediaId = await importAndGetMediaId(store, audioFile);
			if (audioUrl) setMediaOriginalUrl(store, audioMediaId, audioUrl);
			const audioTrackId = await addTrackAndGet(store, "audio");
			const audioClipId = await addClipAndGet(
				store,
				audioTrackId,
				audioMediaId,
				start,
			);
			setClipTiming(store, audioClipId, start, overlayDuration);
		} catch (err) {
			console.warn("[video-template] Presenter audio clip insertion failed:", err);
		}
	}

	// ── Auto-generate captions from word timings ─────────────────────────────
	if (speechResult && speechResult.words.length > 0) {
		try {
			// Always create a NEW captions track for presenter captions so they
			// don't overlap with existing deck/narration captions.
			const captionsTrackId = await addTrackAndGet(store, "captions");

			const WORDS_PER_CHUNK = 8;
			const MAX_CHUNK_DURATION = 5;
			// Word times come back relative to the line; captions live on the
			// timeline, so a line that starts at 0:08 has to be shifted there.
			const wordTimings = speechResult.words.map((w, i) => ({
				text: w,
				start: start + (speechResult!.wtimes[i] ?? 0),
				end:
					start +
					(speechResult!.wtimes[i] ?? 0) +
					(speechResult!.wdurations[i] ?? 0),
			}));

			const captionGroupId = `presenter-captions-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
			let chunk: typeof wordTimings = [];
			let chunkStart = 0;

			const allSubs: Array<Record<string, unknown>> = [];
			const flushChunk = () => {
				if (chunk.length === 0) return;
				const text = chunk.map((w) => w.text).join(" ").trim();
				allSubs.push({
					id: `presenter-cap-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
					text,
					startTime: chunk[0].start,
					endTime: chunk[chunk.length - 1].end,
					style: {
						fontFamily: "Arial",
						fontSize: 24,
						color: "#ffffff",
						backgroundColor: "rgba(0, 0, 0, 0.7)",
						position: "bottom" as const,
						wordsPerLine: 4,
						linesToShow: 2,
					},
					words: chunk.map((w) => ({
						text: w.text,
						startTime: w.start,
						endTime: w.end,
					})),
					animationStyle: "word-highlight" as const,
					captionStyle: {
						font: { family: "Arial", size: 24, color: "#ffffff", weight: 700, opacity: 1 },
						active: { font: { color: "#efbf04" }, stroke: { color: "#000000", width: 0 } },
						stroke: { color: "#000000", width: 0, opacity: 1 },
						shadow: { color: "#000000", blur: 4, x: 0, y: 2 },
						background: { color: "#000000", padding: 10, borderRadius: 8, opacity: 0.7 },
						animation: { style: "karaoke" },
						display: { wordsPerLine: 4, lines: 2 },
						align: { vertical: "bottom" },
					},
					captionGroupId,
					// Tag to the dedicated presenter captions track
					trackId: captionsTrackId,
				});
				chunk = [];
			};

			for (const wt of wordTimings) {
				if (chunk.length === 0) chunkStart = wt.start;
				const exceedsWords = chunk.length >= WORDS_PER_CHUNK;
				const exceedsDuration = wt.end - chunkStart > MAX_CHUNK_DURATION;
				const isPunctuation = /[.!?]$/.test(wt.text);

				if ((exceedsWords || exceedsDuration) && chunk.length > 0) {
					flushChunk();
					chunkStart = wt.start;
				}
				chunk.push(wt);
				if (isPunctuation && chunk.length >= 3) flushChunk();
			}
			flushChunk();

			// Add all subtitles; addSubtitle will see that a captions track exists.
			for (const sub of allSubs) {
				store.getState().addSubtitle(sub as never);
			}
		} catch (err) {
			console.warn("[video-template] Presenter caption generation failed:", err);
		}
	}
}

/** Keeps the presenter's settings with its clip so a reload can rebuild it. */
function persistPresenterExt(
	store: ProjectStore["useProjectStore"],
	clipId: string,
	blocks: {
		avatars?: Record<string, unknown>;
		talkingObjects?: Record<string, unknown>;
	},
): void {
	try {
		const project = store.getState().project as never;
		if (blocks.talkingObjects) {
			mergeExtensionBlocksIntoProject(project, {
				talkingObjects: { [clipId]: blocks.talkingObjects } as never,
			});
		} else if (blocks.avatars) {
			mergeExtensionBlocksIntoProject(project, {
				avatars: { [clipId]: blocks.avatars } as never,
			});
		}
		store.setState({ project: { ...store.getState().project } });
	} catch (err) {
		console.warn("[video-template] Presenter ext persist failed:", err);
	}
}

function parseViewBox(svg: string): { w: number; h: number; minX: number; minY: number } {
	const m = svg.match(/viewBox=["']([^"']+)["']/i);
	if (m) {
		const parts = m[1].trim().split(/[\s,]+/).map(Number);
		if (parts.length >= 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
			return { minX: parts[0], minY: parts[1], w: parts[2], h: parts[3] };
		}
	}
	return { minX: 0, minY: 0, w: 100, h: 100 };
}

// ─── Options / result ────────────────────────────────────────────────────────

export interface BuildSlidesOptions {
	slides: PlannedSlide[];
	theme: ResolvedTheme;
	width: number;
	height: number;
	settings: VideoTemplateSettings;
	subtitleSettings?: SubtitleSettings;
	projectName: string;
	/** Topic/prompt the deck was built from (recorded in the durable deckSpec). */
	topic?: string;
	context: MediaEditorContext;
	onProgress?: (info: {
		slideIndex: number;
		totalSlides: number;
		phase: "building" | "narrating";
	}) => void;
	signal?: AbortSignal;
}

export interface BuildSlidesResult {
	totalDuration: number;
	slideCount: number;
	/** Durable slide <-> clip index for the AI chat director (when slides built). */
	deckSpec?: DeckSpecExt;
}

/**
 * Build all slides into a fresh project on the timeline as live elements.
 * Must run while the editor engines are ready (caller holds the generation lock).
 */
export async function buildSlidesIntoEditor(
	opts: BuildSlidesOptions,
): Promise<BuildSlidesResult> {
	const { slides, theme, width, height, settings, projectName, topic, context, onProgress, signal } = opts;

	await waitForEditorReady();
	const store = await getStore();

	store.getState().createNewProject(projectName, {
		width,
		height,
		frameRate: 30,
		sampleRate: 48000,
		channels: 2,
	});

	try {
		const { useEngineStore } = await import("@/packages/actioneditor-editor/stores/engine-store");
		useEngineStore.getState().titleEngine?.clear();
		useEngineStore.getState().getGraphicsEngine?.()?.clearCache();
	} catch {
		/* non-fatal */
	}

	// Tracks (append order → ascending index; lower index renders on top).
	// Top → bottom: heading text, body text, slide image, background (graphics).
	const headingTrackId = await addTrackAndGet(store, "text");
	const bodyTrackId = await addTrackAndGet(store, "text");
	// Hand overlay (renders above the drawn SVG) — only for whiteboard mode.
	let handOverlay: HandOverlay | null = null;
	let handTrackId: string | null = null;
	if (settings.whiteboardEnabled && settings.handOverlayEnabled) {
		handOverlay = await resolveHandOverlay(settings.handStyle);
		if (handOverlay) handTrackId = await addTrackAndGet(store, "image");
	}
	const slideImageTrackId = await addTrackAndGet(store, "image");
	const svgEnabled = !!settings.svgGraphicsEnabled;
	const svgTrackId = svgEnabled ? await addTrackAndGet(store, "graphics") : null;
	const bgTrackId = await addTrackAndGet(store, "graphics");

	const narrationEnabled = settings.narrationEnabled;
	const captionsEnabled = settings.captionsEnabled && narrationEnabled;
	let audioTrackId: string | null = null;
	if (narrationEnabled) {
		try {
			const { isClonedVoiceId } = await import("@/lib/tts/cloned-voice-ids");
			// Chatterbox clones don't need the Kokoro bootstrap.
			if (!isClonedVoiceId(settings.voiceId)) {
				await ensureTTSLoaded();
			}
			audioTrackId = await addTrackAndGet(store, "audio");
		} catch (err) {
			console.warn("[video-template] TTS unavailable; building silent slides:", err);
			audioTrackId = null;
		}
	}

	let sttReady = false;
	if (captionsEnabled) {
		try {
			await ensureSTTLoaded();
			sttReady = true;
		} catch (err) {
			console.warn("[video-template] STT unavailable; captions use estimated timing:", err);
		}
	}

	const captionStyle = buildCaptionStyleFromSettings(
		opts.subtitleSettings ?? { ...DEFAULT_SUBTITLE_SETTINGS, enabled: true },
	);
	const animationStyle = (opts.subtitleSettings ?? DEFAULT_SUBTITLE_SETTINGS).animationStyle || "karaoke";

	const minDim = Math.min(width, height);
	const headingSize = Math.round(minDim * 0.072);
	const bodySize = Math.round(minDim * 0.04);

	// Durable slide -> clip index for the AI chat director (slides are otherwise
	// only implicit time ranges on the timeline).
	const deckSlides: DeckSlideSpec[] = [];

	// Index of the first SVG-bearing slide; used when whiteboard is limited to one.
	const firstSvgIndex = slides.findIndex((s) => svgEnabled && !!s.svgConcept);

	let cursor = 0;
	for (let i = 0; i < slides.length; i++) {
		if (signal?.aborted) break;
		const slide = slides[i];
		let slideImageClipId: string | undefined;
		let slideSvgClipId: string | undefined;
		let slideHeadingClipId: string | undefined;
		let slideBodyClipId: string | undefined;
		let slideAudioClipId: string | undefined;
		const hasImage = !!slide.imageUrl;
		const hasSvg = svgEnabled && !!slide.svgConcept;
		// Feature G: avoid placing headings/SVGs over baked-in text in the image.
		let avoidZones: LayoutZoneRect[] | undefined;
		if (slide.imageUrl) {
			try {
				const regions = await detectImageTextRegions(slide.imageUrl);
				if (regions.length > 0) avoidZones = regions;
			} catch {
				/* non-fatal */
			}
		}
		const { zones } = resolveSlideLayout(slide, { hasImage, hasSvg, avoidZones });

		// 1. Narration first so it can drive slide duration.
		onProgress?.({ slideIndex: i, totalSlides: slides.length, phase: narrationEnabled ? "narrating" : "building" });
		let slideDuration = Math.max(settings.minSlideSeconds, 3);
		let narrationBlob: Blob | null = null;
		let narrationDuration = 0;
		if (audioTrackId && slide.narration.trim()) {
			try {
				const tts = await generateTTS(slide.narration, {
					voiceId: settings.voiceId,
					speed: settings.speechSpeed,
					exaggeration: settings.voiceExaggeration,
				});
				narrationBlob = tts.blob;
				narrationDuration = tts.duration;
				slideDuration = Math.max(settings.minSlideSeconds, narrationDuration + 0.6);
			} catch (err) {
				console.warn(`[video-template] Narration failed for slide ${i + 1}:`, err);
			}
		}

		onProgress?.({ slideIndex: i, totalSlides: slides.length, phase: "building" });

		// 2. Slide image element (content slides) — fit into its layout zone.
		if (slide.imageUrl && zones.image) {
			try {
				const res = await fetch(slide.imageUrl, { credentials: "omit" });
				if (res.ok) {
					const blob = await res.blob();
					const mime = blob.type || "image/jpeg";
					const file = new File([blob], `slide-${i + 1}.${extFromMime(mime)}`, { type: mime });
					const mediaId = await importAndGetMediaId(store, file);
					setMediaOriginalUrl(store, mediaId, slide.imageUrl);
					const imgClipId = await addClipAndGet(store, slideImageTrackId, mediaId, cursor);
					slideImageClipId = imgClipId;
					setClipTiming(store, imgClipId, cursor, slideDuration);
					const zone = zones.image;
					const zoneCenterX = zone.x + zone.w / 2;
					const zoneCenterY = zone.y + zone.h / 2;
					// Image clips scale relative to a canvas-fit base; map the zone
					// height to that base (≈1.29 factor preserves the prior look).
					const imgScale = Math.max(0.1, Math.min(1, zone.h * 1.29));
					store.getState().updateClipTransform(imgClipId, {
						position: { x: (zoneCenterX - 0.5) * width, y: (zoneCenterY - 0.5) * height },
						scale: { x: imgScale, y: imgScale },
						opacity: 1,
					});
				}
			} catch (err) {
				console.warn(`[video-template] Slide image failed for slide ${i + 1}:`, err);
			}
		}

		// 3. AI SVG illustration into its reserved zone (Feature 2 / whiteboard).
		if (hasSvg && zones.svg && svgTrackId) {
			// Whiteboard applies to every SVG slide, or only the first when
			// "Apply to all SVG images" is off.
			const whiteboardForSlide =
				!!settings.whiteboardEnabled &&
				(settings.whiteboardApplyAll !== false || i === firstSvgIndex);
			try {
				slideSvgClipId = (await insertSlideSvg(store, {
					slide,
					zone: zones.svg,
					theme,
					settings,
					trackId: svgTrackId,
					startTime: cursor,
					duration: slideDuration,
					width,
					height,
					whiteboard: whiteboardForSlide,
					hand:
						handTrackId && handOverlay
							? { trackId: handTrackId, overlay: handOverlay, context }
							: undefined,
				})) ?? undefined;
			} catch (err) {
				console.warn(`[video-template] SVG illustration failed for slide ${i + 1}:`, err);
			}
		}

		// 4. Heading + body text elements (editable + animated, autofit to zones).
		const headingFit = fitTextToZone(
			slide.heading,
			{
				fontFamily: theme.headingFont,
				fontWeight: 800,
				lineHeight: 1.15,
				maxFontSize: headingSize,
			} as FitTextStyle,
			zones.heading,
			{ width, height },
		);
		const headingStyle: Partial<TextStyle> = {
			fontSize: headingFit.fontSize,
			fontFamily: theme.headingFont,
			color: theme.title,
			fontWeight: 800,
			textAlign: "center",
			maxWidth: headingFit.maxWidth,
		};
		const headingClip = store.getState().createTextClip(headingTrackId, cursor, slide.heading, slideDuration, headingStyle);
		if (headingClip) {
			slideHeadingClipId = headingClip.id;
			store.getState().updateTextTransform(headingClip.id, {
				position: { x: headingFit.position.x, y: headingFit.position.y },
				opacity: 1,
			});
			store.getState().applyTextAnimationPreset(headingClip.id, "slide-up" as TextAnimationPreset, 0.6);
		}

		if (slide.body.trim()) {
			const bodyFit = fitTextToZone(
				slide.body,
				{
					fontFamily: theme.bodyFont,
					fontWeight: 400,
					lineHeight: 1.3,
					maxFontSize: bodySize,
				} as FitTextStyle,
				zones.body,
				{ width, height },
			);
			const bodyStyle: Partial<TextStyle> = {
				fontSize: bodyFit.fontSize,
				fontFamily: theme.bodyFont,
				color: theme.body,
				fontWeight: 400,
				textAlign: "center",
				maxWidth: bodyFit.maxWidth,
			};
			const bodyClip = store.getState().createTextClip(bodyTrackId, cursor, slide.body, slideDuration, bodyStyle);
			if (bodyClip) {
				slideBodyClipId = bodyClip.id;
				store.getState().updateTextTransform(bodyClip.id, {
					position: { x: bodyFit.position.x, y: bodyFit.position.y },
					opacity: 1,
				});
				store.getState().applyTextAnimationPreset(bodyClip.id, "fade" as TextAnimationPreset, 0.7);
			}
		}

		// 5. Narration audio element.
		if (audioTrackId && narrationBlob) {
			try {
				const audioFile = new File([narrationBlob], `narration-${i + 1}.wav`, {
					type: narrationBlob.type || "audio/wav",
				});
				const audioMediaId = await importAndGetMediaId(store, audioFile);
				try {
					const audioUrl = await uploadMediaBlob({
						blob: narrationBlob,
						filename: `vt-narration-${i + 1}.wav`,
						contentType: narrationBlob.type || "audio/wav",
						templateId: "video-template-asset",
						context,
					});
					if (audioUrl) setMediaOriginalUrl(store, audioMediaId, audioUrl);
				} catch (err) {
					console.warn(`[video-template] Narration upload failed for slide ${i + 1}:`, err);
				}
				const audioClipId = await addClipAndGet(store, audioTrackId, audioMediaId, cursor);
				slideAudioClipId = audioClipId;
				setClipTiming(store, audioClipId, cursor, Math.max(0.5, narrationDuration));
			} catch (err) {
				console.warn(`[video-template] Adding narration failed for slide ${i + 1}:`, err);
			}
		}

		// 6. Karaoke captions for the narration.
		if (captionsEnabled && narrationBlob) {
			try {
				let words: SubtitleWordInput[] = [];
				if (sttReady) {
					// Only a Whisper that is here already; otherwise the even timing below.
					const stt = await generateSTT(narrationBlob, { download: "never" });
					words = (stt.words ?? []).map((w) => ({ text: w.text, start: w.start, end: w.end }));
				}
				if (words.length === 0) {
					words = evenlyDistributeWords(slide.narration, narrationDuration || slideDuration);
				}
				if (words.length > 0) {
					const subs = groupWordsIntoSubtitles(words, cursor, animationStyle, captionStyle);
					for (const sub of subs) await store.getState().addSubtitle(sub);
				}
			} catch (err) {
				console.warn(`[video-template] Captions failed for slide ${i + 1}:`, err);
			}
		}

		deckSlides.push({
			index: i,
			kind: slide.kind,
			heading: slide.heading,
			body: slide.body,
			startTime: cursor,
			duration: slideDuration,
			headingClipId: slideHeadingClipId,
			bodyClipId: slideBodyClipId,
			imageClipId: slideImageClipId,
			imageUrl: slide.imageUrl,
			svgClipId: slideSvgClipId,
			svgConcept: slide.svgConcept,
			audioClipId: slideAudioClipId,
			narration: slide.narration,
			layout: slide.layout,
		});

		cursor += slideDuration;
	}

	// ── Vector background: one full-timeline SVG behind everything ──
	// Rendered live from the GraphicsEngine (crisp at any export resolution).
	// Also recorded in _shotstack.svgClipData so saveProjectAsTemplate emits it
	// and it reloads in the editor / on regeneration.
	let backgroundClipId: string | undefined;
	if (cursor > 0) {
		try {
			const svgMarkup = buildThemeBackgroundSvg(theme, width, height);
			const svgClip = store.getState().importSVG(svgMarkup, bgTrackId, 0, cursor);
			if (svgClip) {
				backgroundClipId = svgClip.id;
				const project = store.getState().project as unknown as Record<string, unknown>;
				const shot = (project._shotstack ?? {}) as Record<string, unknown>;
				const svgClipData = (shot.svgClipData ?? {}) as Record<string, unknown>;
				svgClipData[svgClip.id] = {
					svgSrc: svgMarkup,
					startTime: 0,
					duration: cursor,
					trackId: bgTrackId,
					position: { x: 0, y: 0 },
					positionAnchor: "center",
					scale: 1,
					opacity: 1,
					clipWidth: width,
					clipHeight: height,
					canvasWidth: width,
					canvasHeight: height,
					originalAsset: { type: "svg", src: svgMarkup },
					originalClip: { width, height },
				};
				shot.svgClipData = svgClipData;
				store.setState({ project: { ...project, _shotstack: shot } as never });
			}
		} catch (err) {
			console.warn("[video-template] Vector background failed:", err);
		}
	}

	// ── AI presenter overlay (Feature 4 / 4b) ──
	// When avatar / talking-object mode is enabled, bake a presenter that narrates
	// the deck and layer it over the slides as a transparent video clip.
	if (cursor > 0 && (settings.avatarEnabled || settings.talkingObjectEnabled) && !signal?.aborted) {
		try {
			await addPresenterOverlay(store, {
				slides,
				theme,
				settings,
				width,
				height,
				deckDuration: cursor,
				context,
				signal,
			});
		} catch (err) {
			console.warn("[video-template] Presenter overlay failed:", err);
		}
	}

	// ── Durable deck model (slide <-> clip index) for the AI chat director ──
	let deckSpec: DeckSpecExt | undefined;
	if (deckSlides.length > 0) {
		deckSpec = {
			topic: topic ?? projectName,
			themeId: theme.id,
			width,
			height,
			backgroundClipId,
			tracks: {
				heading: headingTrackId,
				body: bodyTrackId,
				image: slideImageTrackId,
				svg: svgTrackId ?? undefined,
				background: bgTrackId,
				audio: audioTrackId ?? undefined,
			},
			slides: deckSlides,
		};
		try {
			const project = store.getState().project as unknown as Parameters<
				typeof mergeExtensionBlocksIntoProject
			>[0];
			mergeExtensionBlocksIntoProject(project, { deckSpec });
			store.setState({ project: { ...store.getState().project } });
		} catch (err) {
			console.warn("[video-template] deckSpec persist failed:", err);
		}
	}

	setTimelineDuration(store, cursor);

	return { totalDuration: cursor, slideCount: slides.length, deckSpec };
}
