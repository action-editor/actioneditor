/**
 * subtitle-builder.ts — Shared subtitle/caption building logic.
 *
 * Shared so both the editor UI and the
 * auto-clip pipeline can create properly-structured Subtitle objects
 * with word-level timestamps, animation styles, and rich CaptionStyle.
 *
 * The grouping algorithm chunks words into subtitle segments based on
 * word count, duration, and sentence-ending punctuation.
 */

import type {
	Subtitle,
	CaptionStyle,
	CaptionAnimationStyle,
	SubtitleWord,
} from "@actioneditor/core";
import { captionCharsPerLine, chunkCaptionWords } from "@/lib/caption/chunks";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";
import {
	captionAnimationIdFor,
	captionAnimationStyleName,
	listCaptionAnimations,
} from "@/packages/actioneditor-core/src/text/caption-animation-renderer";
import {
	type CaptionStyleDescriptor,
	DEFAULT_CAPTION_STYLE,
	DEFAULT_SUBTITLE_STYLE,
	builtinCaptionStyles,
	captionStylePreview,
	defaultCaptionStyle as coreDefaultCaptionStyle,
} from "@/packages/actioneditor-core/src/text/caption-style-presets";
import {
	getCaptionStyle,
	isCaptionStyleId,
	listCaptionStyles,
} from "@/packages/actioneditor-core/src/text/caption-style-registry";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface SubtitleSettings {
	enabled: boolean;
	presetId: string;
	animationStyle: string;
	textColor: string;
	highlightColor: string;
	backgroundColor: string;
	backgroundOpacity: number;
	/** Font size scale: multiplier on the preset's base size (default 1.0) */
	fontScale?: number;
	/** Optional font family override. When set, overrides the preset's font. */
	fontFamily?: string;
}

/** Per-ratio caption positioning, stored on RatioConfig alongside videoLayout and overlayLayers. */
export interface CaptionPosition {
	vertical: "top" | "center" | "bottom";
	horizontal: "left" | "center" | "right";
	/** Fine-tune X position as 0-1 fraction of canvas width (0.5 = center). */
	offsetX?: number;
	/** Fine-tune Y position as 0-1 fraction of canvas height (0 = top, 1 = bottom). */
	offsetY?: number;
}

export interface SubtitleWordInput {
	text: string;
	start: number;
	end: number;
}

// ─── Default values ──────────────────────────────────────────────────────────

/** The pipeline's caption settings before anyone changes them: core's default look, switched off. */
export const DEFAULT_SUBTITLE_SETTINGS: SubtitleSettings = {
	enabled: false,
	presetId: "default",
	animationStyle: DEFAULT_CAPTION_STYLE.animation?.style ?? "karaoke",
	textColor: DEFAULT_CAPTION_STYLE.font?.color ?? "#ffffff",
	highlightColor: DEFAULT_CAPTION_STYLE.active?.font?.color ?? "#efbf04",
	backgroundColor: DEFAULT_CAPTION_STYLE.background?.color ?? "#000000",
	backgroundOpacity: DEFAULT_CAPTION_STYLE.background?.opacity ?? 0.6,
	fontScale: 1.0,
};

const HEX_COLOR = /^#([0-9a-fA-F]{6})$/;

function asHexColor(raw: unknown, fallback: string): string {
	return typeof raw === "string" && HEX_COLOR.test(raw.trim())
		? raw.trim()
		: fallback;
}

function asOpacity(raw: unknown, fallback: number): number {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(1, Math.max(0, n));
}

/** Coerce persisted karaoke / subtitle style. `enabled` stays off unless true. */
export function normalizeKaraokeSettings(raw: unknown): SubtitleSettings {
	const r =
		raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const presetId =
		typeof r.presetId === "string" && r.presetId.trim()
			? r.presetId.trim()
			: DEFAULT_SUBTITLE_SETTINGS.presetId;
	const fontScale = Number(r.fontScale);
	return {
		enabled: r.enabled === true,
		presetId,
		animationStyle:
			typeof r.animationStyle === "string" && r.animationStyle.trim()
				? r.animationStyle.trim()
				: DEFAULT_SUBTITLE_SETTINGS.animationStyle,
		textColor: asHexColor(r.textColor, DEFAULT_SUBTITLE_SETTINGS.textColor),
		highlightColor: asHexColor(
			r.highlightColor,
			DEFAULT_SUBTITLE_SETTINGS.highlightColor,
		),
		backgroundColor: asHexColor(
			r.backgroundColor,
			DEFAULT_SUBTITLE_SETTINGS.backgroundColor,
		),
		backgroundOpacity: asOpacity(
			r.backgroundOpacity,
			DEFAULT_SUBTITLE_SETTINGS.backgroundOpacity,
		),
		fontScale: Number.isFinite(fontScale)
			? Math.min(2, Math.max(0.5, fontScale))
			: DEFAULT_SUBTITLE_SETTINGS.fontScale,
		...(typeof r.fontFamily === "string" && r.fontFamily.trim()
			? { fontFamily: r.fontFamily.trim() }
			: {}),
	};
}

