/**
 * motion-tracking-frames.ts — Decoded frames for the motion tracking engine.
 *
 * The engine is deliberately ignorant of where pixels come from. This module is
 * the browser implementation: it resolves a clip to a playable URL, seeks a
 * hidden <video> frame by frame, and reads the pixels back off a canvas.
 *
 * Frames are read at the video's native resolution so that a tracking region
 * entered in project pixels needs no coordinate conversion — the class of bug
 * that makes a tracker look subtly broken.
 */

import {
  type FramePixels,
  resolveClipSource,
  type TrackedFaceBox,
  type TrackingFaceDetector,
  type TrackingFrameSource,
} from "@actioneditor/core";
import type { FaceLookOptions } from "@actioneditor/core/ai/face-looks";
import { useProjectStore } from "../stores/project-store";

/** How long to wait for a single seek before calling the decode stalled. */
const SEEK_TIMEOUT_MS = 8000;
const LOAD_TIMEOUT_MS = 15000;

export interface ClipFrameSource extends TrackingFrameSource {
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  /** Frames available from the clip's in-point onward. */
  readonly frameCount: number;
  /** The second of the original video that frame 0 shows. */
  readonly inPoint: number;
  dispose(): void;
}

function waitForEvent(
  target: HTMLVideoElement,
  event: string,
  timeoutMs: number,
  what: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      target.removeEventListener(event, onEvent);
      target.removeEventListener("error", onError);
      clearTimeout(timer);
    };
    const onEvent = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${what} failed: the video could not be decoded.`));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${what} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    target.addEventListener(event, onEvent);
    target.addEventListener("error", onError);
  });
}

/**
 * Builds a frame source for a timeline clip.
 *
 * Frame 0 is the clip's in-point, not the start of the source media, so tracking
 * frame numbers line up with the keyframes the editor will write.
 */
export async function createClipFrameSource(
  clipId: string,
  options: { frameRate?: number } = {},
): Promise<ClipFrameSource> {
  const store = useProjectStore.getState();
  const clip = store.project?.timeline.tracks
    .flatMap((t) => t.clips)
    .find((c) => c.id === clipId);
  if (!clip) {
    throw new Error("Clip not found.");
  }

  const mediaItem = store.getMediaItem(clip.mediaId);
  if (!mediaItem) {
    throw new Error("The clip's media is not in the library.");
  }
  if (mediaItem.type !== "video") {
    throw new Error("Motion tracking needs a video clip.");
  }

  // A local blob decodes without a network round trip per seek, so prefer it.
  const blobUrl = mediaItem.blob ? URL.createObjectURL(mediaItem.blob) : null;
  const src = blobUrl ?? mediaItem.originalUrl;
  if (!src) {
    throw new Error(
      "The clip's video is not available locally. Reload the project media and try again.",
    );
  }

  const video = document.createElement("video");
  video.crossOrigin = "anonymous";
  video.preload = "auto";
  video.muted = true;
  video.playsInline = true;
  video.src = src;

  const revoke = () => {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
  };

  try {
    await waitForEvent(video, "loadeddata", LOAD_TIMEOUT_MS, "Loading video");
  } catch (err) {
    revoke();
    video.src = "";
    throw err;
  }

  const width = video.videoWidth;
  const height = video.videoHeight;
  if (width === 0 || height === 0) {
    revoke();
    video.src = "";
    throw new Error("The video reported zero dimensions.");
  }

  const frameRate =
    options.frameRate ??
    store.project?.settings.frameRate ??
    30;

  // The clip's in/out points, so frame 0 is the first frame the viewer sees.
  const inPoint = clip.inPoint;
  const sourceDuration = Number.isFinite(video.duration) ? video.duration : 0;
  const outPoint =
    clip.outPoint > inPoint ? clip.outPoint : sourceDuration || inPoint;
  const trackableSeconds = Math.max(0, outPoint - inPoint);
  const frameCount = Math.floor(trackableSeconds * frameRate);
  if (frameCount < 2) {
    revoke();
    video.src = "";
    throw new Error("The clip is too short to track.");
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  // getImageData on every frame is exactly the access pattern this hint is for.
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    revoke();
    video.src = "";
    throw new Error("Could not create a 2D canvas context.");
  }

  let disposed = false;

  return {
    width,
    height,
    frameRate,
    frameCount,
    inPoint: resolveClipSource(clip, mediaItem, store.project.mediaLibrary.items).windowStartSec,

    async getFrame(frameIndex: number): Promise<FramePixels | null> {
      if (disposed) return null;
      if (frameIndex < 0 || frameIndex >= frameCount) return null;

      // Aim for the middle of the frame's interval: seeking to the exact
      // boundary lands on either neighbour depending on rounding.
      const target = inPoint + (frameIndex + 0.5) / frameRate;
      if (Number.isFinite(video.duration) && target >= video.duration) {
        return null;
      }

      if (Math.abs(video.currentTime - target) > 1 / (frameRate * 4)) {
        video.currentTime = target;
        await waitForEvent(
          video,
          "seeked",
          SEEK_TIMEOUT_MS,
          `Seeking to frame ${frameIndex}`,
        );
      }

      ctx.drawImage(video, 0, 0, width, height);
      return ctx.getImageData(0, 0, width, height);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      revoke();
      video.pause();
      video.removeAttribute("src");
      video.load();
      canvas.width = 0;
      canvas.height = 0;
    },
  };
}

/**
 * Adapts the shared BlazeFace providers to the engine's detector interface.
 *
 * The providers take an ImageBitmap; the engine hands out raw pixels so it stays
 * testable outside a browser. Converting here keeps that boundary intact.
 */
export async function createTrackingFaceDetector(): Promise<
  TrackingFaceDetector & { name: string; dispose(): void }
> {
  const { createFaceDetector } = await import(
    "@actioneditor/core/ai/face-detector-provider"
  );
  const provider = await createFaceDetector();

  return {
    name: provider.name,
    async detectInFrame(frame: FramePixels, options?: FaceLookOptions): Promise<TrackedFaceBox[]> {
      // Constructed empty then filled: passing a view straight to the
      // constructor trips the ArrayBufferLike overload.
      const image = new ImageData(frame.width, frame.height);
      image.data.set(frame.data);
      const bitmap = await createImageBitmap(image);
      try {
        const faces = await provider.detect(bitmap, options);
        return faces.map((f) => ({
          x: f.x,
          y: f.y,
          width: f.width,
          height: f.height,
        }));
      } finally {
        bitmap.close();
      }
    },
    dispose(): void {
      provider.dispose();
    },
  };
}
