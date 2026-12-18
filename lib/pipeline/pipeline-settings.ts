/**
 * Shapes of a pipeline's saved settings: reframe (ratios, layout, overlays), required text
 * and AI copy settings. Plain types and constants, safe in the browser and on the server.
 */
import type { CaptionPosition } from "@/lib/caption/subtitle-builder";
import type { OverlayScope, SegmentKind, SegmentSpec } from "@/lib/video-template/types";

export type { CaptionPosition, OverlayScope, SegmentKind, SegmentSpec };

export interface OverlayLayer {
	id: string;
	type: "text" | "image";
	text?: string;
	imageUrl?: string;
	position: { x: number; y: number };
	widthFraction: number;
	fontSize?: number;
	fontFamily?: string;
	fontColor?: string;
	fontWeight?: number;
	backgroundColor?: string;
	opacity: number;
	timing: { startOffset: number; endOffset: number } | null;
	/** Segment coverage (default main-only). Set all three for a watermark. */
	scope?: OverlayScope;
}

export interface VideoLayout {
	verticalAlign: number;
	scale: number;
	fillMode: "black" | "blur" | "color";
	fillColor?: string;
}

export interface RatioConfig {
	videoLayout: VideoLayout;
	overlayLayers: OverlayLayer[];
	/** Per-ratio caption vertical/horizontal positioning (only used when subtitles are enabled) */
	captionPosition?: CaptionPosition;
}

export interface ReframeSettings {
	enabled: boolean;
	targetRatios: string[];
	followSubject: boolean;
	trackingSpeed: number;
	smoothing: number;
	centerBias: number;
	padding: number;
	/** Output quality: 4k, 1440p, 1080p, 720p, or auto (match source). */
	outputQuality: "4k" | "1440p" | "1080p" | "720p" | "auto";
	/**
	 * Maximum crop expansion fraction to preserve baked-in text.
	 * 0 = disabled, 0.25 = 25% wider crop. Default: 0.25.
	 */
	textAwareExpansion: number;
	/** How to fill gaps when crop is expanded for text. Default: "blur". */
	expandedFillMode: "blur" | "black";
	/** Per-ratio layout + overlay config */
	ratioConfigs?: Record<string, RatioConfig>;
	/** Force zoomed-out mode (skip face-tracking) */
	forceZoomedOut?: boolean;
	/** Jitter score threshold above which zoomed-out fallback kicks in (0-1). Default: 0.8 */
	jitterThreshold?: number;
	/** Optional segment prepended before the main clip. */
	introSegment?: SegmentSpec;
	/** Optional segment appended after the main clip. */
	outroSegment?: SegmentSpec;
}

export const DEFAULT_REFRAME_SETTINGS: ReframeSettings = {
	enabled: false,
	targetRatios: ["9:16"],
	followSubject: true,
	trackingSpeed: 0.5,
	smoothing: 0.6,
	centerBias: 0.3,
	padding: 0.1,
	outputQuality: "auto",
	textAwareExpansion: 0.25,
	expandedFillMode: "blur",
	forceZoomedOut: false,
	jitterThreshold: 0.8,
};

export const REFRAME_RATIO_PRESETS = [
	{ id: "9:16", label: "9:16", desc: "Portrait", w: 1080, h: 1920 },
	{ id: "2:3", label: "2:3", desc: "Portrait still", w: 1080, h: 1620 },
	{ id: "1:1", label: "1:1", desc: "Square", w: 1080, h: 1080 },
	{ id: "4:5", label: "4:5", desc: "Instagram", w: 1080, h: 1350 },
	{ id: "3:2", label: "3:2", desc: "Horizontal still", w: 1620, h: 1080 },
	{ id: "4:3", label: "4:3", desc: "Classic", w: 1440, h: 1080 },
	{ id: "16:9", label: "16:9", desc: "Landscape", w: 1920, h: 1080 },
	{ id: "21:9", label: "21:9", desc: "Cinematic", w: 2520, h: 1080 },
] as const;

export const REFRAME_PLATFORM_SHORTCUTS = [
	{ label: "TikTok / Reels", ratios: ["9:16"] },
	{ label: "Instagram Feed", ratios: ["1:1", "4:5"] },
	{ label: "YouTube", ratios: ["16:9"] },
	{ label: "All Platforms", ratios: ["9:16", "1:1", "16:9"] },
] as const;

/** Platforms a required-text rule can target. */
export const REQUIRED_TEXT_PLATFORMS = [
	"facebook",
	"instagram",
	"google_business",
	"linkedin",
	"tiktok",
	"youtube",
	"pinterest",
] as const;

export interface RequiredTextRule {
	id: string;
	scopeMode: "platform" | "account";
	platform: "all" | (typeof REQUIRED_TEXT_PLATFORMS)[number];
	accountId?: string;
	field: "description" | "hashtags" | "title";
	/** "merge" = prepend/append around AI output. "replace" = skip AI, use this text exactly. Defaults to "merge" if omitted (backward compat). */
	mode?: "merge" | "replace";
	position: "prepend" | "append";
	text: string;
}

export type AITone = "professional" | "casual" | "witty" | "inspirational" | "educational" | "bold" | "friendly";
export type AILength = "short" | "medium" | "long";

export interface AIPlatformOverride {
	accountId: string;
	tone?: AITone;
	length?: AILength;
	language?: string;
	hashtagCount?: number;
	minChars?: number;
	maxChars?: number;
	includeEmojis?: boolean;
	includeCTA?: boolean;
}

export interface AISettings {
	tone: AITone;
	length: AILength;
	/** Two-letter code the copy is written in; unset means the transcript's language. */
	language?: string;
	hashtagCount: number;
	minChars?: number;
	maxChars?: number;
	includeEmojis: boolean;
	includeCTA: boolean;
	accountOverrides?: AIPlatformOverride[];
}
