/**
 * In-tab image animation. Two model-free paths, both drawn on the main thread:
 * a camera move read from the prompt, and a drift warp from the X / Y strength.
 * Nothing downloads and no GPU is held. (The SD-Turbo redraw that once ran here
 * was removed with SD-Turbo, 2026-11-21.)
 */

import {
  LOCAL_MOTION_MAX_FRAMES,
  LOCAL_MOTION_MIN_FRAMES,
} from "@/lib/ai-scene/local-motion";
import { muxFramesToWebM } from "../browser-ai/mux-frames";
import { type CameraMove, cameraMoveFromPrompt } from "./camera-move";
import { generateCameraMoveFrames, generateMotionFrames } from "./pipeline/motion-warp";

export type I2VProgress = {
  phase: string;
  message?: string;
  pct?: number;
};

export interface I2VGenerateParams {
  image: Blob;
  motionPrompt?: string;
  strengthX?: number;
  strengthY?: number;
  frames?: number;
  fps?: number;
  /** The clip's width over its height: what the call asked for, or the canvas's. The still's own when left out. */
  shape?: number;
  signal?: AbortSignal;
}

function clampFrames(frames?: number): number {
  return Math.min(
    LOCAL_MOTION_MAX_FRAMES,
    Math.max(LOCAL_MOTION_MIN_FRAMES, frames ?? 8),
  );
}

/**
 * A prompt that only moves the camera, drawn in this tab by the geometric path:
 * no worker and no weights. Direction and speed come from
 * the prompt, so the caller's strengthX / strengthY are not used.
 */
async function generateCameraMove(
  params: I2VGenerateParams,
  move: CameraMove,
  onProgress?: (p: I2VProgress) => void,
): Promise<I2VResult> {
  const frames = clampFrames(params.frames);
  const fps = params.fps ?? 6;
  const { signal } = params;
  try {
    if (signal?.aborted) return { ok: false, message: "Aborted" };
    onProgress?.({ phase: "warp", message: `Camera move: ${move.label}…`, pct: 30 });
    const bitmaps = await generateCameraMoveFrames(params.image, move, { frames, fps, shape: params.shape });
    try {
      if (signal?.aborted) return { ok: false, message: "Aborted" };
      onProgress?.({ phase: "mux", message: "Muxing WebM…", pct: 85 });
      const blob = await muxFramesToWebM(
        bitmaps.map((bitmap) => ({ bitmap, durationSec: 1 / fps })),
        { width: bitmaps[0].width, height: bitmaps[0].height, fps },
      );
      if (signal?.aborted) return { ok: false, message: "Aborted" };
      onProgress?.({ phase: "complete", message: `Done (camera move: ${move.label})`, pct: 100 });
      return { ok: true, blob, mode: "geometric", cameraMove: move.label };
    } finally {
      for (const b of bitmaps) b.close();
    }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

type I2VResult =
  /** `cameraMove` names the move when the prompt asked only for one. */
  | { ok: true; blob: Blob; mode: "geometric"; cameraMove?: string }
  | { ok: false; message: string };

async function generateDrift(
  params: I2VGenerateParams,
  onProgress?: (p: I2VProgress) => void,
): Promise<I2VResult> {
  const frames = clampFrames(params.frames);
  const fps = params.fps ?? 6;
  const { signal } = params;
  try {
    if (signal?.aborted) return { ok: false, message: "Aborted" };
    onProgress?.({ phase: "warp", message: "Motion warp…", pct: 30 });
    const bitmaps = await generateMotionFrames(params.image, {
      frames,
      strengthX: params.strengthX ?? 12,
      strengthY: params.strengthY ?? 12,
      shape: params.shape,
    });
    try {
      if (signal?.aborted) return { ok: false, message: "Aborted" };
      onProgress?.({ phase: "mux", message: "Muxing WebM…", pct: 85 });
      const blob = await muxFramesToWebM(
        bitmaps.map((bitmap) => ({ bitmap, durationSec: 1 / fps })),
        { width: bitmaps[0].width, height: bitmaps[0].height, fps },
      );
      if (signal?.aborted) return { ok: false, message: "Aborted" };
      onProgress?.({ phase: "complete", message: "Done", pct: 100 });
      return { ok: true, blob, mode: "geometric" };
    } finally {
      for (const b of bitmaps) b.close();
    }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

/** One at a time: two warps at once would fight over the main thread. */
let generateChain: Promise<unknown> = Promise.resolve();

export function generateI2V(
  params: I2VGenerateParams,
  onProgress?: (p: I2VProgress) => void,
): Promise<I2VResult> {
  const move = cameraMoveFromPrompt(params.motionPrompt);
  const job = () => (move ? generateCameraMove(params, move, onProgress) : generateDrift(params, onProgress));
  const run = generateChain.then(job, job);
  generateChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
