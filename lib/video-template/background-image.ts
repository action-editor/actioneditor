/**
 * video-template/background-image.ts — Generate a theme background as VECTOR SVG.
 *
 * The background is a full-canvas SVG (gradient + soft accent glow, no text or
 * content) rendered as a live GraphicsEngine SVG clip. Being vector, it
 * re-rasterizes crisply at any export resolution and stays editable/replaceable
 * on its own track. The SVG markup is embedded inline so it survives the
 * template round-trip (editor reload + regeneration) without a separate upload.
 */

import type { ResolvedTheme } from "./types";

function hexWithAlpha(hex: string, alpha: number): string {
	const h = hex.replace("#", "");
	const r = parseInt(h.slice(0, 2), 16);
	const g = parseInt(h.slice(2, 4), 16);
	const b = parseInt(h.slice(4, 6), 16);
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** Build a full-canvas vector gradient background as inline SVG markup. */
export function buildThemeBackgroundSvg(
	theme: ResolvedTheme,
	width: number,
	height: number,
): string {
	const bottom = theme.backgroundGradient || theme.background;
	const glowR = Math.max(width, height) * 0.55;
	// viewBox matches the canvas so the renderer fills the frame at scale 1.
	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
		`<defs>`,
		`<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">`,
		`<stop offset="0" stop-color="${theme.background}"/>`,
		`<stop offset="1" stop-color="${bottom}"/>`,
		`</linearGradient>`,
		`<radialGradient id="glow" cx="${(width * 0.5).toFixed(1)}" cy="${(height * 0.82).toFixed(1)}" r="${glowR.toFixed(1)}" gradientUnits="userSpaceOnUse">`,
		`<stop offset="0" stop-color="${hexWithAlpha(theme.accent, 0.18)}"/>`,
		`<stop offset="1" stop-color="${hexWithAlpha(theme.accent, 0)}"/>`,
		`</radialGradient>`,
		`</defs>`,
		`<rect x="0" y="0" width="${width}" height="${height}" fill="url(#bg)"/>`,
		`<rect x="0" y="0" width="${width}" height="${height}" fill="url(#glow)"/>`,
		`</svg>`,
	].join("");
}
