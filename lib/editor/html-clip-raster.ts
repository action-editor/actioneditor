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

/** A converted template, as far as its HTML clips go (ORProject in lib/template/converter.ts). */
interface ProjectWithHtml {
	settings: { width: number; height: number };
	mediaLibrary: { items: Array<{ id: string; blob: Blob | null; isPlaceholder?: boolean }> };
	_shotstack?: { htmlClipData?: Record<string, Record<string, unknown>> };
}

/**
 * Draw a template's HTML clips: each one's stand-in in the library gets its
 * picture, a PNG with alpha. For a project on its way into the store; an
 * edit holds the markup, never the picture.
 */
export async function drawHtmlClips(project: ProjectWithHtml): Promise<void> {
	for (const [clipId, data] of Object.entries(project._shotstack?.htmlClipData ?? {})) {
		try {
			const htmlStr = (data.html as string) || "";
			const cssStr = (data.css as string) || "";
			const w = (data.width as number) || project.settings.width || 800;
			const h = (data.height as number) || project.settings.height || 200;
			const bg = (data.background as string) || "transparent";
			const mediaId = data.mediaId as string;

			const plate = solidHtmlPlateColor(htmlStr, cssStr, bg);
			let pngBlob: Blob | null = null;
			if (plate) {
				pngBlob = await fillCanvasPng(plate, w, h);
			} else {
				// foreignObject-in-Image often never fires onload in Chrome.
				const svgNs = "http://www.w3.org/2000/svg";
				// The image sees none of the page's fonts: the families the HTML
				// names go in as data: URLs (lib/fonts/markup-fonts.ts).
				const fontCss = await (await import("@/lib/fonts/markup-fonts")).htmlRasterFontCss(htmlStr, cssStr);
				const foreignHtml = `
							<div xmlns="http://www.w3.org/1999/xhtml" style="width:${w}px;height:${h}px;background:${bg};overflow:hidden;">
								<style>${fontCss}${cssStr}</style>
								${htmlStr}
							</div>`;
				const svgMarkup = `<svg xmlns="${svgNs}" width="${w}" height="${h}">
							<foreignObject width="100%" height="100%">${foreignHtml}</foreignObject>
						</svg>`;
				const blob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
				const url = URL.createObjectURL(blob);
				pngBlob = await rasterizeSvgBlobToPng(url, w, h);
				if (!pngBlob) console.warn(`[HTML] Timed out rendering HTML clip ${clipId} to PNG`);
			}

			// Replace the placeholder media item with the rendered PNG
			const idx = mediaId ? project.mediaLibrary.items.findIndex((m) => m.id === mediaId) : -1;
			if (pngBlob && idx !== -1) {
				project.mediaLibrary.items[idx] = { ...project.mediaLibrary.items[idx], blob: pngBlob, isPlaceholder: false };
			}
		} catch (e) {
			console.error(`[HTML] Failed to render HTML clip ${data.mediaId}:`, e);
		}
	}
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
