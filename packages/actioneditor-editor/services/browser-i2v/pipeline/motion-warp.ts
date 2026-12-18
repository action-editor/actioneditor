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
  width: number;
  height: number;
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

/** Warp a source canvas/bitmap by translation with edge clamp. */
export function warpImageBitmap(
  source: CanvasImageSource,
  width: number,
  height: number,
  dx: number,
  dy: number,
): ImageBitmap {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(source, dx, dy, width, height);
  // OffscreenCanvas.convertToBlob is async; use transfer for ImageBitmap
  return canvas.transferToImageBitmap();
}

export async function prepareSquareBitmap(
  source: Blob | ImageBitmap,
  size = 512,
): Promise<ImageBitmap> {
  const bmp = source instanceof Blob ? await createImageBitmap(source) : source;
  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext("2d")!;
  const scale = Math.max(size / bmp.width, size / bmp.height);
  const w = bmp.width * scale;
  const h = bmp.height * scale;
  const x = (size - w) / 2;
  const y = (size - h) / 2;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(bmp, x, y, w, h);
  if (source instanceof Blob) bmp.close();
  return canvas.transferToImageBitmap();
}

/**
 * Generate N motion-warped frames from a still (camera/parallax preview).
 * This is the WebT2V motion-field stage; diffusion denoise is applied separately when ONNX is loaded.
 */
export async function generateMotionFrames(
  image: Blob,
  opts: MotionWarpOptions,
): Promise<ImageBitmap[]> {
  const base = await prepareSquareBitmap(image, opts.width);
  const deltas = motionDeltas(opts.frames, opts.strengthX, opts.strengthY);
  const frames: ImageBitmap[] = [];
  for (const { dx, dy } of deltas) {
    frames.push(warpImageBitmap(base, opts.width, opts.height, dx, dy));
  }
  base.close();
  return frames;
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

/** The square of the still that one frame shows, in the still's own pixels. */
export interface CameraWindow {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/**
 * One window per frame for a camera move over a `width` x `height` still.
 *
 * Every window lies inside the picture, so no frame shows an edge: a pan starts
 * zoomed in just enough to have room to travel, and a landscape still pans
 * across its own spare width. Position moves in equal steps and zoom by an
 * equal ratio per frame, so every frame changes by the same amount.
 */
export function cameraMoveWindows(
  move: Pick<CameraMove, "x" | "y" | "zoom" | "speed">,
  opts: { frames: number; fps: number; width: number; height: number },
): CameraWindow[] {
  const frames = Math.max(1, Math.round(opts.frames));
  const seconds = frames / Math.max(1, opts.fps);
  const side = Math.min(opts.width, opts.height);
  const travel = Math.min(CAMERA_MAX_TRAVEL, CAMERA_PAN_PER_SEC[move.speed] * seconds) * side;
  const dx = move.x * travel;
  // Rows grow downward, so the view moving up is a smaller y.
  const dy = -move.y * travel;
  const zoomEnd =
    move.zoom === 0 ? 1 : Math.min(CAMERA_MAX_ZOOM, (1 + CAMERA_ZOOM_PER_SEC[move.speed]) ** seconds);
  const room = Math.max(1, side / (opts.width - Math.abs(dx)), side / (opts.height - Math.abs(dy)));
  const out: CameraWindow[] = [];
  for (let k = 0; k < frames; k++) {
    const t = frames === 1 ? 0 : k / (frames - 1);
    const zoom = move.zoom > 0 ? zoomEnd ** t : zoomEnd ** (1 - t);
    const w = side / (room * zoom);
    const cx = opts.width / 2 + dx * (t - 0.5);
    const cy = opts.height / 2 + dy * (t - 0.5);
    out.push({ sx: cx - w / 2, sy: cy - w / 2, sw: w, sh: w });
  }
  return out;
}

/**
 * The frames of a camera move over a still, each window drawn from the
 * original picture (so a zoom keeps the still's own detail) at `size` x `size`.
 */
export async function generateCameraMoveFrames(
  image: Blob,
  move: Pick<CameraMove, "x" | "y" | "zoom" | "speed">,
  opts: { frames: number; fps: number; size: number },
): Promise<ImageBitmap[]> {
  const bmp = await createImageBitmap(image);
  try {
    const windows = cameraMoveWindows(move, { frames: opts.frames, fps: opts.fps, width: bmp.width, height: bmp.height });
    return windows.map(({ sx, sy, sw, sh }) => {
      const canvas = new OffscreenCanvas(opts.size, opts.size);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("OffscreenCanvas 2D context unavailable");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, opts.size, opts.size);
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
