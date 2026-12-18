/**
 * Captions follow the Look. The karaoke caption style and the motion
 * graphics read as one system when the highlight colour, plate and face come
 * from the same `lookStyle`. Pure.
 *
 * Wiring note for the lead: the karaoke cue style is built in
 * `packages/actioneditor-editor/services/caption-generation.ts` → `defaultCaptionStyle(project, animationStyle)`
 * (font.family "Open Sans", active.font.color "#efbf04", background.color
 * "#000000"). When a deck or project carries a Look, spread
 * `captionStyleForLook(look, brand)` over that result there:
 *   font.family ← fontFamily, font.weight ← fontWeight,
 *   active.font.color ← highlightColor, background.color ← plateColor
 * (`plateColor` may be an rgba() string; the caption background takes its own
 * opacity, so pass `plateRgb` when the renderer wants a hex).
 * The ShotStack-side subtitle defaults live in `lib/caption/subtitle-builder.ts`
 * (`DEFAULT_SUBTITLE_SETTINGS.highlightColor`); the same four fields apply.
 */

import type { BrandGuide } from "@/lib/pipeline/brand-guide";
import { DEFAULT_LOOK, isLook, type Look, lookStyle } from "./motion";

export interface CaptionLookStyle {
	fontFamily: string;
	fontWeight: number;
	highlightColor: string;
	/** May be rgba(); see `plateRgb` for a hex the caption background can take. */
	plateColor: string;
	/** The plate as #rrggbb, with its alpha separately. */
	plateRgb: string;
	plateOpacity: number;
}

function rgbaToHex(color: string): { hex: string; alpha: number } {
	const m = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)/i);
	if (m) {
		const to = (n: string) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, "0");
		return { hex: `#${to(m[1])}${to(m[2])}${to(m[3])}`, alpha: m[4] != null ? Math.max(0, Math.min(1, Number(m[4]))) : 1 };
	}
	if (/^#[0-9a-f]{6}$/i.test(color)) return { hex: color.toLowerCase(), alpha: 1 };
	if (/^#[0-9a-f]{3}$/i.test(color)) {
		const [r, g, b] = color.slice(1).split("");
		return { hex: `#${r}${r}${g}${g}${b}${b}`.toLowerCase(), alpha: 1 };
	}
	return { hex: "#000000", alpha: 0.7 };
}

/** The caption style a Look (and the brand on top of it) decides. */
export function captionStyleForLook(look: Look | string | null | undefined, brand?: BrandGuide | null): CaptionLookStyle {
	const chosen: Look = isLook(look) ? look : (brand?.look ?? DEFAULT_LOOK);
	const captions = lookStyle(chosen, brand).captions;
	const plate = rgbaToHex(captions.plateColor);
	return {
		fontFamily: captions.fontFamily,
		fontWeight: captions.fontWeight,
		highlightColor: captions.highlightColor,
		plateColor: captions.plateColor,
		plateRgb: plate.hex,
		plateOpacity: plate.alpha,
	};
}
