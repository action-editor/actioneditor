/**
 * Still + Kokoro → talking portrait WebM (JoyVASA+LivePortrait when models present).
 */

import { ensureTTSLoaded, generateTTS } from "@/lib/editor/service-bridge";
import { phoneRefusedMessage } from "@/lib/device/phone-local-ai";
import type { DownloadMode, DownloadTarget } from "@/lib/browser-ai/download-consent";
import { registerSharedTask } from "@/lib/browser-ai/shared-models/host";
import {
  abortGpuTrackCalls,
  acquireBrowserAi,
  isWebGpuAvailable,
  noteBrowserAiGone,
  onceMoreIfAllowedHere,
  registerBrowserAiUnloader,
  releaseBrowserAi,
  runOnGpuTrack,
  serveOtherTab,
} from "../browser-ai/gpu-arbitration";
import { resolveModelBase } from "../browser-ai/model-bases";
import { probeAllModels } from "../browser-ai/model-cache";
import { muxFramesToWebM } from "../browser-ai/mux-frames";
import { decodeAudioRmsEnvelope, renderLiteTalkingFrames } from "./pipeline/audio-drive";
import { isGpuDeviceLostMessage } from "./pipeline/gpu-errors";
import { decodeMonoPcm16k } from "./pipeline/joyvasa-motion";
import { JOYVASA_FILES, LP_WEBGPU_FILES } from "./pipeline/model-pack";
import type {
  TalkingPortraitWorkerRequest,
  TalkingPortraitWorkerResponse,
} from "./talking-portrait.worker";

export type TalkingPortraitProgress = {
  phase: string;
  message?: string;
  pct?: number;
};

export interface TalkingPortraitParams {
  image: Blob;
  script: string;
  voiceId?: string;
  /** Speaking rate multiplier handed to the TTS bridge. */
  speed?: number;
  /** Chatterbox expressiveness; only read for a cloned voice. */
  exaggeration?: number;
  fps?: number;
  modelBaseUrl?: string;
  /** 256 preview (default) or 512 quality bake when quality generator weights exist */
  quality?: "preview" | "quality";
  signal?: AbortSignal;
  /**
   * The portrait models' first load is a download of about 705 MB, and the
   * voice's model one of its own: "ask" (the default) shows the question in
   * this tab, "never" (background work) uses only models already here.
   */
  download?: DownloadMode;
}

let worker: Worker | null = null;
let aborted = false;
let currentId: string | null = null;
let generateChain: Promise<unknown> = Promise.resolve();
let jobReject: ((err: Error) => void) | null = null;

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL("./talking-portrait.worker.ts", import.meta.url), {
      type: "module",
    });
    const created = worker;
    worker.addEventListener("error", (e) => {
      const err = new Error(e.message || "Talking-portrait worker crashed");
      jobReject?.(err);
      jobReject = null;
      dropDeadWorker(created);
    });
  }
  return worker;
}

/** The models died with their worker: it is closed, and the ledger and the model lock let go too. */
function dropDeadWorker(dead: Worker): void {
  if (worker !== dead) return;
  worker = null;
  currentId = null;
  dead.terminate();
  noteBrowserAiGone("talking-portrait");
}

export async function terminateTalkingPortraitWorker(): Promise<void> {
  aborted = true;
  const reject = jobReject;
  jobReject = null;
  if (worker) {
    try {
      worker.postMessage({ type: "unload" } satisfies TalkingPortraitWorkerRequest);
    } catch {
      /* ignore */
    }
    worker.terminate();
    worker = null;
  }
  currentId = null;
  reject?.(new Error("Talking-portrait worker terminated"));
  await releaseBrowserAi("talking-portrait");
  // Unloaded by a caller rather than the manager: the ledger and the lock follow.
  noteBrowserAiGone("talking-portrait");
}

registerBrowserAiUnloader("talking-portrait", async () => {
  await terminateTalkingPortraitWorker();
});

export async function detectTalkingPortraitCapabilities(): Promise<{ webgpu: boolean }> {
  return { webgpu: await isWebGpuAvailable() };
}

