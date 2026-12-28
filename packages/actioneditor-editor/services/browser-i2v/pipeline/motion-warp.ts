/**
 * Image / latent motion-field warping (Text2Video-Zero / WebT2V style).
 * Pixel-space warp is used when ONNX latents are unavailable; latent warp
 * applies the same δ schedule on Float32Array tensors [1,4,H,W].
 */

import type { CameraMove, CameraSpeed } from "../camera-move";

export interface MotionWarpOptions {
  frames: number;
  strengthX: number;
  strengthY: number;
  /** The clip's width over its height; the still's own when left out. */
  shape?: number;
}

/** About the pixels of an 854 x 480 frame in every shape: up to 48 frames are held at once. */
const CLIP_PIXELS = 854 * 480;

/**
 * The size a clip is drawn at: `shape` (width over height) when the caller has one, else the
 * still's own. Even sides, which video encoders need. (Every clip was a 512 square until
 * 2026-12-27, so a wide or tall canvas cut most of the picture away.)
 */
export function clipFrame(still: { width: number; height: number }, shape?: number): { width: number; height: number } {
  const own = still.width > 0 && still.height > 0 ? still.width / still.height : 1;
  const ratio = Math.min(4, Math.max(1 / 4, shape && shape > 0 ? shape : own));
  const height = 2 * Math.round(Math.sqrt(CLIP_PIXELS / ratio) / 2);
  return { width: 2 * Math.round((height * ratio) / 2), height };
}

/** Per-frame translation in pixels (or latent cells when scaled). */
export function motionDeltas(
  frames: number,
  strengthX: number,
  strengthY: number,
): Array<{ dx: number; dy: number }> {
  const out: Array<{ dx: number; dy: number }> = [];
  for (let k = 0; k < frames; k++) {
    const t = frames <= 1 ? 0 : k / (frames - 1);
    out.push({ dx: strengthX * t, dy: strengthY * t });
  }
  return out;
}

/**
 * Generate N motion-warped frames from a still (camera/parallax preview): the picture slides by
 * (strengthX, strengthY) pixels over the clip. It is drawn larger than the frame by that much, so
 * it covers the frame all the way and no edge shows.
 */
export async function generateMotionFrames(
  image: Blob,
  opts: MotionWarpOptions,
): Promise<ImageBitmap[]> {
  const bmp = await createImageBitmap(image);
  try {
    const { width, height } = clipFrame(bmp, opts.shape);
    const scale = Math.max((width + Math.abs(opts.strengthX)) / bmp.width, (height + Math.abs(opts.strengthY)) / bmp.height);
    const w = bmp.width * scale;
    const h = bmp.height * scale;
    // Centred halfway through the drift.
    const left = (width - w - opts.strengthX) / 2;
    const top = (height - h - opts.strengthY) / 2;
    return motionDeltas(opts.frames, opts.strengthX, opts.strengthY).map(({ dx, dy }) => {
      const { canvas, ctx } = frameCanvas(width, height);
      ctx.drawImage(bmp, left + dx, top + dy, w, h);
      return canvas.transferToImageBitmap();
    });
  } finally {
    bmp.close();
  }
}

function frameCanvas(width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("OffscreenCanvas 2D context unavailable");
  ctx.imageSmoothingQuality = "high";
  return { canvas, ctx };
}

/**
 * How far a camera move goes in a second, by the speed its prompt asked for. A
 * pan or tilt travels this fraction of the frame; a zoom grows the picture by
 * this fraction, compounded. The caps keep a long clip from cropping the still
 * to a blur.
 */
export const CAMERA_PAN_PER_SEC: Record<CameraSpeed, number> = { slow: 0.05, normal: 0.1, fast: 0.2 };
export const CAMERA_ZOOM_PER_SEC: Record<CameraSpeed, number> = { slow: 0.06, normal: 0.12, fast: 0.24 };
export const CAMERA_MAX_TRAVEL = 0.3;
export const CAMERA_MAX_ZOOM = 1.5;

