/**
 * Track B talking-portrait worker — Asyncify ORT WebGPU, serial session create.
 * JoyVASA motion → LivePortrait SPADE frames → client muxes with Kokoro audio.
 */

/// <reference lib="webworker" />

import { loadOrtWebGpuAsyncify } from "../browser-ai/ort-asyncify";
import {
  generateJoyVasaMotion,
  loadJoyVasaRuntime,
  type JoyVasaRuntime,
} from "./pipeline/joyvasa-motion";
import {
  loadLivePortraitRuntime,
  renderLivePortraitFrames,
  type LivePortraitRuntime,
} from "./pipeline/liveportrait-render";
import { resolvePackKind } from "./pipeline/model-pack";

export type TalkingPortraitWorkerRequest =
  | {
      type: "generate";
      id: string;
      image: ArrayBuffer;
      imageMime: string;
      /** The speech as mono float32 PCM at 16 kHz, decoded on the page: a worker has no OfflineAudioContext. */
      pcm16k: ArrayBuffer;
      pcmDuration: number;
      modelBaseUrl: string;
      quality: "preview" | "quality";
      fps: number;
      durationHint?: number;
    }
  | { type: "abort"; id: string }
  | { type: "unload" };

export type TalkingPortraitWorkerResponse =
  | { type: "progress"; id: string; phase: string; pct?: number; message?: string }
  | {
      type: "done";
      id: string;
      /** Encoded PNG frames for transfer (bitmaps not always transferable across bundlers) */
      frames: ArrayBuffer[];
      width: number;
      height: number;
      fps: number;
      mode: "neural";
    }
  | { type: "error"; id: string; message: string }
  | { type: "unavailable"; id: string; message: string };

let aborted = false;
let currentId: string | null = null;
let joyRuntime: JoyVasaRuntime | null = null;
let lpRuntime: LivePortraitRuntime | null = null;

function post(msg: TalkingPortraitWorkerResponse) {
  (self as DedicatedWorkerGlobalScope).postMessage(msg);
}

async function releaseSessions() {
  joyRuntime?.release();
  joyRuntime = null;
  lpRuntime?.release();
  lpRuntime = null;
}

async function bitmapsToPngBuffers(bitmaps: ImageBitmap[]): Promise<{
  buffers: ArrayBuffer[];
  width: number;
  height: number;
}> {
  const buffers: ArrayBuffer[] = [];
  let width = 256;
  let height = 256;
  for (const bmp of bitmaps) {
    width = bmp.width;
    height = bmp.height;
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    canvas.getContext("2d")!.drawImage(bmp, 0, 0);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    buffers.push(await blob.arrayBuffer());
    bmp.close();
  }
  return { buffers, width, height };
}

async function handleGenerate(
  req: Extract<TalkingPortraitWorkerRequest, { type: "generate" }>,
) {
  aborted = false;
  currentId = req.id;
  const progress = (phase: string, pct: number, message?: string) => {
    post({ type: "progress", id: req.id, phase, pct, message });
  };

  try {
    const pack = await resolvePackKind(req.modelBaseUrl);
    if (pack === "none") {
      post({
        type: "unavailable",
        id: req.id,
        message: "Neural model pack incomplete",
      });
      return;
    }

    progress("ort", 5, "Loading Asyncify ORT WebGPU…");
    const ort = await loadOrtWebGpuAsyncify();

    if (!joyRuntime) {
      progress("models", 10, "Loading JoyVASA…");
      joyRuntime = await loadJoyVasaRuntime(ort, req.modelBaseUrl, (message, pct) =>
        progress("models", pct, message),
      );
    }
    if (aborted || currentId !== req.id) {
      post({ type: "error", id: req.id, message: "Aborted" });
      return;
    }

    if (!lpRuntime || lpRuntime.quality !== req.quality) {
      lpRuntime?.release();
      lpRuntime = null;
      progress("models", 60, "Loading LivePortrait WebGPU…");
      lpRuntime = await loadLivePortraitRuntime(
        ort,
        req.modelBaseUrl,
        req.quality,
        (message, pct) => progress("models", pct, message),
      );
    }

    const samples = new Float32Array(req.pcm16k);
    const duration = req.pcmDuration;
    const motion = await generateJoyVasaMotion(
      ort,
      joyRuntime,
      samples,
      (message, pct) => progress("motion", pct, message),
      () => aborted || currentId !== req.id,
    );

    const imageBlob = new Blob([req.image], { type: req.imageMime || "image/png" });
    const bitmaps = await renderLivePortraitFrames(ort, lpRuntime, imageBlob, motion, {
      durationSec: req.durationHint ?? duration,
      renderFps: req.fps,
      // Quality uses denser neural samples; preview stays sparse for speed.
      neuralFps: req.quality === "quality" ? 4 : 2,
      aborted: () => aborted || currentId !== req.id,
      onProgress: (message, pct) => progress("render", pct, message),
    });

    progress("encode", 96, "Encoding frames…");
    const { buffers, width, height } = await bitmapsToPngBuffers(bitmaps);
    const done: TalkingPortraitWorkerResponse = {
      type: "done",
      id: req.id,
      frames: buffers,
      width,
      height,
      fps: req.fps,
      mode: "neural",
    };
    (self as DedicatedWorkerGlobalScope).postMessage(done, buffers);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn("[talking-portrait.worker]", message);
    post({ type: "error", id: req.id, message });
  }
}

/** Serialize generates — overlapping jobs corrupt shared ORT sessions. */
let generateQueue: Promise<void> = Promise.resolve();

self.onmessage = (ev: MessageEvent<TalkingPortraitWorkerRequest>) => {
  const msg = ev.data;
  if (msg.type === "abort") {
    if (!currentId || msg.id === currentId) aborted = true;
    return;
  }
  if (msg.type === "unload") {
    aborted = true;
    currentId = null;
    void releaseSessions();
    return;
  }
  if (msg.type === "generate") {
    if (currentId) {
      post({
        type: "error",
        id: msg.id,
        message: "Talking-portrait worker busy — wait for the current job to finish",
      });
      return;
    }
    generateQueue = generateQueue
      .then(() => handleGenerate(msg))
      .catch(() => undefined)
      .then(() => {
        if (currentId === msg.id) currentId = null;
      });
  }
};
