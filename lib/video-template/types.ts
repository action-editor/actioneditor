/**
 * video-template/types.ts — Shared types for the AI Video Template generator.
 *
 * This module turns source content (text, images, optional PDF) into a narrated,
 * karaoke-captioned slide video using the OpenReel editor's programmatic API.
 * The flow is: ingest → plan deck (LLM) → resolve theme → build slides into the
 * editor (background plate + heading/body text + TTS + captions) → export →
 * save template → upload → finalize into pipeline_queue (Review).
 */

import type { SubtitleSettings } from "../caption/subtitle-builder";

// ─── Settings (persisted in pipeline_configs.generation_settings.videoTemplate) ──

export type VideoTemplateTone =
	| "default"
	| "casual"
	| "professional"
	| "funny"
	| "educational"
	| "sales_pitch";

export type VideoTemplateVerbosity = "concise" | "standard" | "text-heavy";

export type VideoTemplateAspect = "9:16" | "1:1" | "16:9" | "4:5";

export interface VideoTemplateSettings {
	enabled: boolean;
	/** Preset theme id; empty string means "let the LLM pick a palette". */
	themeId: string;
	/** Number of content slides to generate (title/outro added on top). */
	slideCount: number;
	tone: VideoTemplateTone;
	verbosity: VideoTemplateVerbosity;
	language: string;
	aspectRatio: VideoTemplateAspect;
	/** Add a title slide at the start. */
	includeTitleSlide: boolean;
	/** Add an outro / "thank you" slide at the end. */
	includeOutroSlide: boolean;
	/** Generate spoken narration with the built-in TTS. */
	narrationEnabled: boolean;
	/** Kokoro voice id (default: af_heart) or a clone's `clone:{uuid}`. */
	voiceId: string;
	/** Narration playback speed multiplier. */
	speechSpeed: number;
	/** Chatterbox clone expressiveness (0–1.5). Ignored for Kokoro. */
	voiceExaggeration?: number;
	/** Burn karaoke captions of the narration onto the video. */
	captionsEnabled: boolean;
	/** Ground per-slide copy in an uploaded PDF via TF-IDF retrieval. */
	pdfRagEnabled: boolean;
	/** Minimum seconds a slide stays on screen (extended to fit narration). */
	minSlideSeconds: number;

	// ── Feature 2: AI-generated SVG graphics ──
	svgGraphicsEnabled?: boolean;
	svgStyle?: SvgStyle;
	svgColorMode?: "theme-accent" | "custom";
	svgColor?: string;
	svgComplexity?: SvgComplexity;
	svgStrokeStyle?: "filled" | "outline" | "thin" | "bold";
	svgViewpoint?: "none" | "front" | "isometric" | "top-down" | "side";
	svgMood?: "none" | "playful" | "professional" | "energetic" | "calm" | "serious";
	svgPlacement?: "per-slide" | "title-only";

	// ── Feature 3: AI whiteboard hand-drawing ──
	whiteboardEnabled?: boolean;
	whiteboardDrawSeconds?: number;
	handOverlayEnabled?: boolean;
	/** Overlay id from public/whiteboard-hands/manifest.json. */
	handStyle?: string;
	/** When true, apply the whiteboard draw + overlay to every SVG slide; when false, only the first. */
	whiteboardApplyAll?: boolean;

	// ── Feature 4 + 4b: AI presenter (unified UI toggle) ──
	/** UI-level presenter mode; synced to avatarEnabled / talkingObjectEnabled. */
	presenterMode?: "off" | "avatar" | "talking-object";
	/**
	 * Where the presenter lives.
	 *
	 * `overlay` (default) bakes a transparent video and lays it over the frame.
	 * `in-scene` skips the bake entirely and drops the avatar into a 3D scene as
	 * an object, so it shares the world's camera and lighting and can be walked
	 * around, looked at, and framed with the rest of the shot. Only avatars can
	 * do this — a 2.5D talking object has no 3D body to place.
	 */
	presenterPlacement?: "overlay" | "in-scene";
	/** Which scene an `in-scene` presenter joins. Defaults to the only scene. */
	presenterSceneId?: string;
	/**
	 * An existing in-scene character to give this line to, instead of adding
	 * another one. This is how a dialogue is built: one call per line,
	 * alternating between two characters who both stay on screen throughout.
	 */
	presenterObjectClipId?: string;
	/** Timeline seconds this line starts at. Defaults to 0. */
	presenterStart?: number;

