/**
 * How a media clip's picture is drawn on the canvas: the fill behind it, then
 * the picture at its place, size, turn and corners. The editor's preview
 * (`drawFrameWithTransform`) and the export (`drawFrameToContext`) both draw
 * through `drawMediaFrame`, so what is seen is what is written.
 *
 * They were two copies: the export filled the canvas round a crop but forgot
 * where the person had put the clip, and the preview kept its place but left
 * the rest of the canvas black.
 */

import type { Clip, Keyframe, Track, Transform } from "../types/timeline";
import {
  boxShare,
  type CanvasFit,
  clipHonorsCanvasFit,
  cropCanvasSize,
  mediaPlacement,
  normalizeCanvasFit,
} from "./fit-box";
import { keyframeEngine } from "./keyframe-engine";

type Size = { width: number; height: number };
type CropPart = Pick<Transform, "crop" | "cropFillMode" | "backgroundFill"> &
  Partial<Pick<Transform, "position" | "scale" | "rotation">>;

/** Blur of a fill, in project pixels. */
const FILL_BLUR = 20;

const PLACING = /^(position|scale)\.|^rotation$/;

/**
 * What fills the canvas round a cropped clip. A fill that was chosen always
 * counts. Where none was, a crop left in place gets the blurred picture, as
 * exports always had it, and one that somebody moved, sized or turned gets
 * none: that is a picture in a picture, and a fill would hide what it is over.
 * Read from the clip, not from a frame, so that an animation that passes
 * through the middle does not flash a fill.
 */
export function cropFill(
  clip: CropPart,
  keyframes?: readonly Keyframe[],
): Transform["cropFillMode"] {
  // The fill of a zoomed-out layout stays when its clip is cropped.
  if (clip.cropFillMode || clip.backgroundFill) return clip.cropFillMode;
  const { position, scale, rotation } = clip;
  const placed =
    !!position?.x || !!position?.y || (scale?.x ?? 1) !== 1 || (scale?.y ?? 1) !== 1 || !!rotation;
  return placed || keyframes?.some((k) => PLACING.test(k.property)) ? "black" : "blur";
}

/**
 * A clip's transform with its crop as it is at `time`: a reframe follows its
 * subject with keyframes on the crop. A transform without a crop is returned
 * as it is.
 */
export function withCropAt<T extends CropPart | undefined>(
  base: T,
  keyframes: Keyframe[] | undefined,
  time: number,
): T {
  const crop = base?.crop;
  if (!crop) return base;
  const at = (side: keyof typeof crop) => {
    const own = keyframeEngine.getKeyframesForProperty(keyframes ?? [], `crop.${side}`);
    const { value } = keyframeEngine.getValueAtTime(own, time);
    return typeof value === "number" ? value : crop[side];
  };
  return {
    ...base,
    crop: {
      x: at("x"),
      y: at("y"),
      width: Math.max(0.01, at("width")),
      height: Math.max(0.01, at("height")),
    },
    cropFillMode: cropFill(base, keyframes),
  };
}

/** Whether a picture of the canvas's size leaves none of the canvas free, moved and sized as it is. */
function covers({ position, scale, rotation, anchor }: Transform, canvas: Size): boolean {
  const reaches = (at: number, by: number, from: number, size: number) => {
    const start = size / 2 + at - from * size * by;
    const end = start + size * by;
    return Math.min(start, end) <= 0.5 && Math.max(start, end) >= size - 0.5;
  };
  return (
    !rotation &&
    reaches(position.x, scale.x, anchor.x, canvas.width) &&
    reaches(position.y, scale.y, anchor.y, canvas.height)
  );
}

/** What goes over the whole canvas before the picture: "blur", a colour, or nothing. */
function fillBehind(t: Transform, kept: Size, canvas: Size): string | undefined {
  const cropped = t.crop && !t.fitBox;
  if (cropped && cropCanvasSize(kept, canvas).fills && covers(t, canvas)) return undefined;
  const mode = (cropped && cropFill(t)) || t.backgroundFill;
  if (mode === "color") return t.backgroundFillColor;
  // "black" draws nothing: the canvas starts out black.
  return mode === "blur" ? "blur" : undefined;
}

/**
 * The width to decode a clip's frames at (the height follows from the source's
 * shape): as sharp as the canvas shows it at its closest, never more than the
 * source has and never less than the whole picture on the canvas. Decoded
 * whole and without bars, because a crop and a fit are measured on the picture,
 * and bars in the frame would hide the rows beneath the clip.
 */
