/**
 * Look for a bonus page and the opt-in form we render.
 * A null theme keeps the default dark page.
 * An embedded HighLevel or beehiiv form is their page, so this theme does not restyle it.
 */

import { ALL_FONTS } from "@/lib/fonts/categories";
import { STANDALONE_DARK, STANDALONE_FONT } from "@/lib/theme/standalone-page";

export const PAGE_FONTS = ALL_FONTS;

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
/**
 * The built-in catalogue only, on purpose. A font pack's family
 * (lib/fonts/font-packs.ts) lives in the editor page that registered it; the
 * public page this theme styles is rendered on the server and loads its fonts
 * from one Google Fonts stylesheet (googleFontHref). A family Google does not
 * have makes that whole request fail, so the other font of the page is lost
 * with it, and the page has no file to draw the pack's family from anyway. A
 * brand guide that names one therefore keeps the page's default font
 * (themeFromBrandGuide), and a page style that names one is refused. The
 * family is also written into CSS and a URL here, so it is never taken as typed.
 */
const FONT_SET = new Set(ALL_FONTS);
const SYSTEM_FONTS = new Set([
	"Arial",
	"Helvetica",
	"Times New Roman",
	"Georgia",
	"Verdana",
]);

export type PageTheme = {
	background: string;
	text: string;
	muted: string;
	card: string;
	border: string;
	button: string;
	buttonText: string;
	headingFont: string;
	bodyFont: string;
	headingSize: number;
	bodySize: number;
};

export const DEFAULT_PAGE_THEME: PageTheme = {
	background: STANDALONE_DARK.page,
	text: STANDALONE_DARK.text,
	muted: STANDALONE_DARK.muted,
	card: STANDALONE_DARK.surface,
	border: STANDALONE_DARK.border,
	button: STANDALONE_DARK.text,
	buttonText: STANDALONE_DARK.page,
	headingFont: "Inter",
	bodyFont: "Inter",
	headingSize: 24,
	bodySize: 16,
};

export type PageChrome = {
	background: string;
	text: string;
	muted: string;
	intro: string;
	card: string;
	border: string;
	formBorder: string;
	button: string;
	buttonText: string;
	bodyFont: string;
	headingFont: string;
	headingSize: string;
	bodySize: string;
	fontTag: string;
};

type BrandGuideLike = {
	colors?: {
		primary?: string;
		secondary?: string;
		accent?: string;
		accent2?: string;
	};
	fonts?: {
		heading?: { family?: string; size?: number; color?: string };
		body?: { family?: string; size?: number; color?: string };
	};
};

function hexOr(raw: string | undefined, fallback: string): string {
	if (!raw || !HEX_RE.test(raw)) return fallback;
	return raw.toLowerCase();
}

function fontOr(raw: string | undefined, fallback: string): string {
	if (!raw || !FONT_SET.has(raw)) return fallback;
	return raw;
}

function sizeOr(
	raw: number | undefined,
	fallback: number,
	min: number,
	max: number,
): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
	const rounded = Math.round(raw);
	if (rounded < min || rounded > max) return fallback;
	return rounded;
}

export function contrastText(hex: string): string {
	const n = Number.parseInt(hex.slice(1), 16);
	const r = (n >> 16) & 255;
	const g = (n >> 8) & 255;
	const b = n & 255;
	const y = (r * 299 + g * 587 + b * 114) / 1000;
	return y > 150 ? STANDALONE_DARK.page : STANDALONE_DARK.onAccent;
}

/** Copies the colors and fonts that make sense on a web page. */
export function themeFromBrandGuide(guide: BrandGuideLike): PageTheme {
	const button = hexOr(guide.colors?.primary, DEFAULT_PAGE_THEME.button);
	return {
		background: hexOr(guide.colors?.secondary, DEFAULT_PAGE_THEME.background),
		text: hexOr(guide.fonts?.body?.color, DEFAULT_PAGE_THEME.text),
		muted: hexOr(guide.colors?.accent2, DEFAULT_PAGE_THEME.muted),
		card: hexOr(guide.colors?.accent, DEFAULT_PAGE_THEME.card),
		border: hexOr(guide.colors?.accent2, DEFAULT_PAGE_THEME.border),
		button,
		buttonText: contrastText(button),
		headingFont: fontOr(
			guide.fonts?.heading?.family,
			DEFAULT_PAGE_THEME.headingFont,
		),
		bodyFont: fontOr(guide.fonts?.body?.family, DEFAULT_PAGE_THEME.bodyFont),
		headingSize: sizeOr(guide.fonts?.heading?.size, 24, 14, 64),
		bodySize: sizeOr(guide.fonts?.body?.size, 16, 12, 28),
	};
}

