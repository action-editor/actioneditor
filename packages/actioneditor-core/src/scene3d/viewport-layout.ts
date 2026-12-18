import type { Transform } from "../types/timeline";

export interface ViewportRect {
  /** Pixel size the 3D world should be rendered at. */
  readonly width: number;
  readonly height: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly anchorX: number;
  readonly anchorY: number;
  /** Degrees, applied about the centre. */
  readonly rotation: number;
  readonly opacity: number;
}

/**
 * Where a scene's rectangle lands on the canvas.
 *
 * Preview and export both composite through this so the picture-in-picture
 * placement cannot drift between what the editor shows and what is encoded —
 * the failure mode that 2D particle and `rotate3d` approximations already hit.
 *
 * `scale` is a fraction of the canvas, so the default `1` is full frame.
 */
export function viewportRect(
  transform: Transform,
  canvasWidth: number,
  canvasHeight: number,
): ViewportRect {
  return {
    width: Math.max(1, Math.round(canvasWidth * transform.scale.x)),
    height: Math.max(1, Math.round(canvasHeight * transform.scale.y)),
    centerX: transform.position.x * canvasWidth,
    centerY: transform.position.y * canvasHeight,
    anchorX: transform.anchor?.x ?? 0.5,
    anchorY: transform.anchor?.y ?? 0.5,
    rotation: transform.rotation ?? 0,
    opacity: transform.opacity ?? 1,
  };
}

/** Stamps an already-rendered layer bitmap into a 2D context at `rect`. */
export function drawViewportImage(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  image: CanvasImageSource,
  rect: ViewportRect,
): void {
  ctx.save();
  ctx.globalAlpha = rect.opacity;
  ctx.translate(rect.centerX, rect.centerY);
  if (rect.rotation) ctx.rotate((rect.rotation * Math.PI) / 180);
  ctx.drawImage(
    image,
    -rect.width * rect.anchorX,
    -rect.height * rect.anchorY,
    rect.width,
    rect.height,
  );
  ctx.restore();
}

/**
 * A canvas point as a fraction of a scene's rectangle (0–1 each way, top-left
 * origin), or null when it falls outside. The inverse of where
 * `drawViewportImage` puts the picture, rotation included, so a click in the
 * preview can be handed to the 3D world as the point it was aimed at.
 */
export function viewportPoint(
  rect: ViewportRect,
  canvasX: number,
  canvasY: number,
): { u: number; v: number } | null {
  let dx = canvasX - rect.centerX;
  let dy = canvasY - rect.centerY;
  if (rect.rotation) {
    const a = (-rect.rotation * Math.PI) / 180;
    const rx = dx * Math.cos(a) - dy * Math.sin(a);
    dy = dx * Math.sin(a) + dy * Math.cos(a);
    dx = rx;
  }
  const u = dx / rect.width + rect.anchorX;
  const v = dy / rect.height + rect.anchorY;
  if (u < 0 || u > 1 || v < 0 || v > 1) return null;
  return { u, v };
}