// ─── Font Size Scale Options ─────────────────────────────────────────────────

export const FONT_SCALE_OPTIONS = [
	{ value: 0.65, label: "XS", description: "Extra Small" },
	{ value: 0.8,  label: "S",  description: "Small" },
	{ value: 1.0,  label: "M",  description: "Medium" },
	{ value: 1.25, label: "L",  description: "Large" },
	{ value: 1.55, label: "XL", description: "Extra Large" },
];

// The default a cue gets is core's (text/caption-style-presets.ts):
// DEFAULT_CAPTION_STYLE for its rich style, DEFAULT_SUBTITLE_STYLE for the
// basic fields. This file had its own copies (a 70% plate where the default
// look's is 60%).

const WORDS_PER_LINE = DEFAULT_CAPTION_STYLE.display?.wordsPerLine ?? 4;
const LINES_TO_SHOW = DEFAULT_CAPTION_STYLE.display?.lines ?? 2;
const CHUNK_SIZE = WORDS_PER_LINE * LINES_TO_SHOW; // 8 words per subtitle

// ─── Caption Presets ─────────────────────────────────────────────────────────
// The looks live in core's one table (caption-style-presets.ts) and its
// registry; this file only gives them the shape the pipeline has always used.

export interface CaptionPreset {
	id: string;
	name: string;
	preview: { bg: string; text: string; accent: string };
	style: CaptionStyle;
}

/** ADAPTER: a core look in the pipeline's shape (`label` is `name` here, the swatch is always present). */
function toCaptionPreset(look: CaptionStyleDescriptor): CaptionPreset {
	return { id: look.id, name: look.label, preview: captionStylePreview(look), style: look.style };
}

/** The six built-in looks. A fixed list, as before; `listCaptionPresets` adds the registered ones. */
export const CAPTION_PRESETS: CaptionPreset[] = builtinCaptionStyles("look").map(toCaptionPreset);

/**
 * The built-in looks and any registered in this process (`registerCaptionStyle`).
 * A look is data, so one registered on the server is found here too.
 */
export function listCaptionPresets(): CaptionPreset[] {
	return listCaptionStyles().map(toCaptionPreset);
}

/** The preset a `presetId` names; an unknown id is the first built-in, as before. */
function findCaptionPreset(presetId: string): CaptionPreset {
	const builtin = CAPTION_PRESETS.find((p) => p.id === presetId);
	if (builtin) return builtin;
	const registered = isCaptionStyleId(presetId) ? getCaptionStyle(presetId) : undefined;
	return registered ? toCaptionPreset(registered) : CAPTION_PRESETS[0];
}

// ─── Preset highlight color swatches ─────────────────────────────────────────

export const PRESET_HIGHLIGHT_COLORS = [
	"#efbf04", "#ffff00", "#00ff00", "#ff6b6b", "#4ecdc4", "#ff9f43", "#a55eea", "#ffffff",
];

// ─── Animation styles ────────────────────────────────────────────────────────

/**
 * The animations the pipeline's caption settings offer, by the name
 * `captionStyle.animation.style` holds (ShotStack's). Each is an animation the
 * editor and the export draw: `captionAnimationId` gives its id.
 *
 * Not on the seam yet: this list of names, keep in step with ANIM_STYLES in
 * packages/actioneditor-editor/editor/inspector/CaptionStyleSection.tsx and
 * with BUILTIN_CAPTION_ANIMATIONS in core's text/caption-animation-renderer.ts.
 */
export const PIPELINE_ANIMATION_STYLES = [
	{ value: "karaoke", label: "Karaoke" },
	{ value: "highlight", label: "Word Highlight" },
	{ value: "pop", label: "Pop" },
	{ value: "fade", label: "Fade" },
	{ value: "slide", label: "Slide" },
	{ value: "bounce", label: "Bounce" },
	{ value: "typewriter", label: "Typewriter" },
	{ value: "none", label: "None" },
];