function readHex(raw: unknown, fallback: string): string | null {
	if (raw === undefined) return fallback;
	if (typeof raw !== "string" || !HEX_RE.test(raw.trim())) return null;
	return raw.trim().toLowerCase();
}

function readFont(raw: unknown, fallback: string): string | null {
	if (raw === undefined) return fallback;
	if (typeof raw !== "string" || !FONT_SET.has(raw.trim())) return null;
	return raw.trim();
}

function readSize(
	raw: unknown,
	fallback: number,
	min: number,
	max: number,
): number | null {
	if (raw === undefined || raw === "") return fallback;
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return null;
	const rounded = Math.round(n);
	if (rounded < min || rounded > max) return null;
	return rounded;
}

export function parsePageTheme(
	raw: unknown,
): { ok: true; value: PageTheme | null } | { ok: false; error: string } {
	if (raw == null) return { ok: true, value: null };
	if (typeof raw !== "object" || Array.isArray(raw))
		return { ok: false, error: "Page style must be colors and fonts" };
	const row = raw as Record<string, unknown>;
	const background = readHex(row.background, DEFAULT_PAGE_THEME.background);
	const text = readHex(row.text, DEFAULT_PAGE_THEME.text);
	const muted = readHex(row.muted, DEFAULT_PAGE_THEME.muted);
	const card = readHex(row.card, DEFAULT_PAGE_THEME.card);
	const border = readHex(row.border, DEFAULT_PAGE_THEME.border);
	const button = readHex(row.button, DEFAULT_PAGE_THEME.button);
	const buttonText = readHex(row.buttonText, DEFAULT_PAGE_THEME.buttonText);
	const headingFont = readFont(row.headingFont, DEFAULT_PAGE_THEME.headingFont);
	const bodyFont = readFont(row.bodyFont, DEFAULT_PAGE_THEME.bodyFont);
	const headingSize = readSize(row.headingSize, 24, 14, 64);
	const bodySize = readSize(row.bodySize, 16, 12, 28);
	if (
		!background ||
		!text ||
		!muted ||
		!card ||
		!border ||
		!button ||
		!buttonText ||
		!headingFont ||
		!bodyFont ||
		headingSize == null ||
		bodySize == null
	)
		return {
			ok: false,
			error:
				"Page style needs a #hex color, a listed font, and a size in range",
		};
	return {
		ok: true,
		value: {
			background,
			text,
			muted,
			card,
			border,
			button,
			buttonText,
			headingFont,
			bodyFont,
			headingSize,
			bodySize,
		},
	};
}

export function pageThemeFromRow(raw: unknown): PageTheme | null {
	const parsed = parsePageTheme(raw);
	return parsed.ok ? parsed.value : null;
}

function cssFamily(family: string): string {
	return `'${family.replace(/'/g, "")}', system-ui, sans-serif`;
}

function googleFontHref(theme: PageTheme): string | null {
	const families = [...new Set([theme.headingFont, theme.bodyFont])].filter(
		(family) => !SYSTEM_FONTS.has(family),
	);
	if (families.length === 0) return null;
	const query = families
		.map(
			(family) =>
				`family=${encodeURIComponent(family).replace(/%20/g, "+")}:wght@400;600;700`,
		)
		.join("&");
	return `https://fonts.googleapis.com/css2?${query}&display=swap`;
}

/** CSS values for the public page. Null keeps the current default look. */
export function pageChrome(theme: PageTheme | null): PageChrome {
	if (!theme) {
		return {
			background: DEFAULT_PAGE_THEME.background,
			text: DEFAULT_PAGE_THEME.text,
			muted: DEFAULT_PAGE_THEME.muted,
			intro: DEFAULT_PAGE_THEME.muted,
			card: DEFAULT_PAGE_THEME.card,
			border: DEFAULT_PAGE_THEME.border,
			formBorder: STANDALONE_DARK.borderStrong,
			button: DEFAULT_PAGE_THEME.button,
			buttonText: DEFAULT_PAGE_THEME.buttonText,
			bodyFont: STANDALONE_FONT,
			headingFont: STANDALONE_FONT,
			headingSize: "1.5rem",
			bodySize: "1rem",
			fontTag: "",
		};
	}
	const href = googleFontHref(theme);
	return {
		background: theme.background,
		text: theme.text,
		muted: theme.muted,
		intro: theme.muted,
		card: theme.card,
		border: theme.border,
		formBorder: theme.border,
		button: theme.button,
		buttonText: theme.buttonText,
		bodyFont: cssFamily(theme.bodyFont),
		headingFont: cssFamily(theme.headingFont),
		headingSize: `${theme.headingSize}px`,
		bodySize: `${theme.bodySize}px`,
		fontTag: href ? `<link rel="stylesheet" href="${href}">` : "",
	};
}
