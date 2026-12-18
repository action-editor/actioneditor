/**
 * The site's fonts: a body font and,
 * if wanted, a heading font, each one of the fonts this site serves itself
 * (public/fonts, third-party/assets.json "site-fonts"), a Google Font by
 * name, or the owner's own font file: one they uploaded (kept by this site,
 * lib/site/design-font-files.ts) or the https address of one hosted
 * elsewhere. Pure: the Design tab and the root route use the same functions.
 *
 * Public pages read them as `--ae-font` and `--ae-heading-font`
 * (components/guest-editor/guest-landing-css.ts); the app keeps its own font.
 * Only the chosen fonts are loaded: an `@font-face` for a bundled one, the
 * Google Fonts stylesheet for a Google one (the visitor's browser then asks
 * Google for it; our server never does).
 */

/** The fonts this site serves itself, each a weight-variable Latin woff2 in public/fonts. */
export const BUNDLED_FONTS = [
	{ id: "inter", name: "Inter", kind: "sans-serif" },
	{ id: "roboto-flex", name: "Roboto Flex", kind: "sans-serif" },
	{ id: "dm-sans", name: "DM Sans", kind: "sans-serif" },
	{ id: "space-grotesk", name: "Space Grotesk", kind: "sans-serif" },
	{ id: "source-serif-4", name: "Source Serif 4", kind: "serif" },
	{ id: "merriweather", name: "Merriweather", kind: "serif" },
	{ id: "lora", name: "Lora", kind: "serif" },
	{ id: "jetbrains-mono", name: "JetBrains Mono", kind: "monospace" },
] as const;
export type BundledFontId = (typeof BUNDLED_FONTS)[number]["id"];

/**
 * The weights asked of Google, tried in this order by the Design tab (the first
 * Google answers is kept): the whole range of a variable font, then regular and
 * bold, then regular alone.
 */
export const GOOGLE_WEIGHTS = ["wght@100..900", "wght@400;700", ""] as const;
export type GoogleWeights = (typeof GOOGLE_WEIGHTS)[number];

/** `url`: an uploaded file's address on this site ({@link fontFileUrl}) or an https address elsewhere. `family`: the owner's name for it. */
export type FontChoice =
	| { source: "bundled"; id: BundledFontId }
	| { source: "google"; family: string; weights: GoogleWeights }
	| { source: "file"; family: string; url: string };

/** Where an uploaded font is kept (`site_settings` row key) and served. */
export const FONT_FILE_KEY_PREFIX = "designFontFile:";
export const MAX_FONT_FILE_BYTES = 500 * 1024;
export function fontFileUrl(hash: string): string {
	return `/api/site/font/${hash}`;
}
const OWN_FILE_URL = /^\/api\/site\/font\/[a-f0-9]{16}$/;
/** An https address with nothing in it that could end a CSS `url("…")`. */
const ELSEWHERE_URL = /^https:\/\/[^\s"'()<>\\]{3,500}$/;

/** A font file's address as kept: one of ours, or https elsewhere; else null. */
export function cleanFontUrl(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const v = raw.trim();
	return OWN_FILE_URL.test(v) || ELSEWHERE_URL.test(v) ? v : null;
}

export interface SiteFonts {
	body: FontChoice | null;
	/** Null: headings use the body font. */
	heading: FontChoice | null;
}

export const NO_FONTS: Readonly<SiteFonts> = Object.freeze({ body: null, heading: null });

/** A Google Fonts family name: letters, digits and spaces, as Google writes them. */
const GOOGLE_FAMILY = /^[A-Za-z0-9][A-Za-z0-9 ]{0,59}$/;

export function cleanGoogleFamily(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const v = raw.trim().replace(/\s+/g, " ");
	return GOOGLE_FAMILY.test(v) ? v : null;
}

function parseChoice(raw: unknown): FontChoice | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (r.source === "bundled") {
		const font = BUNDLED_FONTS.find((f) => f.id === r.id);
		return font ? { source: "bundled", id: font.id } : null;
	}
	if (r.source === "google") {
		const family = cleanGoogleFamily(r.family);
		const weights = (GOOGLE_WEIGHTS as readonly unknown[]).includes(r.weights) ? (r.weights as GoogleWeights) : "";
		return family ? { source: "google", family, weights } : null;
	}
	if (r.source === "file") {
		const url = cleanFontUrl(r.url);
		const family = cleanGoogleFamily(r.family) ?? "Own font";
		return url ? { source: "file", family, url } : null;
	}
	return null;
}

