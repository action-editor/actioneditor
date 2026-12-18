/**
 * The site's design: the colours, fonts, logo,
 * share picture and icons its owner sets in /admin → Design, kept as one
 * `design` row in `site_settings` (lib/site/settings.ts). Pure: no server
 * code, so the Design tab's preview uses the same functions as the pages.
 *
 * Every value is optional: null is the site's built-in look, so a site that
 * has saved nothing looks as it always did.
 *
 * Public pages (the homepage, site pages, member pages: everything styled by
 * components/guest-editor/guest-landing-css.ts) read the colours as CSS
 * variables, `--ae-*` (DESIGN_VARS), each with its built-in value as the
 * fallback; {@link designCss} prints the ones this site sets.
 */

import { fontsAreEmpty, NO_FONTS, type SiteFonts, sanitizeSiteFonts } from "@/lib/site/design-fonts";
import { STANDALONE_LIGHT as L, STANDALONE_MARKETING as M } from "@/lib/theme/standalone-page";

/** The colours an owner can set. Light only for now (owner, 2026-12-17). */
export const DESIGN_COLORS = ["accent", "brand", "page", "surface", "text", "muted", "border"] as const;
export type DesignColor = (typeof DESIGN_COLORS)[number];

export interface SiteDesign {
	/** "#rrggbb", or null for the built-in colour. */
	colors: Record<DesignColor, string | null>;
	/** The body and heading fonts of public pages (lib/site/design-fonts.ts). */
	fonts: SiteFonts;
	/** The site's logo: headers without one of their own show it (else the site's name as text). */
	logo: string | null;
	/** The picture link previews show for a page without its own. */
	sharePicture: string | null;
	/** The tab icon and app icons, made in the owner's browser from one square picture. Null: the built-in icon. */
	icons: SiteIcons | null;
}

/** PNG copies of one square picture at the sizes browsers and phones ask for. */
export interface SiteIcons {
	png32: string;
	png180: string;
	png192: string;
	png512: string;
}
export const ICON_SIZES = [32, 180, 192, 512] as const;

export const NO_DESIGN: Readonly<SiteDesign> = Object.freeze({
	colors: Object.freeze({ accent: null, brand: null, page: null, surface: null, text: null, muted: null, border: null }),
	fonts: NO_FONTS,
	logo: null,
	sharePicture: null,
	icons: null,
});

/** A picture's address as kept: https with nothing that ends a CSS `url("…")` or an attribute, or a path on this site. */
const PICTURE_URL = /^(https:\/\/|\/(?!\/))[^\s"'()<>\\]{1,1000}$/;
export function cleanPictureUrl(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const v = raw.trim();
	return PICTURE_URL.test(v) ? v : null;
}

function cleanIcons(raw: unknown): SiteIcons | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const icons = { png32: cleanPictureUrl(r.png32), png180: cleanPictureUrl(r.png180), png192: cleanPictureUrl(r.png192), png512: cleanPictureUrl(r.png512) };
	return icons.png32 && icons.png180 && icons.png192 && icons.png512 ? (icons as SiteIcons) : null;
}

/** The built-in public-page colours, which an unset colour keeps. */
export const BUILT_IN_COLORS: Readonly<Record<DesignColor, string>> = Object.freeze({
	accent: M.solid,
	brand: M.brand,
	page: L.page,
	surface: L.surface,
	text: L.text,
	muted: L.muted,
	border: L.border,
});

/** What each colour is for, in the owner's words (the Design tab's labels). */
export const DESIGN_COLOR_LABELS: Readonly<Record<DesignColor, { label: string; help: string }>> = Object.freeze({
	accent: { label: "Accent", help: "Buttons, links and highlights on your pages, and the app's accent colour." },
	brand: { label: "Brand", help: "The app's main buttons and the live dot on your pages." },
	page: { label: "Page background", help: "Behind the blocks of your pages." },
	surface: { label: "Panels", help: "Cards and the space around your pages." },
	text: { label: "Text", help: "Headings and body text." },
	muted: { label: "Secondary text", help: "Captions, notes and smaller print." },
	border: { label: "Lines", help: "Borders and dividers." },
});