/**
 * The base actually holding a pack: same-origin if weights were vendored there,
 * otherwise the model mirror bucket. `resolvePackKind` is the usability test because
 * this track accepts two different pack layouts, and any single sentinel file would
 * accept a base that only satisfies the other one.
 */
async function resolveTalkingPortraitBase(explicit?: string): Promise<string> {
  if (explicit) return explicit.replace(/\/$/, "");
  const { resolvePackKind } = await import("./pipeline/model-pack");
  return resolveModelBase(
    "browser-talking-portrait",
    async (base) => (await resolvePackKind(base)) !== "none",
  );
}

/** Probe whether neural JoyVASA/LivePortrait weights are reachable. */
export async function probeTalkingPortraitNeuralModels(
  modelBaseUrl?: string,
): Promise<{ configured: boolean; missing: string[] }> {
  const base = await resolveTalkingPortraitBase(modelBaseUrl);
  const { resolvePackKind } = await import("./pipeline/model-pack");
  const kind = await resolvePackKind(base);
  if (kind !== "none") return { configured: true, missing: [] };
  const { missing } = await probeAllModels(base, [
    JOYVASA_FILES.denoiser,
    LP_WEBGPU_FILES.appearance,
    JOYVASA_FILES.hubertAlias,
    JOYVASA_FILES.motionAlias,
    LP_WEBGPU_FILES.spadeAlias,
  ]);
  return { configured: false, missing };
}

/**
 * The portrait models' download for a `quality` render at the pack base this
 * job uses, as this browser has them now, or null when no pack is there to
 * download: the worker then finds none and the lite preview is drawn.
 */
async function portraitDownloadTarget(
  explicitBase: string | undefined,
  quality: "preview" | "quality",
): Promise<DownloadTarget | null> {
  const base = await resolveTalkingPortraitBase(explicitBase);
  const { talkingPortraitDownloadTarget } = await import("@/lib/browser-ai/model-downloads");
  const target = await talkingPortraitDownloadTarget(base, quality);
  if (target.downloadBytes === 0) return target;
  const { resolvePackKind } = await import("./pipeline/model-pack");
  const kind = await resolvePackKind(base);
  if (kind === "none") return null;
  return kind === "timeline-studio" ? target : talkingPortraitDownloadTarget(base, quality, kind);
}

/**
 * Asked in the tab the work started in, before the voice is made and before
 * the job goes to whichever tab holds the portrait models. Resolves with the
 * models once they may load (null when nothing would download); throws
 * DownloadConsentError on a no.
 */
async function checkPortraitDownload(
  params: TalkingPortraitParams,
  onProgress?: (p: TalkingPortraitProgress) => void,
): Promise<DownloadTarget | null> {
  // No page (a test, a worker): nothing downloads into a browser there.
  if (typeof window === "undefined") return null;
  const target = await portraitDownloadTarget(params.modelBaseUrl, params.quality ?? "preview");
  if (!target) return null;
  const [{ checkDownload, DOWNLOAD_WAIT_MESSAGE }, { TALKING_PORTRAIT_PURPOSE }] = await Promise.all([
    import("@/lib/browser-ai/download-consent"),
    import("@/lib/browser-ai/model-downloads"),
  ]);
  await checkDownload(target, {
    mode: params.download ?? "ask",
    purpose: TALKING_PORTRAIT_PURPOSE,
    signal: params.signal,
    onAsk: () => onProgress?.({ phase: "waiting", message: DOWNLOAD_WAIT_MESSAGE }),
  });
  return target;
}

/**
 * The last word before this tab loads the portrait models, which never asks:
 * the job may be another tab's, and whoever started it asked where they are (a
 * question still open here is waited for). Throws DownloadConsentError.
 */
async function guardPortraitDownload(params: TalkingPortraitParams): Promise<void> {
  if (typeof window === "undefined") return;
  const target = await portraitDownloadTarget(params.modelBaseUrl, params.quality ?? "preview");
  if (!target) return;
  const { guardDownload } = await import("@/lib/browser-ai/download-consent");
  await guardDownload(target, params.signal);
}

export function abortTalkingPortrait(): void {
  abortGpuTrackCalls("talking-portrait");
  aborted = true;
  if (worker && currentId) {
    worker.postMessage({
      type: "abort",
      id: currentId,
    } satisfies TalkingPortraitWorkerRequest);
  }
}

