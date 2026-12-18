/**
 * The app's accent and brand colours from the site's design.
 * The app names no colour directly: buttons,
 * links and selections read `--accent-1…12` and `--accent-a1…a12`, which
 * app/theme/tokens.css points at the blue scale, and primary buttons read
 * `--brand`, `--brand-contrast` and `--brand-text`. This writes those
 * variables for light and dark from the one colour the owner picked, and the
 * root route prints them after the app stylesheet.
 *
 * Each step keeps the lightness of the blue step it replaces (so the app's
 * contrast stays as designed) and takes its hue and colourfulness from the
 * chosen colour, in OKLCH. Step 9 is the chosen colour itself. Steps 11 and 12
 * (text) are pushed until they read on step 2 (4.5:1 and 7:1). The `a` steps
 * are the same colours as see-through ones over the page.
 *
 * Pure: no server code.
 */

import { contrast, designCss, READABLE, type SiteDesign, textOn } from "@/lib/site/design";
import { fontsCss } from "@/lib/site/design-fonts";

/** The blue scale the accent stands in for (app/theme/colors.css), light and dark. */
const BLUE_LIGHT = ["#fbfdff", "#f4faff", "#e6f4fe", "#d5efff", "#c2e5ff", "#acd8fc", "#8ec8f6", "#5eb1ef", "#0090ff", "#0588f0", "#0d74ce", "#113264"];
const BLUE_DARK = ["#0d1520", "#111927", "#0d2847", "#003362", "#004074", "#104d87", "#205d9e", "#2870bd", "#0090ff", "#3b9eff", "#70b8ff", "#c2e6ff"];
/** What the `a` steps are measured over, as the built-in ones are: white, and the dark page (gray-1). */
const PAGE = { light: "#ffffff", dark: "#111111" } as const;

// ---- OKLCH (Björn Ottosson's OKLab) ----

type Lch = [number, number, number];

