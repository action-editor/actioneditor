/**
 * Where a clip kind's frame lands. Preview and
 * export both place a kind's image through this, so a clip cannot sit in one
 * spot in the editor and another in the file.
 */

import { drawViewportImage, type ViewportRect } from "../scene3d/viewport-layout";
import type { BlendMode } from "../video/types";

/** `blendOpacity` is 0–100, as on every graphic; absent means 100. */
export function drawClipKindFrame(
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
	frame: CanvasImageSource,
	rect: ViewportRect,
	blendMode?: BlendMode,
	blendOpacity?: number,
): void {
	const alpha = typeof blendOpacity === "number" ? Math.max(0, Math.min(1, blendOpacity / 100)) : 1;
	ctx.save();
	// Every blend mode's name is its canvas operation. Drawing one image with
	// it is the same as drawing a layer holding only that image: pixels the
	// image does not cover are untouched either way.
	if (blendMode && blendMode !== "normal") ctx.globalCompositeOperation = blendMode as GlobalCompositeOperation;
	drawViewportImage(ctx, frame, { ...rect, opacity: rect.opacity * alpha });
	ctx.restore();
}

/**
 * The box shown for a clip whose kind is not here: hatched, with the kind's
 * id, so the person sees where it is and what it needs.
 */
export function drawMissingClipKind(
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
	rect: ViewportRect,
	label: string,
): void {
	const w = rect.width;
	const h = rect.height;
	ctx.save();
	ctx.globalAlpha = Math.max(0.35, rect.opacity);
	ctx.translate(rect.centerX, rect.centerY);
	if (rect.rotation) ctx.rotate((rect.rotation * Math.PI) / 180);
	ctx.translate(-w * rect.anchorX, -h * rect.anchorY);
	ctx.beginPath();
	ctx.rect(0, 0, w, h);
	ctx.clip();
	ctx.fillStyle = "rgba(20, 20, 24, 0.55)";
	ctx.fillRect(0, 0, w, h);
	ctx.strokeStyle = "rgba(255, 255, 255, 0.18)";
	ctx.lineWidth = Math.max(1, Math.min(w, h) / 60);
	const step = Math.max(8, Math.min(w, h) / 8);
	for (let x = -h; x < w; x += step) {
		ctx.beginPath();
		ctx.moveTo(x, h);
		ctx.lineTo(x + h, 0);
		ctx.stroke();
	}
	ctx.strokeStyle = "rgba(255, 255, 255, 0.6)";
	ctx.setLineDash([step / 2, step / 3]);
	ctx.strokeRect(0, 0, w, h);
	ctx.setLineDash([]);
	const size = Math.max(10, Math.min(h * 0.18, (w * 0.9) / Math.max(8, label.length * 0.55)));
	ctx.font = `600 ${size}px system-ui, -apple-system, sans-serif`;
	ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	ctx.fillText(label, w / 2, h / 2, w * 0.92);
	ctx.restore();
}