	// ── Feature 4: AI avatar presenter ──
	avatarEnabled?: boolean;
	avatarSource?: "preset" | "custom";
	avatarPresetId?: string;
	avatarCustomGlbUrl?: string;
	avatarVoiceId?: string;
	avatarPosition?: "corner" | "side" | "center" | "full";
	avatarSize?: number;

	// ── Feature 4b: Talking objects / uploaded character ──
	talkingObjectEnabled?: boolean;
	talkingObjectMode?: "2d" | "3d";
	talkingObjectSource?: "ai" | "upload";
	talkingObjectSubject?: string;
	uploadedCharacterUrl?: string;
	faceStyle?: string;
	eyeStyle?: string;
	talkingObjectMouthSet?: string;

	// ── Feature 5: generation-mode router ──
	/** Number of distinct video ideas to produce for Review (capped by device tier). */
	ideaCount?: number;

	// ── AI chat director (spoken updates) ──
	/** Speak the AI chat assistant's replies aloud with `aiDirectorVoiceId`. */
	aiDirectorSpeakUpdates?: boolean;
	/** Kokoro / clone voice id used for the AI chat assistant's spoken replies. */
	aiDirectorVoiceId?: string;
	/** Chatterbox expressiveness for `aiDirectorVoiceId` when it is a clone. */
	aiDirectorVoiceExaggeration?: number;
}

// ─── Intro/outro segments + overlay scope (Feature 6) ─────────────────────────

export type SegmentKind = "none" | "image" | "video" | "clip" | "template" | "ai-hook";

/** An optional intro/outro segment prepended/appended to the main clip. */
export interface SegmentSpec {
	kind: SegmentKind;
	/** Image/video asset URL (kind = image|video). */
	assetUrl?: string;
	/** Existing clip reference (kind = clip). */
	clipRef?: string;
	/** Saved template reference (kind = template). */
	templateId?: string;
	/** AI presenter hook/CTA (kind = ai-hook) — reuses Feature 4/4b. */
	aiHookMode?: "avatar" | "talking-object";
	/** Script spoken by the AI hook/CTA. */
	aiHookScript?: string;
	/** Segment length in seconds (still images / AI hooks). */
	durationSeconds?: number;
	/** How the segment fills the target ratio. */
	fit?: "contain" | "cover";
}

/**
 * Which segment span an overlay covers. Missing = main-only (backward
 * compatible). Set all three for a full-video watermark.
 */
export interface OverlayScope {
	intro?: boolean;
	main?: boolean;
	outro?: boolean;
}

export type SvgStyle =
	| "flat"
	| "material"
	| "isometric"
	| "line-art"
	| "cyberpunk"
	| "minimalist"
	| "hand-drawn";

export type SvgComplexity = "minimal" | "medium" | "detailed";

export const DEFAULT_VIDEO_TEMPLATE_SETTINGS: VideoTemplateSettings = {
	enabled: false,
	themeId: "deep-blue",
	slideCount: 6,
	tone: "professional",
	verbosity: "standard",
	language: "English",
	aspectRatio: "9:16",
	includeTitleSlide: true,
	includeOutroSlide: true,
	narrationEnabled: true,
	voiceId: "af_heart",
	speechSpeed: 1.0,
	voiceExaggeration: 0.5,
	captionsEnabled: true,
	pdfRagEnabled: true,
	minSlideSeconds: 4,

	// Feature 2 — SVG graphics (off by default)
	svgGraphicsEnabled: false,
	svgStyle: "flat",
	svgColorMode: "theme-accent",
	svgColor: "#6d28d9",
	svgComplexity: "medium",
	svgStrokeStyle: "filled",
	svgViewpoint: "none",
	svgMood: "none",
	svgPlacement: "per-slide",

	// Feature 3 — whiteboard (off by default)
	whiteboardEnabled: false,
	whiteboardDrawSeconds: 4,
	handOverlayEnabled: true,
	handStyle: "realistic-hand",
	whiteboardApplyAll: true,

	// Feature 4 + 4b — unified presenter (off by default)
	presenterMode: "off",

	// Feature 4 — avatar
	avatarEnabled: false,
	avatarSource: "preset",
	avatarPresetId: "",
	avatarCustomGlbUrl: "",
	avatarVoiceId: "",
	avatarPosition: "corner",
	avatarSize: 0.3,

	// Feature 4b — talking objects
	talkingObjectEnabled: false,
	talkingObjectMode: "2d",
	talkingObjectSource: "ai",
	talkingObjectSubject: "",
	uploadedCharacterUrl: "",
	faceStyle: "default",
	eyeStyle: "default",
	talkingObjectMouthSet: "default",

	// Feature 5 — idea router
	ideaCount: 1,

	// AI chat director — spoken updates (off by default)
	aiDirectorSpeakUpdates: false,
	aiDirectorVoiceId: "af_heart",
	aiDirectorVoiceExaggeration: 0.5,
};

