import { isKnownFontFamily } from "@/lib/fonts/font-packs";
import { contrastText } from "@/lib/theme/page-theme";
import type { ImageTemplatePlan, ResolvedLook } from "./types";

export type BrandGuideChoice = {
	field?: string;
	accent?: string;
	headingFont?: string;
	bodyFont?: string;
	logoUrl?: string;
};

/**
 * A guide's family when this code knows it: the built-in catalogue, a font
 * pack registered in this page, or a plain name the caller vouches for in
 * `knownFonts` (lib/fonts/font-packs.ts `isKnownFontFamily`; a server has no
 * packs of its own). Anything else falls back to the guess from the still.
 */
function knownFont(raw: string | undefined, fallback: string, knownFonts?: Iterable<string> | null): string {
	if (isKnownFontFamily(raw, knownFonts)) return raw;
	return fallback;
}

/** Closest families in the editor font list for a short vision hint. */
export function closestFonts(hint: string): { heading: string; body: string } {
	const text = hint.toLowerCase();
	if (/mono|code/.test(text)) return { heading: "Roboto Mono", body: "Roboto Mono" };
	if (/script|hand|marker/.test(text)) {
		return { heading: "Permanent Marker", body: "Inter" };
	}
	if (/serif/.test(text)) return { heading: "Playfair Display", body: "Lora" };
	if (/condensed|poster|impact/.test(text)) {
		return { heading: "Anton", body: "Archivo Black" };
	}
	return { heading: "Archivo Black", body: "Inter" };
}

/**
 * Keep the colors read off the still, or replace them with a chosen project
 * guide. A missing guide field falls back to the still.
 */
export function resolveLook(
	plan: ImageTemplatePlan,
	guide: BrandGuideChoice | null,
	opts?: { knownFonts?: Iterable<string> | null },
): ResolvedLook {
	const guessed = closestFonts(plan.fontHint);
	const field = guide?.field || plan.fieldColor;
	const accent = guide?.accent || plan.accentColor;
	return {
		field,
		accent,
		headingFont: knownFont(guide?.headingFont, guessed.heading, opts?.knownFonts),
		bodyFont: knownFont(guide?.bodyFont, guessed.body, opts?.knownFonts),
		logoUrl: guide?.logoUrl?.trim() ?? "",
		textOnField: contrastText(field),
		textOnAccent: contrastText(accent),
	};
}
