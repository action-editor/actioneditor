/**
 * Where a source lands when a transform carries a `fitBox`: the box in canvas
 * pixels and the drawn size of the source inside it. Shared by the export
 * renderer and the editor preview so a placed picture looks the same in both.
 */

export interface FitBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FitBoxPlacement {
  /** The box, in canvas pixels. */
  box: { x: number; y: number; w: number; h: number };
  /** The source's drawn size: covering the box (clipped) or whole inside it. */
  drawW: number;
  drawH: number;
}

export function fitBoxPlacement(
  fitBox: FitBox,
  fitMode: "contain" | "cover" | "stretch" | "none" | undefined,
  source: { width: number; height: number },
  canvas: { width: number; height: number },
): FitBoxPlacement {
  const box = {
    x: fitBox.x * canvas.width,
    y: fitBox.y * canvas.height,
    w: Math.max(1, fitBox.w * canvas.width),
    h: Math.max(1, fitBox.h * canvas.height),
  };
  const srcW = Math.max(1, source.width);
  const srcH = Math.max(1, source.height);
  if (fitMode === "stretch") {
    return { box, drawW: box.w, drawH: box.h };
  }
  if (fitMode === "none") {
    return { box, drawW: srcW, drawH: srcH };
  }
  const sx = box.w / srcW;
  const sy = box.h / srcH;
  const s = fitMode === "contain" ? Math.min(sx, sy) : Math.max(sx, sy);
  return { box, drawW: srcW * s, drawH: srcH * s };
}

/**
 * The part of a source a crop keeps, in source pixels. A cropped clip with a
 * `fitBox` is fitted into the box by this part: the crop says what of the
 * picture shows, the box says where. (Without a box a crop fills the canvas.)
 */
export function croppedSourceRect(
  crop: { x: number; y: number; width: number; height: number } | null | undefined,
  source: { width: number; height: number },
): { sx: number; sy: number; sw: number; sh: number } {
  if (!crop) return { sx: 0, sy: 0, sw: source.width, sh: source.height };
  return {
    sx: crop.x * source.width,
    sy: crop.y * source.height,
    sw: Math.max(1, crop.width * source.width),
    sh: Math.max(1, crop.height * source.height),
  };
}

/** How a source without a `fitBox` is sized against the whole canvas. */
export type CanvasFit = "contain" | "cover" | "stretch" | "none";

/**
 * A saved fit value as one the renderer draws. "crop" is ShotStack's name for
 * filling the frame, so it covers; anything unknown or missing contains, which
 * is what every media clip drew as before the clip's own fit was read.
 */
export function normalizeCanvasFit(fit: unknown): CanvasFit {
  switch (fit) {
    case "cover":
    case "crop":
      return "cover";
    case "stretch":
    case "fill":
      return "stretch";
    case "none":
      return "none";
    default:
      return "contain";
  }
}

/**
 * Whether a clip's own fit decides its size on the canvas. Only footage on a
 * video track does: stills, logos and presenter overlays were laid out (scale
 * and position) against a contained picture, and every loaded clip carries
 * `cover` by default, so reading it for them would resize all of them.
 */
export function clipHonorsCanvasFit(
  trackType: string | undefined,
  mediaType: string | undefined,
): boolean {
  return trackType === "video" && mediaType === "video";
}

/**
 * The drawn size of a source on the whole canvas, before the transform's
 * scale: contained (whole and centred, bars on two sides), covering (fills the
 * canvas, the overflow cropped, aspect kept), stretched to the canvas, or at
 * its own size. `source` gives the aspect; `nativeSize`, when known, is the
 * size `none` draws at (a decoder may hand back a frame scaled for the canvas).
 * Shared by the export renderer and the editor preview.
 */
export function canvasFitSize(
  fit: CanvasFit,
  source: { width: number; height: number },
  canvas: { width: number; height: number },
  nativeSize?: { width: number; height: number },
): { drawW: number; drawH: number } {
  const srcW = Math.max(1, source.width);
  const srcH = Math.max(1, source.height);
  if (fit === "stretch") {
    return { drawW: canvas.width, drawH: canvas.height };
  }
  if (fit === "none") {
    const native =
      nativeSize && nativeSize.width > 0 && nativeSize.height > 0
        ? nativeSize
        : { width: srcW, height: srcH };
    return { drawW: native.width, drawH: native.height };
  }
  const sx = canvas.width / srcW;
  const sy = canvas.height / srcH;
  const s = fit === "cover" ? Math.max(sx, sy) : Math.min(sx, sy);
  return { drawW: srcW * s, drawH: srcH * s };
}

