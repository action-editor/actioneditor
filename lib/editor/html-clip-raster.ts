/**
 * HTML clips are rasterized for the timeline. Chrome often never fires
 * onload/onerror for an SVG Image() that contains foreignObject, which left
 * "Make 16:9" templates (solid HTML color plates) stuck on Initializing editor.
 */

export const HTML_RASTER_TIMEOUT_MS = 2_500;

/** Solid fill if the markup is only a colored box — no layout to rasterize. */
export function solidHtmlPlateColor(
	html: string,
	css: string,
	fallbackBg: string,
): string | null {
	if (css.trim()) return null;
	const text = html.trim();
	if (!text) return fallbackBg || "#000000";
	if (/<(img|video|iframe|svg|canvas|table|picture)\b/i.test(text)) return null;
	const colors = [...text.matchAll(/background(?:-color)?\s*:\s*([^;"]+)/gi)].map(
		(m) => m[1].trim(),
	);
	if (colors.length === 1 && !/url\(/i.test(colors[0])) return colors[0];
	if (colors.length === 0 && /^<div\b[^>]*>\s*<\/div>$/i.test(text)) {
		return fallbackBg || "#000000";
	}
	return null;
}

export function fillCanvasPng(
	color: string,
	width: number,
	height: number,
): Promise<Blob | null> {
	const w = Math.max(1, Math.round(width));
	const h = Math.max(1, Math.round(height));
	const canvas = document.createElement("canvas");
	canvas.width = w;
	canvas.height = h;
	const ctx = canvas.getContext("2d");
	if (!ctx) return Promise.resolve(null);
	ctx.fillStyle = color;
	ctx.fillRect(0, 0, w, h);
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(null), HTML_RASTER_TIMEOUT_MS);
		canvas.toBlob((blob) => {
			clearTimeout(timer);
			resolve(blob);
		}, "image/png");
	});
}

/** Load an SVG blob as a PNG. Resolves null if the image never settles. */
export function rasterizeSvgBlobToPng(
	url: string,
	width: number,
	height: number,
): Promise<Blob | null> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (blob: Blob | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			URL.revokeObjectURL(url);
			resolve(blob);
		};
		const timer = setTimeout(() => finish(null), HTML_RASTER_TIMEOUT_MS);
		const img = new Image();
		img.onload = () => {
			const canvas = document.createElement("canvas");
			canvas.width = Math.max(1, Math.round(width));
			canvas.height = Math.max(1, Math.round(height));
			const ctx = canvas.getContext("2d");
			if (ctx) ctx.drawImage(img, 0, 0);
			canvas.toBlob((blob) => finish(blob), "image/png");
		};
		img.onerror = () => finish(null);
		img.src = url;
	});
}
