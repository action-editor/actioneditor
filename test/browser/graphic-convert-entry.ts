/**
 * Browser bundle entry for the graphic type-switch pixel tests.
 *
 * Exposes the real GraphicsEngine so the spec converts clips and renders them
 * through the production path rather than a reimplementation.
 */
import { GraphicsEngine } from "../../packages/actioneditor-core/src/graphics/graphics-engine";
import type {
  GraphicClip,
  GraphicConversionTarget,
} from "../../packages/actioneditor-core/src/graphics/types";

export interface ConvertProbe {
  readonly type: string;
  readonly id: string;
  readonly trackId: string;
  readonly startTime: number;
  readonly duration: number;
  readonly position: { readonly x: number; readonly y: number };
  readonly keyframes: number;
  /** Share of pixels with any alpha, so "drew nothing" is one assertion. */
  readonly coverage: number;
}

const SIZE = 200;

/**
 * Convert the clip, render it, and report both what it became and whether it
 * put anything on the canvas.
 */
async function convertAndRender(
  engine: GraphicsEngine,
  id: string,
  target: GraphicConversionTarget,
): Promise<ConvertProbe> {
  const clip = engine.convertGraphicClip(id, target);
  if (!clip) throw new Error(`convert to ${target} returned nothing`);

  const { canvas } = await engine.renderGraphic(
    clip as GraphicClip,
    clip.startTime,
    SIZE,
    SIZE,
  );
  const ctx = (canvas as OffscreenCanvas).getContext("2d");
  if (!ctx) throw new Error("no 2d context");
  const { data } = ctx.getImageData(0, 0, SIZE, SIZE);

  let painted = 0;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] > 0) painted++;
  }

  return {
    type: clip.type,
    id: clip.id,
    trackId: clip.trackId,
    startTime: clip.startTime,
    duration: clip.duration,
    position: clip.transform.position,
    keyframes: clip.keyframes?.length ?? 0,
    coverage: painted / (SIZE * SIZE),
  };
}

declare global {
  interface Window {
    __graphicConvertTest: {
      GraphicsEngine: typeof GraphicsEngine;
      convertAndRender: typeof convertAndRender;
    };
  }
}

window.__graphicConvertTest = { GraphicsEngine, convertAndRender };
