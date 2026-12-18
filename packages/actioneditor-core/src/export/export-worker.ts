import type { VideoExportSettings } from "./types";

interface WorkerMessage {
  type:
    | "init"
    | "addFrame"
    | "addAudio"
    | "finalize"
    | "cancel";
  settings?: VideoExportSettings;
  /** A GPU-backed frame; the encoder reads it back itself. */
  frame?: ImageBitmap;
  /** A frame the page already read back, rebuilt here as a CPU-backed VideoFrame. */
  pixels?: {
    data: ArrayBuffer;
    format: VideoPixelFormat;
    codedWidth: number;
    codedHeight: number;
    layout: Array<{ offset: number; stride: number }>;
  };
  frameIndex?: number;
  timestamp?: number;
  totalFrames?: number;
  audioBuffer?: {
    channels: Float32Array[];
    sampleRate: number;
    length: number;
  };
  projectName?: string;
  useStreamTarget?: boolean;
}

interface WorkerResponse {
  type: "progress" | "complete" | "error" | "ready" | "frameProcessed" | "chunk";
  progress?: number;
  phase?: string;
  currentFrame?: number;
  totalFrames?: number;
  blob?: Blob;
  error?: string;
  chunk?: {
    data: Uint8Array;
    position: number;
  };
}

let mediabunny: typeof import("mediabunny") | null = null;
let output: InstanceType<typeof import("mediabunny").Output> | null = null;
let videoSource: InstanceType<typeof import("mediabunny").VideoSampleSource> | null = null;
let audioSource: InstanceType<typeof import("mediabunny").AudioSampleSource> | null = null;
let target: InstanceType<typeof import("mediabunny").BufferTarget> | InstanceType<typeof import("mediabunny").StreamTarget> | null = null;
let cancelled = false;
let useStreamTarget = false;

interface QueuedFrame {
  frame: ImageBitmap | VideoFrame;
  frameIndex: number;
  timestamp: number;
  totalFrames: number;
  frameRate: number;
}

const frameQueue: QueuedFrame[] = [];
let isProcessing = false;
/** Set once a frame has failed to encode; stops the queue from churning. */
let failed = false;

// ─── Stall diagnostics ───────────────────────────────────────────────────────
//
// What a stalled hand-off can be reported against. The headless worker boxes
// stop an export at a frame that depends on the template and the size, on any
// codec, with the encoder reporting nothing; these counters say which part
// went quiet: the video encoder's own queue, the audio encoder, the muxer's
// writes, or the GPU the frame has to be read back from.
let muxChunkBytes = 0;
let muxChunkCount = 0;
let lastMuxChunkAt = 0;
let audioChunksAdded = 0;
let audioChunksTotal = 0;
let audioFinished = false;
let audioPromise: Promise<void> | null = null;
let videoDequeues = 0;
let lastVideoDequeueAt = 0;
/** Frames this worker has encoded and closed; the page counts what it made. */
let framesClosed = 0;
let dequeueHooked = false;
/** How long the readback probe on the stuck frame may take before it is itself called stalled. */
const READBACK_PROBE_MS = 5_000;

/** The WebCodecs encoder behind a MediaBunny source, once it has been created. */
function rawEncoder(source: unknown): VideoEncoder | AudioEncoder | null {
  return (
    (source as { _encoder?: { encoder?: VideoEncoder | AudioEncoder | null } } | null)
      ?._encoder?.encoder ?? null
  );
}

function encoderState(source: unknown): string {
  const encoder = rawEncoder(source);
  if (!encoder) return "not created";
  return `${encoder.state} queue=${encoder.encodeQueueSize}`;
}

/** Counts the video encoder's dequeue events, the signal a parked add() waits on. */
function hookVideoDequeue() {
  if (dequeueHooked) return;
  const encoder = rawEncoder(videoSource);
  if (!encoder) return;
  encoder.addEventListener("dequeue", () => {
    videoDequeues++;
    lastVideoDequeueAt = Date.now();
  });
  dequeueHooked = true;
}

function secondsAgo(at: number): string {
  return at ? `${((Date.now() - at) / 1000).toFixed(1)}s ago` : "never";
}