/** Pure: the fonts `raw` holds, anything unknown left at the built-in font. */
export function sanitizeSiteFonts(raw: unknown): SiteFonts {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...NO_FONTS };
	const r = raw as Record<string, unknown>;
	return { body: parseChoice(r.body), heading: parseChoice(r.heading) };
}

export function fontsAreEmpty(fonts: SiteFonts | null | undefined): boolean {
	return !fonts || (!fonts.body && !fonts.heading);
}

/** The Google Fonts stylesheet for one family. */
export function googleFontUrl(family: string, weights: GoogleWeights): string {
	const name = family.replace(/ /g, "+");
	return `https://fonts.googleapis.com/css2?family=${name}${weights ? `:${weights}` : ""}&display=swap`;
}

/** The family name a choice is drawn with, quoted for CSS, and the fallback after it. */
function stack(choice: FontChoice): string {
	if (choice.source === "bundled") {
		const font = BUNDLED_FONTS.find((f) => f.id === choice.id);
		return `"ae-${choice.id}",${font?.kind ?? "sans-serif"}`;
	}
	if (choice.source === "file") return `"${ownAlias(choice.url)}",sans-serif`;
	return `"${choice.family}",sans-serif`;
}

/** The name an own font file is drawn under: one per address, so the same file for body and headings loads once. */
function ownAlias(url: string): string {
	let h = 5381;
	for (let i = 0; i < url.length; i++) h = ((h << 5) + h + url.charCodeAt(i)) >>> 0;
	return `ae-own-${h.toString(16)}`;
}

function fontFace(choice: FontChoice): string {
	if (choice.source === "bundled") {
		return `@font-face{font-family:"ae-${choice.id}";src:url(/fonts/${choice.id}.woff2) format("woff2");font-weight:100 900;font-style:normal;font-display:swap}`;
	}
	if (choice.source === "file") {
		return `@font-face{font-family:"${ownAlias(choice.url)}";src:url("${choice.url}");font-weight:100 900;font-style:normal;font-display:swap}`;
	}
	return "";
}

/** What loads the chosen fonts: Google stylesheets first (an `@import` must lead its stylesheet), then the bundled `@font-face` rules. */
export function fontsLoadCss(fonts: SiteFonts | null | undefined): string {
	if (!fonts) return "";
	const chosen = [fonts.body, fonts.heading].filter((c): c is FontChoice => Boolean(c));
	const imports = [...new Set(chosen.filter((c) => c.source === "google").map((c) => googleFontUrl(c.family, c.weights)))].map((u) => `@import url("${u}");`);
	const faces = [...new Set(chosen.map(fontFace).filter(Boolean))];
	return imports.join("") + faces.join("");
}

/** The font stacks public pages draw with, for `--ae-font` and `--ae-heading-font`. */
export function fontStacks(fonts: SiteFonts | null | undefined): { body: string | null; heading: string | null } {
	return { body: fonts?.body ? stack(fonts.body) : null, heading: fonts?.heading ? stack(fonts.heading) : null };
}

/** The CSS for the fonts: what loads them, then the variables. "" when none is chosen. */
export function fontsCss(fonts: SiteFonts | null | undefined): string {
	if (!fonts || fontsAreEmpty(fonts)) return "";
	const { body, heading } = fontStacks(fonts);
	const vars = [body ? `--ae-font:${body}` : "", heading ? `--ae-heading-font:${heading}` : ""].filter(Boolean);
	return fontsLoadCss(fonts) + `:root{${vars.join(";")}}`;
}

/** In words for the Design tab: "Inter (on this site)", "Lora (Google Fonts)". */
export function fontLabel(choice: FontChoice | null): string {
	if (!choice) return "Built-in";
	if (choice.source === "bundled") return `${BUNDLED_FONTS.find((f) => f.id === choice.id)?.name ?? choice.id} (on this site)`;
	if (choice.source === "file") return `${choice.family} (${OWN_FILE_URL.test(choice.url) ? "uploaded" : "your address"})`;
	return `${choice.family} (Google Fonts)`;
}