// ─── Ingested source content ─────────────────────────────────────────────────

export interface IngestedImage {
	url: string;
	name: string;
}

export interface IngestedContent {
	/** The user-provided topic / prompt that drives the deck. */
	topic: string;
	/** Free-text blocks pulled from selected text files / pasted content. */
	textBlocks: string[];
	/** Images available to place on slides. */
	images: IngestedImage[];
	/** Concatenated text extracted from selected PDF(s), if any. */
	pdfText?: string;
}

// ─── Planned deck ────────────────────────────────────────────────────────────

export type SlideKind = "title" | "content" | "outro";

/** Named layout templates with guaranteed non-overlapping zones. */
export type LayoutTemplate =
	| "centered"
	| "text-top-image-bottom"
	| "image-top-text-bottom"
	| "text-left-svg-right"
	| "svg-left-text-right"
	| "svg-top-text-bottom"
	| "title"
	| "outro";

/** Normalized rect (0..1) within the canvas; x,y is the top-left corner. */
export interface LayoutZoneRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** A layout template's set of non-overlapping zones. */
export interface LayoutZones {
	heading: LayoutZoneRect;
	body: LayoutZoneRect;
	image?: LayoutZoneRect;
	svg?: LayoutZoneRect;
}

export interface PlannedSlide {
	kind: SlideKind;
	/** Headline shown large at the top of the slide. */
	heading: string;
	/** Supporting paragraph(s) shown in the body region. */
	body: string;
	/** Optional image to place on this slide. */
	imageUrl?: string;
	/** Spoken narration text for this slide (TTS source). */
	narration: string;
	/** Layout template (chosen by the LLM or resolved deterministically). */
	layout?: LayoutTemplate;
	/** Short prompt describing an icon/illustration for this slide (SVG feature). */
	svgConcept?: string;
}

// ─── Resolved theme / palette ────────────────────────────────────────────────

export interface ResolvedTheme {
	id: string;
	name: string;
	/** Solid background color (also gradient base). */
	background: string;
	/** Optional second color for a vertical gradient; null = flat. */
	backgroundGradient?: string | null;
	/** Heading text color. */
	title: string;
	/** Body text color. */
	body: string;
	/** Accent color (divider, kicker, outro). */
	accent: string;
	/** Heading font family. */
	headingFont: string;
	/** Body font family. */
	bodyFont: string;
}

// ─── Progress reporting ──────────────────────────────────────────────────────

export type VideoTemplatePhase =
	| "initializing"
	| "ingesting"
	| "planning"
	| "theming"
	| "building"
	| "narrating"
	| "saving-template"
	| "exporting"
	| "uploading"
	| "generating-meta"
	| "saving"
	| "done"
	| "error";

export interface VideoTemplateProgress {
	phase: VideoTemplatePhase;
	/** 0–100 overall progress. */
	progress: number;
	/** Human-readable status line. */
	message: string;
	/** Current slide index (when building/narrating). */
	slideIndex?: number;
	/** Total slides. */
	totalSlides?: number;
	error?: string;
	/** Template id once saved. */
	templateId?: string;
	/** Queue item id once finalized. */
	queueItemId?: string;
}

/**
 * Stages of building a presenter, which is the slowest thing the editor does on
 * one call. Reported so a caller can advance a bar through it: a single "baking…"
 * that never moves is indistinguishable from a hang, and an agent watching an MCP
 * job cannot tell whether to keep waiting.
 */
export type PresenterProgressPhase =
	| "character"
	| "voice"
	| "bake"
	| "upload";

/** `frac` is 0..1 within `phase`. */
export type PresenterProgress = (
	phase: PresenterProgressPhase,
	frac: number,
) => void;

// ─── Re-export for convenience ───────────────────────────────────────────────

export type { SubtitleSettings };