/**
 * Whether the stuck frame can still be read back. A GPU-backed ImageBitmap
 * has to be read back through the GPU process by a software encoder; if that
 * path is what hangs, this hangs too. A CPU-backed VideoFrame (the page read
 * it back already) copies from memory and should always pass.
 */
async function probeReadback(frame: ImageBitmap | VideoFrame): Promise<string> {
  const started = Date.now();
  let videoFrame: VideoFrame | null = null;
  try {
    videoFrame = new VideoFrame(frame, { timestamp: 0 });
    const buffer = new ArrayBuffer(videoFrame.allocationSize());
    const copy = videoFrame
      .copyTo(buffer)
      .then(() => `ok ${Date.now() - started}ms ${videoFrame?.format ?? ""}`);
    const limit = new Promise<string>((resolve) =>
      setTimeout(() => resolve(`stalled >${READBACK_PROBE_MS}ms`), READBACK_PROBE_MS),
    );
    return await Promise.race([copy, limit]);
  } catch (error) {
    return `threw ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    try {
      videoFrame?.close();
    } catch {}
  }
}

/**
 * Whether a bitmap made right now, in this worker, can be read back. Tells a
 * GPU that has stopped serving readbacks altogether from one whose earlier
 * frames alone have gone bad.
 */
async function probeFreshReadback(): Promise<string> {
  try {
    const canvas = new OffscreenCanvas(64, 64);
    const ctx = canvas.getContext("2d");
    if (!ctx) return "no 2d context";
    ctx.fillStyle = "#f0f";
    ctx.fillRect(0, 0, 64, 64);
    const lost = (ctx as { isContextLost?: () => boolean }).isContextLost?.() ?? "n/a";
    const bitmap = canvas.transferToImageBitmap();
    try {
      return `${await probeReadback(bitmap)} (2d context lost: ${lost})`;
    } finally {
      bitmap.close();
    }
  } catch (error) {
    return `threw ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function stallDiagnostics(frame: ImageBitmap | VideoFrame, queued: number): Promise<string> {
  const parts = [
    `frames=${frame instanceof VideoFrame ? "cpu" : "gpu"}`,
    `video=${encoderState(videoSource)}`,
    `dequeues=${videoDequeues} last ${secondsAgo(lastVideoDequeueAt)}`,
    `audio=${encoderState(audioSource)} chunks ${audioChunksAdded}/${audioChunksTotal}${
      audioFinished ? " done" : ""
    }`,
    `mux=${muxChunkCount} chunks ${muxChunkBytes}B last ${secondsAgo(lastMuxChunkAt)}`,
    `queued=${queued} closed=${framesClosed}`,
    `readback=${await probeReadback(frame)}`,
    `fresh=${await probeFreshReadback()}`,
  ];
  return `[diag ${parts.join("; ")}]`;
}

/**
 * Ceiling on a single `videoSource.add()`.
 *
 * MediaBunny parks on the encoder's `dequeue` event once its queue is full, and
 * it only re-throws a WebCodecs encoder error from the *next* `add()`. So when
 * the encoder dies mid-export, the in-flight `add()` never settles: the dead
 * encoder never dequeues, this frame is never acked, and the main thread waits
 * on it forever. A software 1080p frame encodes in tens of milliseconds, so this
 * ceiling sits orders of magnitude above any healthy frame while still turning
 * that hang into a reportable failure.
 */
const ENCODE_FRAME_TIMEOUT_MS = 45_000;

/**
 * Seconds of audio per `AudioSample` handed to the encoder, matching what
 * MediaBunny's own `fromAudioBuffer` chunks to. One sample per 5s keeps each
 * hand-off small enough for the encoder to pace instead of handing it a single
 * sample holding the whole timeline.
 */
const AUDIO_CHUNK_SECONDS = 5;

/**
 * Read the WebCodecs error MediaBunny recorded but hasn't thrown yet, so a
 * wedged encode reports its real cause rather than just "stopped responding".
 * Best-effort — this reaches past the public API, so treat absence as unknown.
 */
function latentEncoderError(source: unknown): string | null {
  try {
    const wrapper = (
      source as {
        _encoder?: { checkForEncoderError?: () => void };
      } | null
    )?._encoder;
    wrapper?.checkForEncoderError?.();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Thrown when the ceiling expired with the hand-off still pending, as opposed
 * to the encoder actively rejecting it. The distinction matters for cleanup:
 * a pending `add()` may still read the sample we handed it.
 */
class EncoderStallError extends Error {}

/**
 * Bound one encoder hand-off. Both the video and audio sources park on their
 * encoder's `dequeue` event, so either can hang indefinitely on a dead encoder.
 */
async function addBounded(
  work: Promise<void>,
  source: unknown,
  what: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const cause = latentEncoderError(source);
      reject(
        new EncoderStallError(
          cause
            ? `${what} failed: ${cause}`
            : `${what} stopped responding (no completion after ` +
              `${ENCODE_FRAME_TIMEOUT_MS / 1000}s)`,
        ),
      );
    }, ENCODE_FRAME_TIMEOUT_MS);
  });
  try {
    await Promise.race([work, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

/** Release every frame still waiting to be encoded. */
function drainFrameQueue() {
  for (const queued of frameQueue) {
    try {
      queued.frame.close();
    } catch {}
  }
  frameQueue.length = 0;
}

async function initialize(
  settings: VideoExportSettings,
  projectName: string,
  streamMode?: boolean,
) {
  try {
    mediabunny = await import("mediabunny");

    const {
      Output,
      BufferTarget,
      StreamTarget,
      Mp4OutputFormat,
      WebMOutputFormat,
      MovOutputFormat,
      VideoSampleSource,
      AudioSampleSource,
      getFirstEncodableVideoCodec,
      getFirstEncodableAudioCodec,
      QUALITY_MEDIUM,
    } = mediabunny;

    useStreamTarget = streamMode || false;

    let outputFormat;
    switch (settings.format) {
      case "webm":
        outputFormat = new WebMOutputFormat();
        break;
      case "mov":
        outputFormat = new MovOutputFormat();
        break;
      case "mp4":
      default:
        outputFormat = new Mp4OutputFormat({ fastStart: streamMode ? false : "in-memory" });
        break;
    }

    if (useStreamTarget) {
      const chunkStream = new WritableStream({
        write(chunk: { data: Uint8Array; position: number }) {
          muxChunkBytes += chunk.data.byteLength;
          muxChunkCount++;
          lastMuxChunkAt = Date.now();
          const dataCopy = new Uint8Array(chunk.data);
          (self as unknown as Worker).postMessage({
            type: "chunk",
            chunk: { data: dataCopy, position: chunk.position },
          } as WorkerResponse, [dataCopy.buffer]);
        },
      });
      target = new StreamTarget(chunkStream, {
        chunked: true,
        chunkSize: 4 * 1024 * 1024,
      });
    } else {
      target = new BufferTarget();
    }

    output = new Output({ format: outputFormat, target });

    const videoCodec = await getFirstEncodableVideoCodec(
      outputFormat.getSupportedVideoCodecs(),
      { width: settings.width, height: settings.height },
    );

    if (!videoCodec) {
      throw new Error("No supported video codec found");
    }

    const supportedAudioCodecs = outputFormat.getSupportedAudioCodecs();
    let audioCodec = await getFirstEncodableAudioCodec(supportedAudioCodecs);

    for (const fallbackCodec of ["aac", "mp3", "opus"]) {
      if (!audioCodec) {
        const found = supportedAudioCodecs.find((c: string) =>
          String(c).toLowerCase().includes(fallbackCodec) ||
          (fallbackCodec === "aac" && String(c).toLowerCase().includes("mp4a"))
        );
        if (found) {
          audioCodec = found;
          break;
        }
      }
    }

    videoSource = new VideoSampleSource({
      codec: videoCodec,
      bitrate: settings.bitrate ? settings.bitrate * 1000 : QUALITY_MEDIUM,
      keyFrameInterval: settings.keyframeInterval / settings.frameRate,
        hardwareAcceleration: "prefer-software",
    });

    audioSource = new AudioSampleSource({
      codec: (audioCodec || "aac") as "aac" | "opus" | "mp3",
      bitrate: settings.audioSettings.bitrate * 1000,
    });

    output.addVideoTrack(videoSource);
    output.addAudioTrack(audioSource);
    output.setMetadataTags({
      title: projectName,
      date: new Date(),
    });

    await output.start();

    postMessage({ type: "ready" } as WorkerResponse);
  } catch (error) {
    postMessage({
      type: "error",
      error: error instanceof Error ? error.message : "Failed to initialize encoder",
    } as WorkerResponse);
  }
}

async function processFrameQueue() {
  if (isProcessing || frameQueue.length === 0) return;

  isProcessing = true;

  while (frameQueue.length > 0 && !cancelled && !failed) {
    const item = frameQueue.shift()!;
    await processFrame(item);
  }

  isProcessing = false;
}

async function processFrame(item: QueuedFrame) {
  if (cancelled || failed || !mediabunny || !videoSource) {
    item.frame.close();
    return;
  }

  try {
    const { VideoSample } = mediabunny;

    const videoSample = new VideoSample(item.frame, {
      timestamp: item.timestamp,
      duration: 1 / item.frameRate,
    });

    await addBounded(
      videoSource.add(videoSample),
      videoSource,
      `Video encoder on frame ${item.frameIndex}`,
    );
    hookVideoDequeue();

    videoSample.close();
    item.frame.close();
    framesClosed++;

    postMessage({
      type: "progress",
      progress: (item.frameIndex + 1) / item.totalFrames,
      phase: "encoding",
      currentFrame: item.frameIndex + 1,
      totalFrames: item.totalFrames,
    } as WorkerResponse);

    postMessage({ type: "frameProcessed" } as WorkerResponse);
  } catch (error) {
    // The encoder is not coming back, so stop taking work and release what is
    // queued. A stalled hand-off is still pending and may touch this frame, so
    // leave that one to worker teardown instead of closing it out from under
    // the zombie task; a rejected one is done with it.
    failed = true;
    const queued = frameQueue.length;
    let message = error instanceof Error ? error.message : "Failed to encode frame";
    if (error instanceof EncoderStallError) {
      message += ` ${await stallDiagnostics(item.frame, queued)}`;
    } else {
      try {
        item.frame.close();
      } catch {}
    }
    drainFrameQueue();
    postMessage({ type: "error", error: message } as WorkerResponse);
  }
}

function queueFrame(
  frame: ImageBitmap | VideoFrame,
  frameIndex: number,
  timestamp: number,
  totalFrames: number,
  frameRate: number,
) {
  // Nothing drains the queue once the export is over, and finalize waits for
  // it to empty, so a late frame is released here instead.
  if (cancelled || failed) {
    try {
      frame.close();
    } catch {}
    return;
  }
  frameQueue.push({ frame, frameIndex, timestamp, totalFrames, frameRate });
  processFrameQueue();
}

async function addAudio(audioData: {
  channels: Float32Array[];
  sampleRate: number;
  length: number;
}) {
  if (cancelled || failed || !mediabunny || !audioSource) return;

  const { channels, sampleRate, length } = audioData;
  const numberOfChannels = channels.length;
  if (numberOfChannels === 0 || length === 0) return;

  try {
    const { AudioSample } = mediabunny;

    // MediaBunny's fromAudioBuffer would need an AudioBuffer, and the only way
    // to make one is an OfflineAudioContext — which is Window-only, so in here
    // it threw "OfflineAudioContext is not defined" and took down every export
    // that had audio. The main thread already rendered the timeline, so build
    // the samples straight from the Float32 planes it sent.
    const framesPerChunk = Math.max(
      1,
      Math.floor(AUDIO_CHUNK_SECONDS * sampleRate),
    );
    audioChunksTotal = Math.ceil(length / framesPerChunk);

    for (let start = 0; start < length; start += framesPerChunk) {
      if (cancelled || failed) break;
      const frames = Math.min(framesPerChunk, length - start);

      // "f32-planar" expects each channel's plane laid end to end in one buffer.
      const planar = new Float32Array(frames * numberOfChannels);
      for (let ch = 0; ch < numberOfChannels; ch++) {
        planar.set(channels[ch].subarray(start, start + frames), ch * frames);
      }

      const sample = new AudioSample({
        data: planar,
        format: "f32-planar",
        numberOfChannels,
        sampleRate,
        timestamp: start / sampleRate,
      });
      await addBounded(audioSource.add(sample), audioSource, "Audio encoder");
      sample.close();
      audioChunksAdded++;
    }
    audioFinished = true;
  } catch (error) {
    // A wedged audio encoder would otherwise only surface when output.finalize()
    // tried to flush it, long after the frame loop had moved on.
    failed = true;
    postMessage({
      type: "error",
      error: error instanceof Error ? error.message : "Failed to encode audio",
    } as WorkerResponse);
  }
}

async function finalize() {
  while (frameQueue.length > 0 || isProcessing) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  // Audio chunks may still be going in; closing the source under them would
  // cut the track short.
  if (audioPromise) await audioPromise;

  // A frame already failed and was reported; muxing a short file on top of that
  // would race the error the main thread is acting on.
  if (failed) return;

  if (cancelled || !output || !videoSource || !audioSource || !target) {
    postMessage({
      type: "error",
      error: "Encoder not initialized",
    } as WorkerResponse);
    return;
  }

  try {
    videoSource.close();
    audioSource.close();

    postMessage({
      type: "progress",
      progress: 0.98,
      phase: "muxing",
    } as WorkerResponse);

    await output.finalize();

    if (useStreamTarget) {
      postMessage({
        type: "complete",
        blob: undefined,
        progress: 1,
        phase: "complete",
      } as WorkerResponse);
    } else {
      const bufferTarget = target as InstanceType<typeof import("mediabunny").BufferTarget>;
      const buffer = bufferTarget.buffer;
      if (!buffer) {
        throw new Error("Output buffer is empty");
      }

      const blob = new Blob([buffer], { type: "video/mp4" });

      postMessage({
        type: "complete",
        blob,
        progress: 1,
        phase: "complete",
      } as WorkerResponse);
    }
  } catch (error) {
    postMessage({
      type: "error",
      error: error instanceof Error ? error.message : "Failed to finalize video",
    } as WorkerResponse);
  }
}

function cancel() {
  cancelled = true;
  drainFrameQueue();
  if (videoSource) {
    try { videoSource.close(); } catch {}
  }
  if (audioSource) {
    try { audioSource.close(); } catch {}
  }
}

self.onmessage = (event: MessageEvent<WorkerMessage>) => {
  const {
    type,
    settings,
    frame,
    pixels,
    frameIndex,
    timestamp,
    totalFrames,
    audioBuffer,
    projectName,
    useStreamTarget: streamMode,
  } = event.data;

  switch (type) {
    case "init":
      if (settings && projectName) {
        cancelled = false;
        failed = false;
        audioPromise = null;
        initialize(settings, projectName, streamMode);
      }
      break;
    case "addFrame":
      if (frameIndex !== undefined && timestamp !== undefined && totalFrames !== undefined && settings) {
        if (pixels) {
          // The page read the frame back already; the encoder gets a frame it
          // can read from memory and never has to go through the GPU process.
          let cpuFrame: VideoFrame;
          try {
            cpuFrame = new VideoFrame(pixels.data, {
              format: pixels.format,
              codedWidth: pixels.codedWidth,
              codedHeight: pixels.codedHeight,
              layout: pixels.layout,
              timestamp: Math.round(timestamp * 1e6),
              duration: Math.round(1e6 / settings.frameRate),
            });
          } catch (error) {
            failed = true;
            drainFrameQueue();
            postMessage({
              type: "error",
              error: `Frame ${frameIndex} could not be rebuilt from its pixels (${pixels.format} ${pixels.codedWidth}x${pixels.codedHeight}): ${
                error instanceof Error ? error.message : String(error)
              }`,
            } as WorkerResponse);
            break;
          }
          queueFrame(cpuFrame, frameIndex, timestamp, totalFrames, settings.frameRate);
        } else if (frame !== undefined) {
          queueFrame(frame, frameIndex, timestamp, totalFrames, settings.frameRate);
        }
      }
      break;
    case "addAudio":
      if (audioBuffer) {
        audioPromise = addAudio(audioBuffer);
      }
      break;
    case "finalize":
      finalize();
      break;
    case "cancel":
      cancel();
      break;
  }
};

export {};