/** The built-in list above, then every animation registered in this bundle (`registerCaptionAnimation`). */
export function listPipelineAnimationStyles(): { value: string; label: string }[] {
	const known = new Set(PIPELINE_ANIMATION_STYLES.map((s) => captionAnimationIdFor(s.value)));
	return [
		...PIPELINE_ANIMATION_STYLES,
		...listCaptionAnimations()
			.filter((a) => !known.has(a.id) && a.id.includes("/"))
			.map((a) => ({ value: a.id, label: a.label })),
	];
}

/**
 * The id of the animation that draws a style name: what a cue's
 * `animationStyle` must hold. Names used to be written there as they were
 * ("highlight", "pop", "fade", "slide"), none of which the renderer knew, so
 * the cue drew as static text until the project was saved and reopened.
 * A name nothing draws is kept as it is (a plugin's animation that is not
 * loaded here still names itself).
 */
export function captionAnimationId(styleName: CaptionAnimationStyle | string | undefined): string {
	return captionAnimationIdFor(styleName) ?? styleName ?? "karaoke";
}

// ─── Build CaptionStyle from settings ────────────────────────────────────────

/**
 * Merge a preset's CaptionStyle with the user's color overrides from the
 * pipeline Generation Settings.
 */
export function buildCaptionStyleFromSettings(settings: SubtitleSettings, captionPosition?: CaptionPosition): CaptionStyle {
	const preset = findCaptionPreset(settings.presetId);
	const base = preset.style;

	// Apply font scale to the preset's base font size
	const scale = settings.fontScale ?? 1.0;
	const baseSize = base.font?.size ?? 32;
	const scaledSize = Math.round(baseSize * scale);

	return {
		...base,
		font: {
			...base.font,
			color: settings.textColor,
			size: scaledSize,
			...(settings.fontFamily ? { family: settings.fontFamily } : {}),
		},
		active: {
			...base.active,
			font: {
				...base.active?.font,
				color: settings.highlightColor,
			},
		},
		background: {
			...base.background,
			color: settings.backgroundColor,
			opacity: settings.backgroundOpacity,
		},
		animation: {
			...base.animation,
			style: settings.animationStyle,
		},
		align: {
			...base.align,
			vertical: captionPosition?.vertical ?? base.align?.vertical ?? "bottom",
			horizontal: captionPosition?.horizontal ?? base.align?.horizontal ?? "center",
			...(captionPosition?.offsetX != null ? { offsetX: captionPosition.offsetX } : {}),
			...(captionPosition?.offsetY != null ? { offsetY: captionPosition.offsetY } : {}),
		},
	};
}

/**
 * Extract the text/highlight/bg colors from a preset for populating the
 * pipeline settings UI when a preset is selected.
 */
export function getColorsFromPreset(presetId: string): {
	textColor: string;
	highlightColor: string;
	backgroundColor: string;
	backgroundOpacity: number;
	animationStyle: string;
} {
	const preset = findCaptionPreset(presetId);
	return {
		textColor: preset.style.font?.color ?? "#ffffff",
		highlightColor: preset.style.active?.font?.color ?? "#efbf04",
		backgroundColor: preset.style.background?.color ?? "#000000",
		backgroundOpacity: preset.style.background?.opacity ?? 0.6,
		animationStyle: preset.style.animation?.style ?? "karaoke",
	};
}

// ─── Group words into subtitles ──────────────────────────────────────────────

/** The longest pause a cue is held over: the gap that breaks cues (lib/caption/chunks.ts maxGapSeconds). */
const CUE_HOLD_SEC = 1;

/**
 * Group word-level timestamps into subtitle segments. Each subtitle contains
 * up to `maxWords` words and spans up to `maxDuration` seconds, breaking on
 * sentence-ending punctuation when the group has >= 3 words.
 */
