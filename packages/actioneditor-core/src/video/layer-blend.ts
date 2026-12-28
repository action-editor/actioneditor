/**
 * How a clip with a blend mode and a blend opacity goes over what is beneath
 * it. The preview and the export both blend through this.
 */

import type { BlendMode } from "./types";

export interface ClipBlend {
  blendMode?: BlendMode;
  /** 0 to 100; absent is 100. */
  blendOpacity?: number;
}

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Every blend mode's name is its canvas operation. */
export function blendOperation(mode: BlendMode | undefined): GlobalCompositeOperation {
  return !mode || mode === "normal" ? "source-over" : mode;
}

export function blendAlpha(opacity: number | undefined): number {
  return typeof opacity === "number" ? Math.max(0, Math.min(1, opacity / 100)) : 1;
}

/** Whether a clip simply lies over what is beneath it. */
export function isPlainBlend(blend: ClipBlend): boolean {
  return blendOperation(blend.blendMode) === "source-over" && blendAlpha(blend.blendOpacity) === 1;
}

/** Puts a canvas-sized layer that holds one clip over the frame. */
export function drawLayerWithBlend(ctx: Context, layer: CanvasImageSource, blend: ClipBlend): void {
  ctx.save();
  ctx.globalCompositeOperation = blendOperation(blend.blendMode);
  ctx.globalAlpha = blendAlpha(blend.blendOpacity);
  ctx.drawImage(layer, 0, 0);
  ctx.restore();
}