class NeuralAbortedError extends Error {
  constructor() {
    super("Aborted");
    this.name = "AbortError";
  }
}

/** The neural frames as PNG files, or null when the neural models cannot run. */
type NeuralFrames = { pngs: Blob[]; width: number; height: number } | null;

/**
 * JoyVASA + LivePortrait on whichever tab of this browser holds the portrait
 * models: this one (loading them if no tab has them) or the one that does.
 * The still and the speech go there and the frames come back as PNG Blobs,
 * which cross between tabs by reference (a 256 preview frame is about 80 KB,
 * so ten seconds at 12 fps is about 10 MB); the voice, the lite fallback and
 * the mux stay in this tab.
 */
async function tryNeuralWorker(
  params: TalkingPortraitParams,
  speech: { blob: Blob; duration: number },
  target: DownloadTarget | null,
  onProgress?: (p: TalkingPortraitProgress) => void,
): Promise<{ frames: ImageBitmap[]; width: number; height: number } | null> {
  let out: NeuralFrames;
  try {
    out = await onceMoreIfAllowedHere(target, params.signal, () =>
      runOnGpuTrack<NeuralFrames>({
        owner: "talking-portrait",
        task: "frames",
        payload: {
          image: params.image,
          audio: speech.blob,
          duration: speech.duration,
          quality: params.quality ?? "preview",
          fps: params.fps ?? 12,
          modelBaseUrl: params.modelBaseUrl,
        },
        local: () => neuralFramesHere(params, speech, onProgress),
        signal: params.signal,
        reason: "talking portrait",
        onProgress: (p) => onProgress?.(p as TalkingPortraitProgress),
      }),
    );
  } catch (err) {
    // A stop reads the same wherever the job ran.
    if (aborted || params.signal?.aborted) throw new NeuralAbortedError();
    throw err;
  }
  if (!out) return null;
  const frames: ImageBitmap[] = [];
  for (const png of out.pngs) frames.push(await createImageBitmap(png));
  return { frames, width: out.width, height: out.height };
}

async function neuralPngs(
  params: TalkingPortraitParams,
  speech: { blob: Blob; duration: number },
  onProgress?: (p: TalkingPortraitProgress) => void,
): Promise<{ pngs: ArrayBuffer[]; width: number; height: number } | null> {
  const id = `tp-${Date.now()}`;
  currentId = id;
  const modelBaseUrl = await resolveTalkingPortraitBase(params.modelBaseUrl);
  const imageBuf = await params.image.arrayBuffer();
  // Decoded here, on the page: the worker has no OfflineAudioContext.
  const pcm = await decodeMonoPcm16k(speech.blob);
  const w = getWorker();
  const signal = params.signal;

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      abortTalkingPortrait();
      cleanup();
      reject(new NeuralAbortedError());
    };
    const onMsg = (ev: MessageEvent<TalkingPortraitWorkerResponse>) => {
      const msg = ev.data;
      if (msg.type === "progress" && msg.id === id) {
        onProgress?.({ phase: msg.phase, pct: msg.pct, message: msg.message });
        return;
      }
      if (msg.type === "unavailable" && msg.id === id) {
        cleanup();
        resolve(null);
        return;
      }
      if (msg.type === "error" && msg.id === id) {
        cleanup();
        if (/abort/i.test(msg.message)) {
          reject(new NeuralAbortedError());
          return;
        }
        console.warn("[talking-portrait] Neural worker error:", msg.message);
        // A lost GPU device leaves the worker's sessions dead: close it, so the next job loads afresh.
        if (isGpuDeviceLostMessage(msg.message)) dropDeadWorker(w);
        resolve(null);
        return;
      }
      if (msg.type === "done" && msg.id === id) {
        cleanup();
        resolve({ pngs: msg.frames, width: msg.width, height: msg.height });
      }
    };
    const cleanup = () => {
      w.removeEventListener("message", onMsg);
      signal?.removeEventListener("abort", onAbort);
      if (jobReject === rejectAsError) jobReject = null;
    };
    const rejectAsError = (err: Error) => {
      cleanup();
      reject(err);
    };
    jobReject = rejectAsError;
    signal?.addEventListener("abort", onAbort, { once: true });
    w.addEventListener("message", onMsg);
    const req: TalkingPortraitWorkerRequest = {
      type: "generate",
      id,
      image: imageBuf,
      imageMime: params.image.type || "image/png",
      pcm16k: pcm.samples.buffer as ArrayBuffer,
      pcmDuration: pcm.duration,
      modelBaseUrl,
      quality: params.quality ?? "preview",
      fps: params.fps ?? 12,
      durationHint: speech.duration,
    };
    w.postMessage(req, [imageBuf, req.pcm16k]);
  });
}