/** The part of the still that one frame shows, in the still's own pixels and the clip's own shape. */
export interface CameraWindow {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/**
 * One window per frame for a camera move over a `width` x `height` still, each in the clip's `shape`
 * (width over height; the still's own when left out).
 *
 * Every window lies inside the picture, so no frame shows an edge: a pan starts
 * zoomed in just enough to have room to travel, and a still wider than the clip pans
 * across its own spare width. Position moves in equal steps and zoom by an
 * equal ratio per frame, so every frame changes by the same amount.
 */
export function cameraMoveWindows(
  move: Pick<CameraMove, "x" | "y" | "zoom" | "speed">,
  opts: { frames: number; fps: number; width: number; height: number; shape?: number },
): CameraWindow[] {
  const frames = Math.max(1, Math.round(opts.frames));
  const seconds = frames / Math.max(1, opts.fps);
  const shape = opts.shape ?? opts.width / opts.height;
  // The largest window of that shape the still holds.
  const fullW = Math.min(opts.width, opts.height * shape);
  const fullH = fullW / shape;
  const travel = Math.min(CAMERA_MAX_TRAVEL, CAMERA_PAN_PER_SEC[move.speed] * seconds);
  const dx = move.x * travel * fullW;
  // Rows grow downward, so the view moving up is a smaller y.
  const dy = -move.y * travel * fullH;
  const zoomEnd =
    move.zoom === 0 ? 1 : Math.min(CAMERA_MAX_ZOOM, (1 + CAMERA_ZOOM_PER_SEC[move.speed]) ** seconds);
  const room = Math.max(1, fullW / (opts.width - Math.abs(dx)), fullH / (opts.height - Math.abs(dy)));
  const out: CameraWindow[] = [];
  for (let k = 0; k < frames; k++) {
    const t = frames === 1 ? 0 : k / (frames - 1);
    const zoom = move.zoom > 0 ? zoomEnd ** t : zoomEnd ** (1 - t);
    const w = fullW / (room * zoom);
    const h = fullH / (room * zoom);
    const cx = opts.width / 2 + dx * (t - 0.5);
    const cy = opts.height / 2 + dy * (t - 0.5);
    out.push({ sx: cx - w / 2, sy: cy - h / 2, sw: w, sh: h });
  }
  return out;
}

/**
 * The frames of a camera move over a still, each window drawn from the
 * original picture (so a zoom keeps the still's own detail) at the clip's size (clipFrame).
 */
export async function generateCameraMoveFrames(
  image: Blob,
  move: Pick<CameraMove, "x" | "y" | "zoom" | "speed">,
  opts: { frames: number; fps: number; shape?: number },
): Promise<ImageBitmap[]> {
  const bmp = await createImageBitmap(image);
  try {
    const { width, height } = clipFrame(bmp, opts.shape);
    const windows = cameraMoveWindows(move, { frames: opts.frames, fps: opts.fps, width: bmp.width, height: bmp.height, shape: width / height });
    return windows.map(({ sx, sy, sw, sh }) => {
      const { canvas, ctx } = frameCanvas(width, height);
      ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, width, height);
      return canvas.transferToImageBitmap();
    });
  } finally {
    bmp.close();
  }
}

/** Grid-sample style latent translation (channels-first NCHW float32). */
export function warpLatentNchw(
  latent: Float32Array,
  channels: number,
  h: number,
  w: number,
  dx: number,
  dy: number,
): Float32Array {
  const out = new Float32Array(latent.length);
  for (let c = 0; c < channels; c++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const sx = Math.min(w - 1, Math.max(0, Math.round(x - dx)));
        const sy = Math.min(h - 1, Math.max(0, Math.round(y - dy)));
        out[c * h * w + y * w + x] = latent[c * h * w + sy * w + sx];
      }
    }
  }
  return out;
}