function toLinear(c: number): number {
	const s = c / 255;
	return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function fromLinear(c: number): number {
	const s = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
	return s * 255;
}

function rgbOf(hex: string): [number, number, number] {
	return [Number.parseInt(hex.slice(1, 3), 16), Number.parseInt(hex.slice(3, 5), 16), Number.parseInt(hex.slice(5, 7), 16)];
}

export function hexToOklch(hex: string): Lch {
	const [r, g, b] = rgbOf(hex).map(toLinear);
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
	const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
	const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
	const C = Math.hypot(A, B);
	const H = ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360;
	return [L, C, H];
}

/** The colour in sRGB, or null when it falls outside it. */
function oklchToRgb([L, C, H]: Lch): [number, number, number] | null {
	const h = (H * Math.PI) / 180;
	const A = C * Math.cos(h);
	const B = C * Math.sin(h);
	const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
	const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
	const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
	const rgb = [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	];
	if (rgb.some((c) => c < -0.0001 || c > 1.0001)) return null;
	return rgb.map((c) => fromLinear(Math.min(1, Math.max(0, c)))) as [number, number, number];
}

function hexOf([r, g, b]: [number, number, number]): string {
	return `#${[r, g, b].map((c) => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, "0")).join("")}`;
}

/** The colour as hex, its colourfulness lowered until it fits in sRGB. */
export function oklchToHex([L, C, H]: Lch): string {
	const l = Math.min(1, Math.max(0, L));
	let lo = 0;
	let hi = C;
	if (oklchToRgb([l, C, H])) return hexOf(oklchToRgb([l, C, H]) as [number, number, number]);
	for (let i = 0; i < 24; i++) {
		const mid = (lo + hi) / 2;
		if (oklchToRgb([l, mid, H])) lo = mid;
		else hi = mid;
	}
	return hexOf(oklchToRgb([l, lo, H]) ?? [l * 255, l * 255, l * 255]);
}

/** `color` made lighter (up) or darker until it reads at `ratio` on `background`. */
function pushUntil(color: string, background: string, ratio: number, up: boolean): string {
	if (contrast(color, background) >= ratio) return color;
	const [L, C, H] = hexToOklch(color);
	for (let step = 1; step <= 40; step++) {
		const next = oklchToHex([up ? L + step * 0.02 : L - step * 0.02, C, H]);
		if (contrast(next, background) >= ratio) return next;
	}
	return up ? "#ffffff" : "#000000";
}

/** `target` as a see-through colour over `background`: the least opaque one that looks the same. */
export function alphaOver(target: string, background: string): string {
	const t = rgbOf(target);
	const b = rgbOf(background);
	let alpha = 0;
	for (let i = 0; i < 3; i++) {
		const need = t[i] > b[i] ? (t[i] - b[i]) / (255 - b[i] || 1) : t[i] < b[i] ? (b[i] - t[i]) / (b[i] || 1) : 0;
		alpha = Math.max(alpha, need);
	}
	if (alpha <= 0) return `${target}00`;
	const c = t.map((v, i) => b[i] + (v - b[i]) / alpha) as [number, number, number];
	const a = Math.min(255, Math.ceil(alpha * 255));
	return `${hexOf(c)}${a.toString(16).padStart(2, "0")}`;
}

export interface AccentScale {
	solid: string[];
	alpha: string[];
}

/** The twelve accent steps (and their see-through forms) for one theme. */
export function accentScale(accent: string, tone: "light" | "dark"): AccentScale {
	const blue = tone === "light" ? BLUE_LIGHT : BLUE_DARK;
	const [, cBlue9] = hexToOklch(blue[8]);
	const [Lc, Cc, Hc] = hexToOklch(accent);
	const ratio = cBlue9 > 0 ? Cc / cBlue9 : 0;
	const solid = blue.map((step) => {
		const [L, C] = hexToOklch(step);
		return oklchToHex([L, C * ratio, Hc]);
	});
	solid[8] = accent;
	solid[9] = oklchToHex([tone === "light" ? Lc - 0.03 : Lc + 0.04, Cc, Hc]);
	solid[10] = pushUntil(solid[10], solid[1], READABLE, tone === "dark");
	solid[11] = pushUntil(solid[11], solid[1], 7, tone === "dark");
	const page = PAGE[tone];
	const alpha = solid.map((c, i) => (i === 8 || i === 9 ? c : alphaOver(c, page)));
	return { solid, alpha };
}

/** The brand colour for light and dark: the button, the text on it, and its form for text. */
export function brandColors(brand: string, tone: "light" | "dark"): { brand: string; contrast: string; text: string } {
	const page = PAGE[tone];
	// A brand that is lost on the dark page is lightened for it, as the built-in green is.
	const solid = tone === "dark" ? pushUntil(brand, page, 3, true) : brand;
	return { brand: solid, contrast: textOn(solid), text: pushUntil(solid, page, READABLE, tone === "dark") };
}

/**
 * The CSS for the app: the accent and brand variables for light (`:root`,
 * `.light`) and dark (`.dark`), dark last so it wins on a dark page. "" when
 * neither colour is set.
 */
export function appDesignCss(colors: { accent: string | null; brand: string | null }): string {
	const block = (tone: "light" | "dark") => {
		const vars: string[] = [];
		if (colors.accent) {
			const { solid, alpha } = accentScale(colors.accent, tone);
			solid.forEach((c, i) => vars.push(`--accent-${i + 1}:${c}`));
			alpha.forEach((c, i) => vars.push(`--accent-a${i + 1}:${c}`));
			// Only with a saved accent: screens whose built-in colour isn't the app's accent (the sign-in
			// screen is indigo) read these with that colour as the fallback, so they keep their look without one.
			for (const step of [8, 9, 10, 11]) vars.push(`--site-accent-${step}:${solid[step - 1]}`);
			vars.push(`--site-accent-contrast:${textOn(solid[8])}`);
		}
		if (colors.brand) {
			const b = brandColors(colors.brand, tone);
			vars.push(`--brand:${b.brand}`, `--brand-contrast:${b.contrast}`, `--brand-text:${b.text}`);
		}
		return vars.join(";");
	};
	if (!colors.accent && !colors.brand) return "";
	return `:root,.light,.light-theme{${block("light")}}.dark,.dark-theme{${block("dark")}}`;
}

/** For tests: the scale's text steps read on its backgrounds. */
export function scaleReads(scale: AccentScale): boolean {
	return contrast(scale.solid[10], scale.solid[1]) >= READABLE && contrast(scale.solid[11], scale.solid[1]) >= 7;
}

/**
 * Everything the root route prints for the site's design: the fonts (first: a Google
 * Font's `@import` must lead the stylesheet), the public pages' colours and the app's.
 * "" for the built-in look.
 */
export function siteDesignCss(design: SiteDesign | null | undefined): string {
	if (!design) return "";
	return fontsCss(design.fonts) + designCss(design) + appDesignCss({ accent: design.colors.accent, brand: design.colors.brand });
}