async function runGenerateTalkingPortrait(
  params: TalkingPortraitParams,
  onProgress?: (p: TalkingPortraitProgress) => void,
): Promise<
  | { ok: true; blob: Blob; mode: "neural" | "lite"; audioDuration: number; width: number; height: number }
  | { ok: false; message: string }
> {
  aborted = false;
  const fps = params.fps ?? 12;
  const size = params.quality === "quality" ? 512 : 256;
  const signal = params.signal;

  try {
    if (!(await isWebGpuAvailable())) {
      return { ok: false, message: "WebGPU is required for local talking portrait" };
    }
    if (!params.script.trim()) {
      return { ok: false, message: "Script is required" };
    }
    if (signal?.aborted || aborted) return { ok: false, message: "Aborted" };

    // The portrait models' first load is a download: asked before the voice
    // is made, so a no ends the job before any work.
    let target: DownloadTarget | null;
    try {
      target = await checkPortraitDownload(params, onProgress);
    } catch (err) {
      if (aborted || signal?.aborted) return { ok: false, message: "Aborted" };
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }

    // TTS (Kokoro / clone→chatterbox) must finish before we own talking-portrait.
    // Nested acquireBrowserAi("chatterbox") would unload this owner mid-job and
    // race ORT/WebGPU teardown (destroy on undefined sessions).
    onProgress?.({ phase: "tts", message: "Loading Kokoro TTS…", pct: 5 });
    await ensureTTSLoaded();
    if (aborted || signal?.aborted) return { ok: false, message: "Aborted" };

    onProgress?.({ phase: "tts", message: "Generating voice…", pct: 15 });
    const speech = await generateTTS(params.script.trim(), {
      voiceId: params.voiceId,
      speed: params.speed,
      exaggeration: params.exaggeration,
      signal,
      download: params.download,
    });
    if (aborted || signal?.aborted) return { ok: false, message: "Aborted" };

    // The GPU is claimed for the neural step only (tryNeuralWorker), on the tab
    // that holds the portrait models; the lite frames and the mux need no model.
    onProgress?.({ phase: "motion", message: "Trying neural JoyVASA + LivePortrait…", pct: 25 });
    let frames: ImageBitmap[] = [];
    let mode: "neural" | "lite" = "neural";
    let outW = size;
    let outH = size;

    try {
      const neural = await tryNeuralWorker(params, speech, target, onProgress);
      if (neural && neural.frames.length > 0) {
        frames = neural.frames;
        outW = neural.width;
        outH = neural.height;
      }
    } catch (err) {
      if (
        err instanceof NeuralAbortedError ||
        (err instanceof DOMException && err.name === "AbortError") ||
        (err instanceof Error && /abort/i.test(err.message))
      ) {
        return { ok: false, message: "Aborted" };
      }
      // The models may not download where the job ran: said as that, not
      // drawn as the lite preview the person did not ask for.
      const { isDownloadConsentError } = await import("@/lib/browser-ai/download-consent");
      if (isDownloadConsentError(err)) return { ok: false, message: err.message };
      console.warn("[talking-portrait] Neural path failed:", err);
    }

    if (!frames || frames.length === 0) {
      mode = "lite";
      onProgress?.({
        phase: "lite",
        message: "Lite talking preview (neural models not ready)…",
        pct: 50,
      });
      const env = await decodeAudioRmsEnvelope(speech.blob, fps);
      frames = await renderLiteTalkingFrames(params.image, env, size);
      outW = size;
      outH = size;
    }

    if (aborted || signal?.aborted) {
      for (const f of frames) f.close();
      return { ok: false, message: "Aborted" };
    }

    onProgress?.({ phase: "mux", message: "Muxing video + Kokoro audio…", pct: 85 });
    const frameDur = 1 / fps;
    const targetFrames = Math.max(frames.length, Math.ceil(speech.duration * fps));
    while (frames.length < targetFrames) {
      if (aborted || signal?.aborted) {
        for (const f of frames) f.close();
        return { ok: false, message: "Aborted" };
      }
      const last = frames[frames.length - 1];
      const c = new OffscreenCanvas(last.width || size, last.height || size);
      const ctx = c.getContext("2d")!;
      ctx.drawImage(last, 0, 0);
      frames.push(c.transferToImageBitmap());
    }

    if (aborted || signal?.aborted) {
      for (const f of frames) f.close();
      return { ok: false, message: "Aborted" };
    }

    const w = frames[0]?.width || outW;
    const h = frames[0]?.height || outH;
    const blob = await muxFramesToWebM(
      frames.slice(0, targetFrames).map((bitmap) => ({ bitmap, durationSec: frameDur })),
      {
        width: w,
        height: h,
        fps,
        audioBlob: speech.blob,
      },
    );
    for (const f of frames) f.close();

    if (aborted || signal?.aborted) return { ok: false, message: "Aborted" };

    onProgress?.({ phase: "complete", message: "Done", pct: 100 });
    return { ok: true, blob, mode, audioDuration: speech.duration, width: w, height: h };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      return { ok: false, message: "Aborted" };
    }
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    currentId = null;
  }
}