/** A rectangle in canvas pixels, top-left origin. */
export interface CanvasBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Where a media clip's picture lands on the canvas: canvas pixels from the
 * top-left, before rotation, the same rectangle the export
 * (`drawFrameToContext`) and the preview draw for this transform.
 *
 * `position` is pixels from the canvas centre (from the box centre with a
 * `fitBox`), and `scale` multiplies the size the source is first fitted to, so
 * one number means different sizes on different canvases and sources. This is
 * what lets a caller see the result in one unit, whatever it wrote.
 *
 * Undefined when the transform is cropped and has no `fitBox`: such a crop
 * fills the canvas and ignores position and scale. In a box, the kept part of
 * the picture is what is fitted.
 */
export function mediaCanvasBox(args: {
  transform: {
    position: { x: number; y: number };
    scale: { x: number; y: number };
    anchor?: { x: number; y: number };
    fitMode?: string;
    fitBox?: FitBox;
    crop?: { x: number; y: number; width: number; height: number } | null;
  };
  /** The source's own pixel size (its aspect is what matters for fitting). */
  source: { width: number; height: number };
  canvas: { width: number; height: number };
  trackType?: string;
  mediaType?: string;
}): CanvasBox | undefined {
  const { transform: t, source, canvas } = args;
  if (t.crop && !t.fitBox) return undefined;
  const ax = t.anchor?.x ?? 0.5;
  const ay = t.anchor?.y ?? 0.5;
  // Drawn from `origin − size·anchor` in a space scaled about `origin`.
  const span = (origin: number, size: number, anchor: number, s: number) => {
    const a = origin - s * size * anchor;
    const b = a + s * size;
    return a <= b ? [a, b] : [b, a];
  };
  let x: number[];
  let y: number[];
  if (t.fitBox) {
    const kept = croppedSourceRect(t.crop, source);
    const placed = fitBoxPlacement(
      t.fitBox,
      t.fitMode as FitBoxPlacementMode,
      { width: kept.sw, height: kept.sh },
      canvas,
    );
    const cx = placed.box.x + placed.box.w / 2 + t.position.x;
    const cy = placed.box.y + placed.box.h / 2 + t.position.y;
    x = span(cx, placed.drawW, ax, t.scale.x);
    y = span(cy, placed.drawH, ay, t.scale.y);
    // Clipped to the box, which moves with position but is not scaled.
    x = [Math.max(x[0], cx - placed.box.w / 2), Math.min(x[1], cx + placed.box.w / 2)];
    y = [Math.max(y[0], cy - placed.box.h / 2), Math.min(y[1], cy + placed.box.h / 2)];
  } else {
    const fit = clipHonorsCanvasFit(args.trackType, args.mediaType)
      ? normalizeCanvasFit(t.fitMode)
      : "contain";
    const { drawW, drawH } = canvasFitSize(fit, source, canvas);
    x = span(canvas.width / 2 + t.position.x, drawW, ax, t.scale.x);
    y = span(canvas.height / 2 + t.position.y, drawH, ay, t.scale.y);
  }
  const r = (v: number) => Math.round(v * 10) / 10;
  return {
    x: r(x[0]),
    y: r(y[0]),
    width: r(Math.max(0, x[1] - x[0])),
    height: r(Math.max(0, y[1] - y[0])),
  };
}

type FitBoxPlacementMode = Parameters<typeof fitBoxPlacement>[1];

/**
 * Where a point of the picture (its own pixels) lands on the canvas, in canvas pixels, and how many
 * canvas pixels one of the picture's covers there: what the preview and the export draw for this
 * transform, with its fit, crop, zoom and turn. What follows an object in the footage is placed here.
 */
