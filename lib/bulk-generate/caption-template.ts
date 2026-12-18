/**
 * caption-template.ts — Build a "caption-only" ShotStack edit for Bulk Generate.
 *
 * When pipeline-wide Captions are enabled, the vertical planner gets a
 * full-length caption track backed by a template that contains a single
 * `rich-caption` clip styled from the pipeline caption settings. The user can
 * open this template (or a per-ratio copy) in the OpenReel editor to reposition
 * the caption for each aspect ratio.
 *
 * The rich-caption asset carries the caption style on the fields the
 * template-converter importer reads (font / active / background / stroke /
 * shadow / display / align …) so it round-trips into an editable caption. The
 * caption text itself is sourced at render time from a `{{ CAPTION_SRT_0 }}`
 * merge placeholder (the existing caption pipeline fills the SRT).
 */

import {
	buildCaptionStyleFromSettings,
	type SubtitleSettings,
} from "@/lib/caption/subtitle-builder";
import {
	CAPTION_SRT_PREFIX,
	writeCaptionMeta,
} from "@/lib/caption/srt";
import type { ShotstackEdit } from "./combine";

/** Vertical position → ShotStack clip `offset.y` (height fraction, +y = up). */
const CAPTION_OFFSET_Y_BY_POSITION: Record<string, number> = {
	top: 0.35,
	center: 0,
	middle: 0,
	bottom: -0.35,
};

/** Recursively drop undefined/null values and any object that becomes empty. */
function compact(obj: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (v === undefined || v === null) continue;
		if (typeof v === "object" && !Array.isArray(v)) {
			const nested = compact(v as Record<string, unknown>);
			if (Object.keys(nested).length > 0) out[k] = nested;
		} else {
			out[k] = v;
		}
	}
	return out;
}

/** Default caption template canvas (portrait) when no ratio is specified. */
export const DEFAULT_CAPTION_TEMPLATE_SIZE = { width: 1080, height: 1920 };

/**
 * Build a caption-only ShotStack edit from pipeline caption settings. The clip
 * `length` is nominal (generation stretches it to the full combined duration);
 * `dims` sizes the output canvas so the editor shows the correct aspect ratio.
 */
export function buildCaptionOnlyEdit(
	settings: SubtitleSettings,
	dims: { width: number; height: number } = DEFAULT_CAPTION_TEMPLATE_SIZE,
	opts: { length?: number } = {},
): ShotstackEdit {
	const captionStyle = buildCaptionStyleFromSettings(settings);
	const asset: Record<string, unknown> = {
		type: "rich-caption",
		src: `{{ ${CAPTION_SRT_PREFIX}0 }}`,
	};

	const setStyle = (key: string, merged: Record<string, unknown>): void => {
		const c = compact(merged);
		if (Object.keys(c).length > 0) asset[key] = c;
	};

	if (captionStyle.font) {
		setStyle("font", {
			family: captionStyle.font.family,
			size: captionStyle.font.size,
			color: captionStyle.font.color,
			weight: captionStyle.font.weight,
			opacity: captionStyle.font.opacity,
			background: captionStyle.font.background,
			backgroundOpacity: captionStyle.font.backgroundOpacity,
		});
	}
	if (captionStyle.active) {
		setStyle("active", {
			font: { ...(captionStyle.active.font ?? {}) },
			stroke: { ...(captionStyle.active.stroke ?? {}) },
		});
	}
	if (captionStyle.stroke) setStyle("stroke", { ...captionStyle.stroke });
	if (captionStyle.shadow) setStyle("shadow", { ...captionStyle.shadow });
	if (captionStyle.background) setStyle("background", { ...captionStyle.background });
	if (captionStyle.padding) setStyle("padding", { ...captionStyle.padding });
	if (captionStyle.animation) setStyle("animation", { ...captionStyle.animation });
	if (captionStyle.display) setStyle("display", { ...captionStyle.display });
	if (captionStyle.align) {
		// offsetX/offsetY are OpenReel-only free-drag placement (mapped to the clip
		// `offset`), not valid ShotStack RichTextAlignment keys — omit them here.
		const { offsetX: _ox, offsetY: _oy, ...alignRest } =
			captionStyle.align as Record<string, unknown>;
		setStyle("align", { ...alignRest });
	}
	if (captionStyle.border) setStyle("border", { ...captionStyle.border });

	const vertical = String(captionStyle.align?.vertical ?? "bottom");
	const offsetY = CAPTION_OFFSET_Y_BY_POSITION[vertical] ?? CAPTION_OFFSET_Y_BY_POSITION.bottom;

	const length = opts.length && opts.length > 0 ? opts.length : 5;
	const edit: ShotstackEdit = {
		timeline: {
			tracks: [
				{
					clips: [
						{
							asset,
							start: 0,
							length,
							offset: { x: 0, y: offsetY },
						},
					],
				},
			],
		},
		output: { format: "mp4", size: { width: dims.width, height: dims.height } },
	};

	// Seed the inert caption round-trip metadata so the OpenReel editor rebuilds
	// an editable, positionable caption. A couple of placeholder words make the
	// caption visible on the canvas for repositioning; the real text comes from
	// the CAPTION_SRT merge at render time.
	writeCaptionMeta(edit, 0, 0, {
		words: [
			{ text: "Sample", start: 0, end: 0.8 },
			{ text: "caption", start: 0.8, end: 1.6 },
		],
		animationStyle: settings.animationStyle,
		captionStyle,
	});

	return edit;
}
