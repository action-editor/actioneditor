/**
 * The look of pages that cannot load the app's stylesheet: HTML sent as a
 * string from a route (sign-in results, OAuth pop-ups, short-link pages) and
 * the error pages, which have to read even when the stylesheet failed.
 *
 * They cannot use the theme's CSS variables, so the few colours they need are
 * copied here, once, from the theme's steps (app/theme/colors.css and the
 * brand colour in app/theme/tokens.css). test/standalone-theme.test.ts fails
 * when a value here stops matching the theme, so a theme change is carried
 * over by editing this file only.
 */

/** No double quotes inside: it is also written into style="…" attributes. */
export const STANDALONE_FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
export const STANDALONE_MONO = "ui-monospace, Menlo, monospace";

export type StandaloneColors = {
	/** The page behind everything (page background). */
	page: string;
	/** A card or field on the page (gray-2). */
	surface: string;
	/** A raised or pressed surface (gray-3). */
	surfaceRaised: string;
	/** Lines and field outlines (gray-6). */
	border: string;
	/** Stronger lines, such as a secondary button's outline (gray-7). */
	borderStrong: string;
	/** Body text and headings (gray-12). */
	text: string;
	/** Secondary text (gray-11). */
	muted: string;
	/** Buttons and links: the accent colour (blue-9), its hover (blue-10) and its text form (blue-11). */
	accent: string;
	accentHover: string;
	accentText: string;
	/** Text on the accent colour. */
	onAccent: string;
	/** Primary buttons: the brand green (--brand) and the text on it (--brand-contrast). White on the blue accent
	 * is 3.3:1, under the 4.5:1 normal text needs, so a filled button uses these. */
	brand: string;
	onBrand: string;
	/** Success text: the brand green's text form. */
	success: string;
	/** Error text (red-11). */
	danger: string;
};

export const STANDALONE_LIGHT: StandaloneColors = {
	page: "#ffffff",
	surface: "#f9f9f9",
	surfaceRaised: "#f0f0f0",
	border: "#d9d9d9",
	borderStrong: "#cecece",
	text: "#202020",
	muted: "#646464",
	accent: "#0090ff",
	accentHover: "#0588f0",
	accentText: "#0d74ce",
	onAccent: "#ffffff",
	brand: "#15803d",
	onBrand: "#ffffff",
	success: "#166534",
	danger: "#ce2c31",
};

export const STANDALONE_DARK: StandaloneColors = {
	page: "#111111",
	surface: "#191919",
	surfaceRaised: "#222222",
	border: "#3a3a3a",
	borderStrong: "#484848",
	text: "#eeeeee",
	muted: "#b4b4b4",
	accent: "#0090ff",
	accentHover: "#3b9eff",
	accentText: "#70b8ff",
	onAccent: "#ffffff",
	brand: "#22c55e",
	onBrand: "#000000",
	success: "#22c55e",
	danger: "#ff9592",
};

/**
 * The marketing pages' own accent (indigo) and the brand green, for the guest
 * landing page, which prints its stylesheet with its HTML.
 */
export const STANDALONE_MARKETING = {
	/** Buttons (indigo-9) and their hover (indigo-10). */
	solid: "#3e63dd",
	solidHover: "#3358d4",
	/** Links on a light page (indigo-11) and on a dark card (indigo-11, dark). */
	text: "#3a5bc7",
	textOnDark: "#9eb1ff",
	/** A soft fill behind accent text (indigo-3). */
	tint: "#edf2fe",
	/** The brand green (--brand, light). */
	brand: "#15803d",
} as const;

export const STANDALONE_RADIUS = { field: "8px", card: "12px" } as const;

export type StandaloneTone = "light" | "dark";

/**
 * The site's own colours over the built-in ones (/admin → Design, lib/site/standalone-design.ts).
 * The server registers where to read them (lib/site/settings.ts); in the browser, and before any
 * design is saved, there are none and every page here keeps the built-in look.
 */
export interface StandaloneSiteColors {
	light: Partial<StandaloneColors>;
	dark: Partial<StandaloneColors>;
	/** An email's button: the accent and the text on it. */
	button: { background: string; text: string } | null;
}

let siteColors: () => StandaloneSiteColors | null = () => null;

/** Where the server reads the site's colours from: set once, by lib/site/settings.ts. */
export function setStandaloneSiteColors(read: () => StandaloneSiteColors | null): void {
	siteColors = read;
}

export function standaloneColors(tone: StandaloneTone = "light"): StandaloneColors {
	const base = tone === "dark" ? STANDALONE_DARK : STANDALONE_LIGHT;
	const own = siteColors()?.[tone];
	return own ? { ...base, ...own } : base;
}

/**
 * An email's button colours: the site's accent and the text that reads on it, else the
 * built-in ones. Emails take only this from the site's design: they are read on the email
 * app's own background, which the site's page colours were not chosen for.
 */
export function standaloneEmailButton(): { background: string; text: string } {
	return siteColors()?.button ?? { background: STANDALONE_MARKETING.solid, text: STANDALONE_LIGHT.onAccent };
}

/**
 * The stylesheet for a page sent as an HTML string: put it in the page's
 * `<style>`. `column` is a narrow column of text; `centered` puts one `.card`
 * in the middle of the window.
 *
 * Classes: `.card`, `.muted`, `.ok`, `.err`, `.btn` (a link that looks like
 * the button), `.ghost` (secondary button), `.mono`, `.center`.
 */
export function standaloneCss(tone: StandaloneTone = "light", layout: "column" | "centered" = "column"): string {
	const c = standaloneColors(tone);
	const body =
		layout === "centered"
			? "display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box"
			: "max-width:480px;margin:40px auto;padding:0 16px";
	return `
:root{color-scheme:${tone}}
body{font-family:${STANDALONE_FONT};background:${c.page};color:${c.text};line-height:1.5;${body}}
h1{font-size:20px;margin:0 0 8px}
p{margin:8px 0}
a{color:${c.accentText}}
code,.mono{font-family:${STANDALONE_MONO}}
.card{background:${c.surface};border:1px solid ${c.border};border-radius:${STANDALONE_RADIUS.card};padding:24px;max-width:400px}
.center{text-align:center}
.muted{color:${c.muted};font-size:14px}
.ok{color:${c.success}}
.err{color:${c.danger}}
button,.btn{display:inline-block;font:inherit;font-size:14px;background:${c.accent};color:${c.onAccent};border:0;padding:10px 24px;border-radius:${STANDALONE_RADIUS.field};cursor:pointer;text-decoration:none;margin-top:12px}
button:hover,.btn:hover{background:${c.accentHover}}
button.ghost{background:transparent;color:${c.text};border:1px solid ${c.borderStrong}}
button.ghost:hover{background:${c.surfaceRaised}}
input[type=text],input[type=password],input[type=email]{font:inherit;width:100%;box-sizing:border-box;padding:8px 10px;margin:8px 0;border:1px solid ${c.borderStrong};border-radius:${STANDALONE_RADIUS.field};background:${c.page};color:${c.text}}
`.trim();
}
