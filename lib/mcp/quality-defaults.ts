/**
 * lib/mcp/quality-defaults.ts — Quality rules the editor runtime enforces, so
 * they do not depend on a model reading a tool description.
 *
 * A small model passes `fontSize: 24` on a 4K canvas, takes the cheap tier for
 * a keeper and never reads the canvas size back to the user. Prose that warns
 * against each of those is read by the models that needed it least. Here the
 * handler corrects the call, or reports what it got, and says so in the result.
 *
 * Pure and dependency-free apart from two modules that are also pure: the
 * browser handlers (packages/actioneditor-editor/services/mcp-editor-ops.ts) and the
 * server (lib/mcp/ai-scene-server.ts, lib/mcp/workflow.ts) apply the same rule,
 * and test/mcp-quality-defaults.test.ts holds them to it.
 */

import { CAPTION_MIN_PCT, getPreset, STYLE_PRESETS, type StylePreset } from "./presets";
import { normalizeRatioId, RESOLUTION_SHORT_SIDE } from "./video-format";

// ── captions ─────────────────────────────────────────────────────────────────

/**
 * Default karaoke/caption size in canvas pixels, about 4.4% of the short side:
 * near the TikTok-style 48px at 1080p and 96px at 4K. A fixed 24px looked fine
 * in the editor chrome and vanished on a 4K export. The 28px floor keeps odd
 * tiny canvases readable.
 */
export function defaultCaptionFontSize(width: number, height: number): number {
	const short = Math.min(width, height);
	return Math.max(28, Math.round((short * 48) / 1080));
}

/** Smallest caption kept as asked: CAPTION_MIN_PCT (4%) of the short side, in pixels. */
export function captionFontSizeFloor(width: number, height: number): number {
	return CAPTION_MIN_PCT * Math.min(width, height);
}

/** What a caption handler did to a size it would not keep. */
export interface FontSizeCorrection {
	from: number;
	to: number;
	reason: string;
}

/** A number, or a string that is one; anything else counts as omitted. */
function requestedSize(v: unknown): number | undefined {
	if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
	if (typeof v === "string" && v.trim()) {
		const n = Number(v);
		return Number.isFinite(n) ? n : undefined;
	}
	return undefined;
}

/**
 * The caption size a handler should use for `requested` on this canvas.
 *
 * Omitted: the resolution-aware default, as before. Under the floor: that same
 * default, plus `corrected` for the tool result, because a size the export
 * renders as a smudge is never what the caller meant. Anything else: the
 * caller's size, rounded to whole pixels.
 *
 * The floor is compared in whole pixels, as sizes are applied: a preset sized
 * at exactly 4% (youtube-landscape) gives round(86.4) = 86 on a 4K canvas,
 * which is the floor, not under it.
 */
export function resolveCaptionFontSize(
	requested: unknown,
	canvas: { width: number; height: number },
): { fontSize: number; corrected?: FontSizeCorrection } {
	const { width, height } = canvas;
	const fallback = defaultCaptionFontSize(width, height);
	const asked = requestedSize(requested);
	if (asked === undefined) return { fontSize: fallback };
	const floor = Math.round(captionFontSizeFloor(width, height));
	if (Math.round(asked) >= floor) return { fontSize: Math.round(asked) };
	const short = Math.min(width, height);
	return {
		fontSize: fallback,
		corrected: {
			from: asked,
			to: fallback,
			reason: `${asked}px is under ${Math.round(CAPTION_MIN_PCT * 100)}% of the ${short}px short side of this ${width}x${height} canvas (${floor}px) and would be unreadable in the export, so the resolution-aware default ${fallback}px was used.`,
		},
	};
}

// ── canvas ───────────────────────────────────────────────────────────────────

/** The canvas as a tool result reports it, so a model can read it back to the user. */
export interface CanvasSummary {
	/** Preset id ("9:16"), or the reduced "w:h" for a shape we do not preset. */
	ratio: string;
	width: number;
	height: number;
	/** Tier id ("1080p", "4k"), or "custom" when the short side is not a tier. */
	resolution: string;
}