/**
 * The CSS variables public pages read, and the built-in value each falls back
 * to. The derived ones (hover, link, tint…) follow from the colours set.
 */
export const DESIGN_VARS = {
	page: ["--ae-page", L.page],
	surface: ["--ae-surface", L.surface],
	surfaceRaised: ["--ae-surface-raised", L.surfaceRaised],
	border: ["--ae-border", L.border],
	borderStrong: ["--ae-border-strong", L.borderStrong],
	text: ["--ae-text", L.text],
	muted: ["--ae-muted", L.muted],
	accent: ["--ae-accent", M.solid],
	accentHover: ["--ae-accent-hover", M.solidHover],
	onAccent: ["--ae-on-accent", L.onAccent],
	link: ["--ae-link", M.text],
	tint: ["--ae-tint", M.tint],
	/** The plan card's bullets: a soft form of the accent. */
	bullet: ["--ae-bullet", M.textOnDark],
	brand: ["--ae-brand", M.brand],
} as const satisfies Record<string, readonly [string, string]>;
export type DesignVar = keyof typeof DESIGN_VARS;

/** `var(--ae-x, built-in)`: what the public stylesheet writes in place of a colour. */
export function designVar(name: DesignVar): string {
	const [variable, fallback] = DESIGN_VARS[name];
	return `var(${variable},${fallback})`;
}

const HEX = /^#[0-9a-f]{6}$/;

/** "#RGB" or "#RRGGBB" (any case) as "#rrggbb", else null. */
export function normalizeHex(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	let v = raw.trim().toLowerCase();
	if (/^#[0-9a-f]{3}$/.test(v)) v = `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
	return HEX.test(v) ? v : null;
}

/** Pure: the design `raw` holds, unknown or broken parts left at the built-in look; undefined when it is not an object. */
export function sanitizeSiteDesign(raw: unknown): SiteDesign | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const given = (raw as { colors?: unknown }).colors;
	const fonts = sanitizeSiteFonts((raw as { fonts?: unknown }).fonts);
	const colors = { ...NO_DESIGN.colors } as Record<DesignColor, string | null>;
	if (given && typeof given === "object" && !Array.isArray(given)) {
		for (const key of DESIGN_COLORS) colors[key] = normalizeHex((given as Record<string, unknown>)[key]);
	}
	const r = raw as Record<string, unknown>;
	return { colors, fonts, logo: cleanPictureUrl(r.logo), sharePicture: cleanPictureUrl(r.sharePicture), icons: cleanIcons(r.icons) };
}

/** True when nothing is set: the built-in look. */
export function designIsEmpty(design: SiteDesign | null | undefined): boolean {
	return (
		!design ||
		(DESIGN_COLORS.every((k) => !design.colors[k]) && fontsAreEmpty(design.fonts) && !design.logo && !design.sharePicture && !design.icons)
	);
}

// ---- Colour arithmetic (sRGB hex) ----

function rgb(hex: string): [number, number, number] {
	return [Number.parseInt(hex.slice(1, 3), 16), Number.parseInt(hex.slice(3, 5), 16), Number.parseInt(hex.slice(5, 7), 16)];
}

function hexOf([r, g, b]: [number, number, number]): string {
	return `#${[r, g, b].map((c) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, "0")).join("")}`;
}