export function groupWordsIntoSubtitles(
	words: SubtitleWordInput[],
	clipStartTime: number,
	animationStyle: CaptionAnimationStyle | string = "karaoke",
	captionStyle?: CaptionStyle,
	maxWords = CHUNK_SIZE,
	maxDuration = 5,
	layout?: { canvasWidth?: number },
): Subtitle[] {
	// A cue is at most two short lines, ends at a sentence or clause and stays
	// on screen a few seconds. The chunker also says how the words split into
	// lines, which the renderer reads from display.wordsPerLine. The line
	// budget comes from the frame and the face when the caller says how wide
	// the frame is, so a 9:16 frame gets shorter lines than a 16:9 one.
	const fontPx = captionStyle?.font?.size ?? DEFAULT_SUBTITLE_STYLE.fontSize;
	const cues = chunkCaptionWords(words, {
		maxWords,
		maxSeconds: maxDuration,
		maxLines: Math.min(2, Math.max(1, captionStyle?.display?.lines ?? LINES_TO_SHOW)) as 1 | 2,
		...(layout?.canvasWidth
			? { maxCharsPerLine: captionCharsPerLine(layout.canvasWidth, fontPx) }
			: {}),
	});
	const subtitles = cues.map((cue) => {
		const base = captionStyle ?? defaultCaptionStyle(animationStyle);
		const cs: CaptionStyle = {
			...base,
			display: { ...base.display, wordsPerLine: cue.wordsPerLine, lines: cue.lines.length },
		};
		return buildSubtitle(cue.words, clipStartTime, animationStyle, cs);
	});
	// A pause shorter than a cue break keeps the cue up, its last word the current
	// one, until the next cue starts: a transcript ends a word at its sound
	// (lib/transcript/words.ts), and a blank between two cues of one stretch of
	// speech flickers. A longer pause leaves the screen empty.
	return subtitles.map((cue, i) => {
		const next = subtitles[i + 1]?.startTime;
		if (next === undefined || !(next > cue.endTime) || next - cue.endTime > CUE_HOLD_SEC) return cue;
		const words = cue.words?.map((w, k, all) => (k === all.length - 1 && w.endTime < next ? { ...w, endTime: next } : w));
		return { ...cue, endTime: next, ...(words ? { words } : {}) };
	});
}

/** Core's default look with this animation, for a cue built with no style of its own. */
function defaultCaptionStyle(animationStyle: CaptionAnimationStyle | string): CaptionStyle {
	return coreDefaultCaptionStyle(captionAnimationStyleName(captionAnimationId(animationStyle)));
}

// ─── Build a single subtitle ─────────────────────────────────────────────────

/**
 * Build a single Subtitle object from a group of words, with word-level
 * timestamps for karaoke-style animations.
 */
export function buildSubtitle(
	words: SubtitleWordInput[],
	clipStartTime: number,
	animationStyle: CaptionAnimationStyle | string = "karaoke",
	captionStyle?: CaptionStyle,
): Subtitle {
	// No spaces between Chinese or Japanese words (Whisper gives them a character or two each).
	const text = joinCaptionWords(words.map((w) => w.text));

	const cs: CaptionStyle = captionStyle ?? defaultCaptionStyle(animationStyle);

	// A word stays the current one until the next starts: the renderers highlight
	// (or, word by word, show) only a word whose span holds the time, and a word
	// ends at its sound, so a pause inside the cue would blank it.
	const subtitleWords: SubtitleWord[] = words.map((w, i) => {
		const next = words[i + 1];
		const end = next && next.start > w.end ? next.start : w.end;
		return { text: w.text, startTime: clipStartTime + w.start, endTime: clipStartTime + end };
	});

	return {
		id: `auto-caption-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
		text,
		startTime: clipStartTime + words[0].start,
		endTime: clipStartTime + words[words.length - 1].end,
		style: {
			...DEFAULT_SUBTITLE_STYLE,
			fontFamily: cs.font?.family ?? DEFAULT_SUBTITLE_STYLE.fontFamily,
			fontSize: cs.font?.size ?? DEFAULT_SUBTITLE_STYLE.fontSize,
			color: cs.font?.color ?? DEFAULT_SUBTITLE_STYLE.color,
			highlightColor: cs.active?.font?.color ?? "#efbf04",
			wordsPerLine: cs.display?.wordsPerLine ?? WORDS_PER_LINE,
			linesToShow: cs.display?.lines ?? LINES_TO_SHOW,
			position: (cs.align?.vertical === "middle" ? "center" : cs.align?.vertical as "top" | "center" | "bottom") ?? DEFAULT_SUBTITLE_STYLE.position,
		},
		words: subtitleWords,
		animationStyle: captionAnimationId(animationStyle) as CaptionAnimationStyle,
		captionStyle: cs,
	};
}
