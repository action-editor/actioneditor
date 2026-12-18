/**
 * Theme colours for things drawn on a <canvas>, which cannot use classes or
 * `var()`. Reads the colour from the element, so a canvas inside a light or
 * dark scope gets that scope's value.
 *
 *   ctx.fillStyle = themeColor(canvas, "--gray-2");
 *
 * Redraw when the theme changes (most canvases here already redraw on every
 * data change; add the theme to the effect's dependencies where one does not).
 */

/** Drawn only when the stylesheet is missing, so the canvas is never blank. */
const FALLBACK = "#808080";

/** The value of a theme variable such as `--gray-6` where `el` sits. */
export function themeColor(el: Element | null | undefined, name: string, fallback: string = FALLBACK): string {
	if (typeof window === "undefined") return fallback;
	const target = el ?? document.documentElement;
	return getComputedStyle(target).getPropertyValue(name).trim() || fallback;
}

/** Turns `var(--cyan-9)` into its value for a canvas; any other colour passes through. */
export function resolveColor(el: Element | null | undefined, color: string): string {
	const match = /^var\((--[\w-]+)\)$/.exec(color.trim());
	return match ? themeColor(el, match[1]) : color;
}
