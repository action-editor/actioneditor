/**
 * The Space pages' colours and type, the same as Action Editor's (app/theme/colors.css, app/theme/tokens.css):
 * Radix Colors 3.0.0 gray, blue, green, red and amber steps (MIT, Copyright (c) 2021 Radix), the editor's green
 * brand for primary buttons, focus rings and the picked tab, and blue for links. Light or dark follows the
 * visitor's system. test/space-page-theme.test.ts checks every value against the editor's own files, and the
 * Studio Space (workers/zerogpu-studio/app.py) against these.
 */

/** The Radix steps used here, light and dark, copied from app/theme/colors.css. */
export const RADIX_STEPS: { light: Record<string, string>; dark: Record<string, string> } = {
	light: {
		"--gray-1": "#fcfcfc",
		"--gray-2": "#f9f9f9",
		"--gray-3": "#f0f0f0",
		"--gray-4": "#e8e8e8",
		"--gray-5": "#e0e0e0",
		"--gray-6": "#d9d9d9",
		"--gray-7": "#cecece",
		"--gray-8": "#bbbbbb",
		"--gray-9": "#8d8d8d",
		"--gray-10": "#838383",
		"--gray-11": "#646464",
		"--gray-12": "#202020",
		"--blue-3": "#e6f4fe",
		"--blue-8": "#5eb1ef",
		"--blue-9": "#0090ff",
		"--blue-10": "#0588f0",
		"--blue-11": "#0d74ce",
		"--green-3": "#e6f6eb",
		"--green-9": "#30a46c",
		"--green-11": "#218358",
		"--red-3": "#feebec",
		"--red-9": "#e5484d",
		"--red-11": "#ce2c31",
		"--amber-3": "#fff7c2",
		"--amber-9": "#ffc53d",
		"--amber-11": "#ab6400",
	},
	dark: {
		"--gray-1": "#111111",
		"--gray-2": "#191919",
		"--gray-3": "#222222",
		"--gray-4": "#2a2a2a",
		"--gray-5": "#313131",
		"--gray-6": "#3a3a3a",
		"--gray-7": "#484848",
		"--gray-8": "#606060",
		"--gray-9": "#6e6e6e",
		"--gray-10": "#7b7b7b",
		"--gray-11": "#b4b4b4",
		"--gray-12": "#eeeeee",
		"--blue-3": "#0d2847",
		"--blue-8": "#2870bd",
		"--blue-9": "#0090ff",
		"--blue-10": "#3b9eff",
		"--blue-11": "#70b8ff",
		"--green-3": "#132d21",
		"--green-9": "#30a46c",
		"--green-11": "#3dd68c",
		"--red-3": "#3b1219",
		"--red-9": "#e5484d",
		"--red-11": "#ff9592",
		"--amber-3": "#302008",
		"--amber-9": "#ffc53d",
		"--amber-11": "#ffca16",
	},
};

/** The editor's brand colour (app/theme/tokens.css), light and dark. */
export const BRAND = {
	light: { brand: "#15803d", contrast: "#ffffff", text: "#166534" },
	dark: { brand: "#22c55e", contrast: "#000000", text: "#22c55e" },
};

const decl = (m: Record<string, string>) =>
	Object.entries(m)
		.map(([k, v]) => `${k}:${v};`)
		.join("");

/** Roles the pages use, on top of the steps: the editor's choices (page, card, text, lines, links, states). */
const ROLES =
	"--ink:var(--gray-12);--muted:var(--gray-11);--line:var(--gray-6);--field-line:var(--gray-7);--hover:var(--gray-3);--soft:var(--gray-3);" +
	"--link:var(--blue-11);--ok:var(--green-11);--ok-dot:var(--green-9);--bad:var(--red-11);--bad-dot:var(--red-9);--bad-soft:var(--red-3);" +
	"--warn:var(--amber-11);--warn-dot:var(--amber-9);";

/** The theme's custom properties, for a <style> element. */
export function themeCss(): string {
	return [
		`:root{color-scheme:light dark;${decl(RADIX_STEPS.light)}--brand:${BRAND.light.brand};--brand-contrast:${BRAND.light.contrast};--brand-text:${BRAND.light.text};${ROLES}--page:#ffffff;--card:#ffffff;--card-2:var(--gray-2)}`,
		`@media (prefers-color-scheme:dark){:root{${decl(RADIX_STEPS.dark)}--brand:${BRAND.dark.brand};--brand-contrast:${BRAND.dark.contrast};--brand-text:${BRAND.dark.text};--page:var(--gray-1);--card:var(--gray-2);--card-2:var(--gray-3)}}`,
		// The editor's UI font (tokens.css --font-ui), type steps 1–3 and corner radii.
		':root{--font-ui:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",system-ui,sans-serif,"Apple Color Emoji","Segoe UI Emoji";--text-1:12px;--text-2:14px;--text-3:16px;--radius-2:4px;--radius-3:6px;--radius-4:8px;--radius-5:12px}',
	].join("\n");
}
