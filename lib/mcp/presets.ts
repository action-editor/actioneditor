/**
 * lib/mcp/presets.ts — One word that sets the correlated choices a video needs.
 *
 * A model asked for a TikTok talking head has to get ten things right at once:
 * canvas shape, resolution, caption size and position, the safe area the
 * platform UI covers, the quality tier, and which platforms to post to. A
 * preset is the server's taste for all of them; a model passes `preset` and
 * overrides one field when the user asked for something specific.
 */

export interface StylePreset {
	id: string;
	label: string;
	/** Canvas shape, a RATIO_PRESETS id from lib/mcp/video-format.ts. */
	ratio: "9:16" | "16:9" | "1:1" | "4:5";
	/** Short-side tier. Talking heads render at 832×480 and upscale 2×, so 4k is wasted on them. */
	resolution: "1080p" | "4k";
	captions: {
		position: "top" | "center" | "bottom";
		/** Fraction of the short side; 0.044 ≈ 48px at 1080p, 96px at 4K. */
		sizePct: number;
		wordsPerLine: number;
		animationStyle: "word-highlight" | "pop-in" | "fade";
	};
	/** Fraction of the height the platform UI covers top and bottom. */
	safeArea: { top: number; bottom: number };
	/** Sampler tier for talking scenes. */
	quality: "draft" | "standard" | "final";
	platforms: string[];
}

export const STYLE_PRESETS: readonly StylePreset[] = [
	{
		id: "tiktok-talking-head",
		label: "Vertical talking head for TikTok / Reels / Shorts",
		ratio: "9:16",
		resolution: "1080p",
		captions: { position: "bottom", sizePct: 0.05, wordsPerLine: 3, animationStyle: "word-highlight" },
		safeArea: { top: 0.12, bottom: 0.2 },
		quality: "standard",
		platforms: ["tiktok", "instagram", "youtube"],
	},
	{
		id: "shorts",
		label: "Vertical clip for Shorts / Reels / TikTok (house 4k default)",
		ratio: "9:16",
		resolution: "4k",
		captions: { position: "bottom", sizePct: 0.044, wordsPerLine: 4, animationStyle: "word-highlight" },
		safeArea: { top: 0.12, bottom: 0.18 },
		quality: "standard",
		platforms: ["tiktok", "instagram", "youtube"],
	},
	{
		id: "youtube-landscape",
		label: "Landscape video for YouTube",
		ratio: "16:9",
		resolution: "4k",
		captions: { position: "bottom", sizePct: 0.04, wordsPerLine: 6, animationStyle: "fade" },
		safeArea: { top: 0.05, bottom: 0.1 },
		quality: "standard",
		platforms: ["youtube"],
	},
	{
		id: "square-feed",
		label: "Square post for feeds",
		ratio: "1:1",
		resolution: "4k",
		captions: { position: "bottom", sizePct: 0.044, wordsPerLine: 4, animationStyle: "pop-in" },
		safeArea: { top: 0.05, bottom: 0.1 },
		quality: "standard",
		platforms: ["instagram", "facebook"],
	},
	{
		id: "portrait-feed",
		label: "4:5 portrait post for Instagram / Facebook feeds",
		ratio: "4:5",
		resolution: "4k",
		captions: { position: "bottom", sizePct: 0.044, wordsPerLine: 4, animationStyle: "pop-in" },
		safeArea: { top: 0.05, bottom: 0.12 },
		quality: "standard",
		platforms: ["instagram", "facebook"],
	},
];

export const DEFAULT_PRESET_ID = "shorts";
export const PRESET_IDS: readonly string[] = STYLE_PRESETS.map((p) => p.id);

export function getPreset(id?: string | null): StylePreset {
	const wanted = (id ?? DEFAULT_PRESET_ID).trim().toLowerCase();
	return (
		STYLE_PRESETS.find((p) => p.id === wanted) ??
		STYLE_PRESETS.find((p) => p.id === DEFAULT_PRESET_ID)!
	);
}

/** Caption pixel size for a preset on a canvas. */
export function captionFontSize(
	preset: StylePreset,
	canvas: { width: number; height: number },
): number {
	const short = Math.min(canvas.width, canvas.height);
	return Math.round(preset.captions.sizePct * short);
}

/** The floor below which a caption is unreadable on export (4% of the short side). */
export const CAPTION_MIN_PCT = 0.04;