export function mediaDecodeWidth(
  source: Size,
  canvas: Size,
  transform: Pick<Transform, "scale" | "crop" | "fitBox" | "fitMode">,
  canvasFit: CanvasFit,
  keyframes: readonly Keyframe[] = [],
): number {
  const keyed = (property: string) =>
    keyframes
      .filter((k) => k.property === property && typeof k.value === "number")
      .map((k) => Math.abs(k.value as number));
  const { crop, scale } = transform;
  // "none" draws a frame at its own size, which has to be the source's then.
  const fit = transform.fitBox ? transform.fitMode : crop ? undefined : canvasFit;
  if (fit === "none") return source.width;
  const zoom = Math.max(
    Math.abs(scale.x),
    Math.abs(scale.y),
    ...keyed("scale.x"),
    ...keyed("scale.y"),
  );
  const closest = crop && {
    ...crop,
    width: Math.min(crop.width, ...keyed("crop.width")),
    height: Math.min(crop.height, ...keyed("crop.height")),
  };
  const { kept, drawW, drawH } = mediaPlacement({ ...transform, crop: closest }, source, canvas, canvasFit);
  const shown = Math.max(drawW / kept.sw, drawH / kept.sh) * zoom;
  const whole = Math.min(canvas.width / source.width, canvas.height / source.height);
  return Math.max(1, Math.round(source.width * Math.min(1, Math.max(shown, whole))));
}

/** The same for a video's clip on its row, in a file of the size given. */
export function clipDecodeWidth(clip: Clip, trackType: Track["type"], source: Size, output: Size): number {
  const { transform, keyframes } = clip;
  const fit = clipHonorsCanvasFit(trackType, "video") ? normalizeCanvasFit(transform.fitMode) : "contain";
  return mediaDecodeWidth(source, output, transform, fit, keyframes);
}

export interface MediaFrame {
  /** The clip's transform, with its 3D tilt folded in (`fold3DTransform`). */
  transform: Transform;
  /** The picture's own size, as decoded. */
  source: Size;
  canvas: Size;
  opacity: number;
  /** How a picture without a box or a crop is sized (see `clipHonorsCanvasFit`). */
  canvasFit?: CanvasFit;
  /** The size "none" draws at, where the decoder scaled the frame. */
  nativeSize?: Size;
  /** Output pixels per project pixel: blur and corners are set in project pixels. */
  outputScale?: number;
}

export function drawMediaFrame(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  frame: CanvasImageSource,
  { transform: t, source, canvas, opacity, canvasFit = "contain", nativeSize, outputScale = 1 }: MediaFrame,
): void {
  const { kept, box, drawW, drawH } = mediaPlacement(t, source, canvas, canvasFit, nativeSize);

  ctx.save();
  ctx.globalAlpha = opacity;

  const fill = fillBehind(t, { width: kept.sw, height: kept.sh }, canvas);
  if (fill === "blur") {
    // Drawn past the edges, where the blur would let the canvas show through.
    const blur = FILL_BLUR * outputScale;
    ctx.filter = `blur(${blur}px)`;
    ctx.drawImage(
      frame,
      kept.sx, kept.sy, kept.sw, kept.sh,
      -blur, -blur, canvas.width + 2 * blur, canvas.height + 2 * blur,
    );
    ctx.filter = "none";
  } else if (fill) {
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  const clipTo = (left: number, top: number, w: number, h: number, size = 1) => {
    ctx.beginPath();
    ctx.roundRect(left, top, w, h, Math.min((t.borderRadius ?? 0) * outputScale * size, w / 2, h / 2));
    ctx.clip();
  };
  ctx.translate(box.x + box.w / 2 + t.position.x, box.y + box.h / 2 + t.position.y);
  ctx.rotate((t.rotation * Math.PI) / 180);
  if (t.fitBox) {
    const share = boxShare(t);
    const [w, h] = [box.w * share.x, box.h * share.y];
    clipTo(-w / 2, -h / 2, w, h, Math.min(share.x, share.y));
  }
  ctx.scale(t.scale.x, t.scale.y);
  const x = -drawW * t.anchor.x;
  const y = -drawH * t.anchor.y;
  // Its own corners too: whole inside its box, it can be smaller.
  if (t.borderRadius) clipTo(x, y, drawW, drawH);
  ctx.drawImage(frame, kept.sx, kept.sy, kept.sw, kept.sh, x, y, drawW, drawH);
  ctx.restore();
}