export function pictureToCanvas(
  t: DrawnMediaTransform & { rotation?: number },
  source: { width: number; height: number },
  canvas: { width: number; height: number },
  canvasFit: CanvasFit,
  point: { x: number; y: number },
): { x: number; y: number; scale: number } {
  const kept = croppedSourceRect(t.crop, source);
  const size = { width: kept.sw, height: kept.sh };
  // Outside a box a crop is contained, whatever the clip's fit.
  const placed = t.fitBox
    ? fitBoxPlacement(t.fitBox, t.fitMode, size, canvas)
    : {
        box: { x: 0, y: 0, w: canvas.width, h: canvas.height },
        ...canvasFitSize(t.crop ? "contain" : canvasFit, size, canvas),
      };
  const x = ((point.x - kept.sx) / kept.sw - (t.anchor?.x ?? 0.5)) * placed.drawW * t.scale.x;
  const y = ((point.y - kept.sy) / kept.sh - (t.anchor?.y ?? 0.5)) * placed.drawH * t.scale.y;
  const turn = ((t.rotation ?? 0) * Math.PI) / 180;
  return {
    x: placed.box.x + placed.box.w / 2 + t.position.x + x * Math.cos(turn) - y * Math.sin(turn),
    y: placed.box.y + placed.box.h / 2 + t.position.y + x * Math.sin(turn) + y * Math.cos(turn),
    scale: (placed.drawW / kept.sw) * Math.abs(t.scale.x),
  };
}

/** What `drawnMediaBox` reads off a clip's transform. */
export interface DrawnMediaTransform {
  position: { x: number; y: number };
  scale: { x: number; y: number };
  anchor?: { x: number; y: number };
  fitBox?: FitBox;
  fitMode?: "contain" | "cover" | "stretch" | "none";
  crop?: { x: number; y: number; width: number; height: number };
}

/**
 * Where a video or image clip's picture lands on the canvas, rotation aside:
 * its centre and size in canvas pixels, and the size it has at scale 1
 * (`baseW`, `baseH`). The preview's selection box is placed from this, so the
 * box sits on the picture: a canvas-sized box around a contained picture left
 * handles out in the bars beside it. The arithmetic is the preview's and the
 * export's (`drawFrameWithTransform`, `drawFrameToContext`). With no source
 * size the picture is taken to fill the canvas.
 */
export function drawnMediaBox(
  t: DrawnMediaTransform,
  source: { width: number; height: number } | null | undefined,
  canvas: { width: number; height: number },
  canvasFit: CanvasFit = "contain",
): { cx: number; cy: number; width: number; height: number; baseW: number; baseH: number } {
  const src =
    source && source.width > 0 && source.height > 0
      ? source
      : { width: canvas.width, height: canvas.height };
  const ax = t.anchor?.x ?? 0.5;
  const ay = t.anchor?.y ?? 0.5;
  const sx = Math.abs(t.scale.x);
  const sy = Math.abs(t.scale.y);

  if (t.fitBox) {
    // Fitted into its box and clipped to it: what shows is the scaled picture
    // (the part a crop keeps) where it is inside the box.
    const kept = croppedSourceRect(t.crop, src);
    const placed = fitBoxPlacement(t.fitBox, t.fitMode, { width: kept.sw, height: kept.sh }, canvas);
    const ox = placed.box.x + placed.box.w / 2 + t.position.x;
    const oy = placed.box.y + placed.box.h / 2 + t.position.y;
    const left = Math.max(-placed.box.w / 2, -placed.drawW * ax * sx);
    const right = Math.min(placed.box.w / 2, placed.drawW * (1 - ax) * sx);
    const top = Math.max(-placed.box.h / 2, -placed.drawH * ay * sy);
    const bottom = Math.min(placed.box.h / 2, placed.drawH * (1 - ay) * sy);
    return {
      cx: ox + (left + right) / 2,
      cy: oy + (top + bottom) / 2,
      width: Math.max(1, right - left),
      height: Math.max(1, bottom - top),
      baseW: placed.drawW,
      baseH: placed.drawH,
    };
  }

  let baseW: number;
  let baseH: number;
  if (t.crop) {
    // A cropped picture is contained by the aspect of what is left of it.
    const cropAspect =
      Math.max(1e-6, t.crop.width * src.width) / Math.max(1e-6, t.crop.height * src.height);
    if (cropAspect > canvas.width / canvas.height) {
      baseW = canvas.width;
      baseH = canvas.width / cropAspect;
    } else {
      baseH = canvas.height;
      baseW = canvas.height * cropAspect;
    }
  } else {
    const fitted = canvasFitSize(canvasFit, src, canvas);
    baseW = fitted.drawW;
    baseH = fitted.drawH;
  }
  const width = baseW * sx;
  const height = baseH * sy;
  return {
    cx: canvas.width / 2 + t.position.x + (0.5 - ax) * width,
    cy: canvas.height / 2 + t.position.y + (0.5 - ay) * height,
    width,
    height,
    baseW,
    baseH,
  };
}