export async function generateTalkingPortrait(
  params: TalkingPortraitParams,
  onProgress?: (p: TalkingPortraitProgress) => void,
): Promise<
  | { ok: true; blob: Blob; mode: "neural" | "lite"; audioDuration: number; width: number; height: number }
  | { ok: false; message: string }
> {
  // On a phone the portrait models load only when its browser can hold them.
  const phoneRefused = phoneRefusedMessage("talking-portrait");
  if (phoneRefused) return { ok: false, message: phoneRefused };
  const run = generateChain.then(
    () => runGenerateTalkingPortrait(params, onProgress),
    () => runGenerateTalkingPortrait(params, onProgress),
  );
  generateChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function unloadTalkingPortrait(): Promise<void> {
  await terminateTalkingPortraitWorker();
}

/** The holder's half: another tab's still and speech, moved with this tab's models. */
registerSharedTask("talking-portrait", "frames", (payload, ctx) => {
  const p = payload as {
    image: Blob;
    audio: Blob;
    duration: number;
    quality: "preview" | "quality";
    fps: number;
    modelBaseUrl?: string;
  };
  return serveOtherTab("talking-portrait", () =>
    neuralFramesHere(
      { image: p.image, script: "", quality: p.quality, fps: p.fps, modelBaseUrl: p.modelBaseUrl, signal: ctx.signal },
      { blob: p.audio, duration: p.duration },
      (prog) => ctx.progress(prog),
    ),
  );
});

/** One neural job at a time on the worker: this tab's own and other tabs' alike. */
let neuralChain: Promise<unknown> = Promise.resolve();

/** The neural step in this tab, under its GPU claim. Throws "not-holder" when another tab has the models. */
function neuralFramesHere(
  params: TalkingPortraitParams,
  speech: { blob: Blob; duration: number },
  onProgress?: (p: TalkingPortraitProgress) => void,
): Promise<NeuralFrames> {
  const run = async (): Promise<NeuralFrames> => {
    await guardPortraitDownload(params);
    await acquireBrowserAi("talking-portrait");
    try {
      if (params.signal?.aborted) throw new NeuralAbortedError();
      const out = await neuralPngs(params, speech, onProgress);
      if (!out) return null;
      return { pngs: out.pngs.map((buf) => new Blob([buf], { type: "image/png" })), width: out.width, height: out.height };
    } finally {
      currentId = null;
      await releaseBrowserAi("talking-portrait");
    }
  };
  const next = neuralChain.then(run, run);
  neuralChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}
