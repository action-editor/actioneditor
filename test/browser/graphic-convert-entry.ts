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
  ShapeClip,
} from "../../packages/actioneditor-core/src/graphics/types";
import { renderShapeClipToCanvas } from "../../packages/actioneditor-editor/editor/preview/canvas-renderers";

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

/**
 * A frame with an outline and no fill, as the preview and the export draw it:
 * how solid its middle is and how solid its edge is, 0 to 255. With `turned`
 * the preview draws it through its 3D layer.
 */
async function hollowFrame(turned: boolean) {
  const engine = new GraphicsEngine();
  const made = engine.createShape(
    {
      shapeType: "rectangle",
      width: 30,
      height: 30,
      style: {
        fill: { type: "none", opacity: 1 },
        stroke: { color: "#ffffff", width: 16, opacity: 1 },
      },
    },
    "t",
    0,
    2,
  );
  const clip = {
    ...made,
    transform: {
      ...made.transform,
      ...(turned ? { rotate3d: { x: 0, y: 20, z: 0 } } : {}),
    },
  } as ShapeClip;
  const look = (ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D) => {
    const middle = ctx.getImageData(SIZE / 2, SIZE / 2, 1, 1).data[3];
    const row = ctx.getImageData(0, SIZE / 2, SIZE, 1).data;
    let edge = 0;
    for (let i = 3; i < row.length; i += 4) edge = Math.max(edge, row[i]);
    return { middle, edge };
  };
  const shown = document.createElement("canvas");
  shown.width = shown.height = SIZE;
  const shownCtx = shown.getContext("2d");
  if (!shownCtx) throw new Error("no 2d context");
  renderShapeClipToCanvas(shownCtx, clip, SIZE, SIZE, 0.5);
  const { canvas } = await engine.renderGraphic(clip, 0.5, SIZE, SIZE);
  const exported = (canvas as OffscreenCanvas).getContext("2d");
  if (!exported) throw new Error("no 2d context");
  return { preview: look(shownCtx), exported: look(exported) };
}

declare global {
  interface Window {
    __graphicConvertTest: {
      GraphicsEngine: typeof GraphicsEngine;
      convertAndRender: typeof convertAndRender;
      hollowFrame: typeof hollowFrame;
    };
  }
}

window.__graphicConvertTest = { GraphicsEngine, convertAndRender, hollowFrame };