/** `a` mixed with `b`, `t` of the way to `b` (0 to 1). */
export function mixHex(a: string, b: string, t: number): string {
	const x = rgb(a);
	const y = rgb(b);
	return hexOf([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}

/** WCAG relative luminance. */
export function luminance(hex: string): number {
	const [r, g, b] = rgb(hex).map((c) => {
		const s = c / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio, 1 to 21. */
export function contrast(a: string, b: string): number {
	const la = luminance(a);
	const lb = luminance(b);
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Black or white, whichever reads better on `background`. */
export function textOn(background: string): string {
	return contrast(background, "#ffffff") >= contrast(background, "#000000") ? "#ffffff" : "#000000";
}

/** `color` moved toward `toward` in small steps until it reaches `ratio` against `background` (or `toward` itself). */
function untilReadable(color: string, background: string, ratio: number): string {
	const toward = luminance(background) > 0.5 ? "#000000" : "#ffffff";
	for (let t = 0; t <= 1.0001; t += 0.05) {
		const c = mixHex(color, toward, t);
		if (contrast(c, background) >= ratio) return c;
	}
	return toward;
}

/** Normal text needs 4.5:1 (WCAG AA). */
export const READABLE = 4.5;

/** The public pages' colours for this design: each set colour and what follows from it. Only set or derived ones. */
export function designColors(design: SiteDesign): Partial<Record<DesignVar, string>> {
	const c = design.colors;
	const out: Partial<Record<DesignVar, string>> = {};
	const page = c.page ?? BUILT_IN_COLORS.page;
	const text = c.text ?? BUILT_IN_COLORS.text;
	if (c.page) out.page = c.page;
	if (c.surface) {
		out.surface = c.surface;
		out.surfaceRaised = mixHex(c.surface, text, 0.06);
	}
	if (c.text) out.text = c.text;
	if (c.muted) out.muted = c.muted;
	if (c.border) {
		out.border = c.border;
		out.borderStrong = mixHex(c.border, text, 0.08);
	}
	if (c.brand) out.brand = c.brand;
	if (c.accent) {
		out.accent = c.accent;
		out.onAccent = textOn(c.accent);
		out.accentHover = mixHex(c.accent, out.onAccent === "#ffffff" ? "#000000" : "#ffffff", 0.1);
	}
	// Links and the eyebrow's tint depend on the page behind them too.
	if (c.accent || c.page) {
		const accent = c.accent ?? BUILT_IN_COLORS.accent;
		out.link = untilReadable(accent, page, READABLE);
		out.tint = mixHex(page, accent, 0.1);
		out.bullet = mixHex(accent, page, 0.45);
	}
	return out;
}

/** The `:root` rule that sets this design's variables, or "" for the built-in look. */
export function designCss(design: SiteDesign | null | undefined): string {
	if (!design) return "";
	const vars = Object.entries(designColors(design)).map(([k, v]) => `${DESIGN_VARS[k as DesignVar][0]}:${v}`);
	return vars.length ? `:root{${vars.join(";")}}` : "";
}

/** One pair of colours that do not read together. */
export interface DesignProblem {
	message: string;
	ratio: number;
}

/**
 * The pairs that would be hard to read (under 4.5:1), which the Design tab
 * warns about. A warning only: the owner may save them (owner, 2026-12-17).
 * Links are made readable on their own and are not checked; neither are lines,
 * which are not text.
 */
export function designProblems(design: SiteDesign): DesignProblem[] {
	const c = design.colors;
	const page = c.page ?? BUILT_IN_COLORS.page;
	const surface = c.surface ?? BUILT_IN_COLORS.surface;
	const text = c.text ?? BUILT_IN_COLORS.text;
	const muted = c.muted ?? BUILT_IN_COLORS.muted;
	const accent = c.accent ?? BUILT_IN_COLORS.accent;
	const out: DesignProblem[] = [];
	const check = (fg: string, bg: string, message: string) => {
		const ratio = contrast(fg, bg);
		if (ratio < READABLE) out.push({ message, ratio: Math.round(ratio * 100) / 100 });
	};
	if (c.text || c.page) check(text, page, "Text on the page background");
	if (c.text || c.surface) check(text, surface, "Text on panels");
	if (c.muted || c.page) check(muted, page, "Secondary text on the page background");
	if (c.muted || c.surface) check(muted, surface, "Secondary text on panels");
	if (c.accent) check(textOn(accent), accent, "Button text on the accent colour");
	return out;
}