/**
 * Name a canvas the way video_format_resolve names explicit pixels.
 *
 * `decided` is the resolver's own answer (editor_begin, template_author). It
 * wins only when it describes these exact pixels; a loaded template
 * (editor_open) has no answer and is named from its pixels.
 */
export function canvasSummary(
	width: number,
	height: number,
	decided?: {
		width?: number;
		height?: number;
		ratio?: string;
		resolution?: string;
	} | null,
): CanvasSummary {
	const w = Math.round(width);
	const h = Math.round(height);
	if (
		decided?.ratio &&
		decided.resolution &&
		decided.width === w &&
		decided.height === h
	) {
		return { ratio: decided.ratio, width: w, height: h, resolution: decided.resolution };
	}
	const short = Math.min(w, h);
	const resolution =
		Object.keys(RESOLUTION_SHORT_SIDE).find(
			(id) => RESOLUTION_SHORT_SIDE[id] === short,
		) ?? "custom";
	const ratio = (w > 0 && h > 0 ? normalizeRatioId(`${w}:${h}`) : null) ?? "unknown";
	return { ratio, width: w, height: h, resolution };
}

/**
 * The style preset whose platform UI this canvas sits under, for safe-area
 * checks: the house default (shorts) when the shape fits it, else the first
 * preset with the same shape, else the default.
 */
export function presetForCanvas(width?: number, height?: number): StylePreset {
	const fallback = getPreset();
	if (!width || !height || width <= 0 || height <= 0) return fallback;
	const value = width / height;
	const fits = (p: StylePreset) => {
		const [w, h] = p.ratio.split(":").map(Number);
		// The same slack video-format.ts allows for rounding.
		return Math.abs(value - w / h) <= 0.02;
	};
	if (fits(fallback)) return fallback;
	return STYLE_PRESETS.find(fits) ?? fallback;
}

// ── talking portrait ─────────────────────────────────────────────────────────

/** editor_generate_portrait tiers: 256px preview or 512px quality. */
export type PortraitQuality = "preview" | "quality";

/**
 * Every editor_generate_portrait call is a talking clip (script is required),
 * and a talking face at 256px reads as broken next to anything else on the
 * timeline. 512px is the default; preview stays opt-in for a throwaway check.
 */
export const PORTRAIT_DEFAULT_QUALITY: PortraitQuality = "quality";

export function portraitQuality(raw: unknown): PortraitQuality {
	return typeof raw === "string" && raw.trim().toLowerCase() === "preview"
		? "preview"
		: PORTRAIT_DEFAULT_QUALITY;
}

// ── talking-scene sampler tier ───────────────────────────────────────────────

/** The sampler tiers editor_animate_scene and editor_ai_scene share. */
export type SceneQualityTier = "draft" | "standard" | "final";

/**
 * editor_ai_scene's `quality` as the tier the generation carries, or undefined
 * to leave it to the worker (standard when the hop speaks, draft for motion only).
 *
 * The old fast|full names keep working and are folded into the new ones, so one
 * vocabulary reaches the segment rows. Every layer below already reads the new
 * names: /api/ai-content parses them (parseSceneQuality), ai-content-run puts
 * them on the editor_animate_scene job, and the worker runs draft as the old
 * fast path (12 steps, draft LoRA), standard as the old full path (20 steps),
 * and final as 30 steps with CFG 3.5 (workers/ai-image-video/src/comfy-jobs.mjs
 * wanQualityForSpeech; _wan_quality_steps / _wan_quality_cfg in the Comfy
 * nodes). final also gets the 2x Real-ESRGAN pass: the job's quality is stamped
 * on the segment row and chainFinalUpscale (lib/ai-content/run.ts) queues
 * editor_upscale_video when the hop finishes. No tier needs a fallback here.
 */
export function aiSceneQuality(raw: unknown): SceneQualityTier | undefined {
	if (typeof raw !== "string") return undefined;
	const q = raw.trim().toLowerCase();
	if (q === "draft" || q === "standard" || q === "final") return q;
	if (q === "fast") return "draft";
	if (q === "full") return "standard";
	return undefined;
}
