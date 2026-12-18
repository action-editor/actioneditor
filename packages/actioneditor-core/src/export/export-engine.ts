import type { Project } from "../types/project";
import type {
  VideoExportSettings,
  AudioExportSettings,
  ImageExportSettings,
  SequenceExportSettings,
  GifExportSettings,
  ExportProgress,
  ExportPreset,
  ExportResult,
  ExportStats,
  ExportError,
  ExportOutputInfo,
} from "./types";
import {
  DEFAULT_VIDEO_SETTINGS,
  DEFAULT_AUDIO_SETTINGS,
  DEFAULT_IMAGE_SETTINGS,
  DEFAULT_GIF_SETTINGS,
  VIDEO_QUALITY_PRESETS,
  clampGifExportRange,
} from "./types";
import {
  bitrateForCappedExport,
  exportFrameCount,
  planVideoExportCap,
  PRORES_CAP_REASON,
} from "./export-size";
import { VideoEngine, getVideoEngine } from "../video/video-engine";
import { AudioEngine, getAudioEngine } from "../audio/audio-engine";
import {
  applyGainAndLimit,
  LoudnessMeter,
  planLoudness,
  type LimiterState,
  type LoudnessPlan,
} from "../audio/loudness";
import { titleEngine } from "../text/title-engine";
import { graphicsEngine } from "../graphics/graphics-engine";
import { missingClipKinds } from "../plugins/registry";
import { sceneEngine } from "../scene3d/scene-engine";
import { UpscalingEngine, getUpscalingEngine } from "../video/upscaling";
import { getMediaEngine } from "../media/mediabunny-engine";
import { armDesktopH264, disarmDesktopH264 } from "./desktop-h264";
import { getWavEncoder } from "../wasm/wav";
import { EXPORT_STALL_TIMEOUT_MS } from "./stall-watchdog";
import { avcCodecStringFor } from "./copy-join-bitstream";
import {
  chunkRenderSpan,
  planCopyJoin,
  type CopyCodec,
  type CopyJoinPlan,
  type CopyJoinRefusal,
  type RenderChunk,
  type RenderSpan,
} from "./copy-join-plan";
import {
  isCopyJoinCancelled,
  keyFrameLookup,
  openCopySource,
  writeCopyJoin,
  writeCopyJoinAudio,
  type CopyJoinAudioStats,
  type CopySource,
  type MixedAudioPacket,
  type RenderedPacket,
} from "./copy-join-writer";
import {
  chunkMixRun,
  JOIN_SEARCH_SLOTS,
  layOutAudioRuns,
  rowFromCopies,
  settleCopyRun,
  slideAt,
  planAudioCopy,
  slotCount,
  slotTime,
  type AudioCopyRun,
  type AudioGrid,
  type AudioMixRun,
  type AudioRun,
  type CopyAudioFormat,
} from "./copy-join-audio";
import { chunkKey, chunkSignature } from "./export-chunk-key";
import {
  openExportChunkStore,
  type ChunkPacket,
  type ExportChunkStore,
} from "./export-chunk-store";
import { measureAacPrimingSamples } from "./audio-encoder-delay";
import { readClipSpeed } from "../audio/clip-audio-params";
import { hasVariableSpeed } from "../audio/playback-rate-schedule";
import { getSpeedEngine } from "../video/speed-engine";

/** The sound of a fast export as one even row of packets (copy-join-audio.ts). */
interface CopyJoinAudioRow {
  readonly grid: AudioGrid;
  readonly channels: number;
  readonly runs: AudioRun[];
  readonly config: AudioEncoderConfig;
  /** Packets encoded ahead of a mixed stretch and thrown away, so the encoder is settled. */
  readonly pre: number;
  readonly copySeconds: number;
}

const COPY_CODEC_OF: Partial<Record<VideoExportSettings["codec"], CopyCodec>> = {
  h264: "avc",
  h265: "hevc",
  vp8: "vp8",
  vp9: "vp9",
  av1: "av1",
};
const EXPORT_CODEC_OF: Record<CopyCodec, VideoExportSettings["codec"]> = {
  avc: "h264",
  hevc: "h265",
  vp8: "vp8",
  vp9: "vp9",
  av1: "av1",
};

/**
 * Full-canvas background layers are inserted spanning a 1h sentinel so they
 * always cover whatever content length is added later. Any decorative graphics
 * clip at or beyond this threshold is treated as a background and excluded from
 * the computed render length (real media/text/subtitles set the length).
 */
const BACKGROUND_SENTINEL_SEC = 3600;

/**
 * Backstops for the pipelined path's waits on the encode worker. They only fire
 * when the worker goes silent without reporting anything (a crash or an OOM
 * kill), since the worker bounds its own per-frame encode and reports failures.
 *
 * All three stay below {@link EXPORT_STALL_TIMEOUT_MS} so that a wedged encode
 * surfaces as the specific step that stopped responding rather than that net's
 * generic "no progress" report. They are also far above any healthy duration,
 * so a slow machine won't trip them.
 */
const WORKER_INIT_TIMEOUT_MS = 60_000;
const FRAME_ACK_TIMEOUT_MS = 90_000;
/** How far inside the outer stall budget the last wait has to finish. */
const STALL_BUDGET_MARGIN_MS = 10_000;
const FINALIZE_TIMEOUT_MS = EXPORT_STALL_TIMEOUT_MS - STALL_BUDGET_MARGIN_MS;
/**
 * How many times a frame whose readback failed is rendered again and read
 * back before the export gives up on it. Zero: on the worker boxes the
 * readback failed because the card was full, and while the next render did
 * read back, it read back black (every frame after the first such retry in
 * job 7bbeed8f on 2026-11-04 was black, with the text and image layers
 * gone). A failed readback ends the attempt instead, so the strategy ladder
 * retries smaller rather than shipping a full-size file with nothing in its
 * second half.
 */
const FRAME_READBACK_RETRIES = 0;

// ─── Frame hand-off ──────────────────────────────────────────────────────────
//
// A rendered frame is a GPU-backed ImageBitmap. Handing that to the encode
// worker makes the software encoder read every frame back through the GPU
// process from inside the encoder, so the page reads the pixels back itself,
// right after rendering, and ships a CPU frame: the encoder never touches
// the GPU, and a readback that does fail names its frame.
//
// The readback goes through a 2D canvas (drawImage + getImageData), not
// VideoFrame.copyTo. On the headless worker boxes, Chrome with ANGLE on
// Vulkan, copyTo of a texture-backed VideoFrame leaks the whole frame in
// VRAM every time (measured 2026-11-04 on clore-b0b8ed5f0d3b: 1500 1080p
// readbacks filled a 12 GB card and the 1476th failed; the software
// encoder's own readback leaks the same way), while getImageData on the
// same frames stays flat, and so do createImageBitmap, drawImage and
// WebGPU's copyExternalImageToTexture. The GL backend has no leak but no
// WebGPU adapter either, so the page stays on Vulkan and avoids copyTo.

/** A frame's pixels as the encode worker rebuilds a CPU-backed VideoFrame from them. */
export interface FramePixels {
  data: ArrayBuffer;
  format: VideoPixelFormat;
  codedWidth: number;
  codedHeight: number;
  layout: Array<{ offset: number; stride: number }>;
}

let readbackCanvas: OffscreenCanvas | null = null;
let readbackCtx: OffscreenCanvasRenderingContext2D | null = null;

/**
 * Read a rendered frame's pixels back from the GPU through a reusable 2D
 * canvas. Closes `image`. Throws when the canvas cannot give pixels back (a
 * lost context reads back as all zero, which getImageData reports as a
 * throw on a lost context or as a blank frame; the blank case is why the
 * caller treats a failure here as the end of the attempt).
 */
function readBackFrame(image: ImageBitmap): FramePixels {
  const { width, height } = image;
  try {
    if (!readbackCanvas || !readbackCtx || readbackCanvas.width !== width || readbackCanvas.height !== height) {
      readbackCanvas = new OffscreenCanvas(width, height);
      readbackCtx = readbackCanvas.getContext("2d");
      if (!readbackCtx) throw new Error("no 2d context for the frame readback canvas");
    }
    const ctx = readbackCtx;
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0);
    const lost = (ctx as { isContextLost?: () => boolean }).isContextLost?.();
    if (lost) throw new Error("the frame readback canvas lost its context");
    const pixels = ctx.getImageData(0, 0, width, height);
    return {
      data: pixels.data.buffer as ArrayBuffer,
      format: "RGBA",
      codedWidth: width,
      codedHeight: height,
      layout: [{ offset: 0, stride: width * 4 }],
    };
  } finally {
    image.close();
  }
}

// ─── Bitmap accounting (stall diagnostics) ───────────────────────────────────
//
// On the headless worker boxes an export's GPU-backed frames stop being
// readable after a number of frames that depends on the template and the
// size, and the next attempt renders fine again, so something made per frame
// is outliving the frame. Counting what this page makes with
// createImageBitmap against what it closes puts a number on that gap. The
// frames handed to the encode worker are closed over there and are reported
// from there.
let bitmapsCreated = 0;
let bitmapsClosed = 0;
let bitmapCountingInstalled = false;

function installBitmapCounting() {
  if (bitmapCountingInstalled || typeof createImageBitmap === "undefined") return;
  const original = globalThis.createImageBitmap;
  globalThis.createImageBitmap = function counted(
    this: unknown,
    ...args: Parameters<typeof createImageBitmap>
  ) {
    bitmapsCreated++;
    return (original as (...a: unknown[]) => Promise<ImageBitmap>).apply(this, args);
  } as typeof createImageBitmap;
  if (typeof ImageBitmap !== "undefined") {
    const close = ImageBitmap.prototype.close;
    ImageBitmap.prototype.close = function countedClose(this: ImageBitmap) {
      bitmapsClosed++;
      return close.call(this);
    };
  }
  bitmapCountingInstalled = true;
}

/** Audio codecs mediabunny encodes through an extension package when the browser cannot. */
type ExtensionAudioCodec = "mp3" | "aac" | "flac";
const EXTENSION_AUDIO_CODECS: ReadonlySet<string> = new Set(["mp3", "aac", "flac"]);
function isExtensionAudioCodec(format: string): format is ExtensionAudioCodec {
  return EXTENSION_AUDIO_CODECS.has(format);
}

export class ExportEngine {
  private static readonly AUDIO_EXPORT_CHUNK_DURATION_SECONDS = 15;
  private mediabunny: typeof import("mediabunny") | null = null;
  private initialized = false;
  private videoEngine: VideoEngine | null = null;
  private audioEngine: AudioEngine | null = null;
  private upscalingEngine: UpscalingEngine | null = null;
  private abortController: AbortController | null = null;
  private currentExport: {
    startTime: number;
    framesRendered: number;
  } | null = null;
  private exportWorker: Worker | null = null;
  /**
   * Set once the pipelined path's encode worker has started its muxer, i.e. the
   * output file may already hold muxed bytes. The sequential fallback restarts
   * from frame 0, so past this point it would write a second muxing pass over a
   * stream that is already partly written — the failure has to propagate
   * instead. Only a worker that never came up is safe to fall back from.
   */
  private pipelinedCommitted = false;
  /**
   * Render strategy for the next export. "cpu" forces HTMLVideoElement decode and
   * skips all GPU work (decoders, upscaling) so exports survive an unstable GPU
   * device. Reset to "auto" by callers as needed.
   */
  private renderMode: "auto" | "cpu" = "auto";
  /**
   * No browser ships a WebCodecs MP3 encoder, and the worker boxes' Linux Chrome
   * has none for AAC or FLAC either, so those exports, in the dialog and over
   * MCP, failed with "cannot encode" until mediabunny's extension encoders are
   * registered. Registration is page-wide and done once per codec; a failed
   * load is dropped so the next export tries again.
   */
  private extensionEncoders = new Map<ExtensionAudioCodec, Promise<void>>();
  /**
   * Where a fast export keeps its encoded chunks between exports. Undefined
   * means this site's own store (export-chunk-store.ts); null means none.
   */
  private chunkStore: ExportChunkStore | null | undefined = undefined;

  /** Use this chunk store for fast exports, or none (null). For tests. */
  setExportChunkStore(store: ExportChunkStore | null | undefined): void {
    this.chunkStore = store;
  }

  private async openChunkStore(settings: Partial<VideoExportSettings>): Promise<ExportChunkStore | null> {
    if (settings.copyJoinCache === false) return null;
    if (this.chunkStore !== undefined) return this.chunkStore;
    return openExportChunkStore();
  }

  /**
   * Select the render strategy for subsequent exports. Forwarded to the
   * VideoEngine's decode path; in "cpu" mode the export also skips the WebCodecs
   * export-decoder pre-pass and GPU upscaling.
   */
  setRenderMode(mode: "auto" | "cpu"): void {
    this.renderMode = mode;
    this.videoEngine?.setExportDecodeMode(mode);
  }

  /** Begin tracking video decode attempts/failures for the upcoming export. */
  beginExportDecodeTracking(): void {
    this.videoEngine?.beginExportDecodeTracking();
  }

  /** Read the video decode attempt/failure counts for the current export. */
  getExportDecodeStats(): {
    attempts: number;
    failures: number;
    paths: { exportDecoder: number; fallbackDecoder: number; videoElement: number };
  } | null {
    return this.videoEngine?.getExportDecodeStats() ?? null;
  }

  /** Stop tracking export video decodes. */
  stopExportDecodeTracking(): void {
    this.videoEngine?.stopExportDecodeTracking();
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;

    try {
      this.mediabunny = await import("mediabunny");
    } catch (error) {
      console.warn("[ExportEngine] MediaBunny not available:", error);
      this.mediabunny = null;
    }

    try {
      this.videoEngine = getVideoEngine();
      this.audioEngine = getAudioEngine();

      if (!this.videoEngine.isInitialized()) {
        await this.videoEngine.initialize();
      }
      if (!this.audioEngine.isInitialized()) {
        await this.audioEngine.initialize();
      }

      this.initialized = true;
    } catch (error) {
      throw new Error(
        `ExportEngine initialization failed: ${
          error instanceof Error ? error.message : "Unknown error"
        }`,
      );
    }
  }

  async initializeGPUForExport(
    width: number,
    height: number,
  ): Promise<boolean> {
    if (!this.initialized || !this.videoEngine) {
      await this.initialize();
    }

    try {
      await this.videoEngine!.initializeGPUCompositor(width, height);
      const gpuCompositor = this.videoEngine!.getGPUCompositor();
      if (gpuCompositor) {
        const device = gpuCompositor.getDevice();
        if (device) {
          this.upscalingEngine = getUpscalingEngine();
          await this.upscalingEngine.initialize({ device });
        }
        return true;
      }
      return false;
    } catch (error) {
      throw new Error(
        `ExportEngine initialization failed: ${
          error instanceof Error ? error.message : "Unknown error"
        }`,
      );
    }
  }

  isMediaBunnyAvailable(): boolean {
    return this.mediabunny !== null;
  }

  isWebCodecsSupported(): boolean {
    return (
      typeof VideoEncoder !== "undefined" && typeof AudioEncoder !== "undefined"
    );
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  private ensureInitialized(): void {
    if (!this.initialized || !this.mediabunny) {
      throw new Error("ExportEngine not initialized. Call initialize() first.");
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async findSupportedAudioCodec(
    outputFormat: { getSupportedAudioCodecs: () => any[] },
    audioSettings: AudioExportSettings,
    getFirstEncodableAudioCodec: (codecs: any[]) => Promise<string | null>,
  ): Promise<{ codec: string; bitrate: number }> {
    const supportedCodecs = outputFormat.getSupportedAudioCodecs();
    const requestedBitrate = audioSettings.bitrate * 1000;

    const bitrateFallbacks = [requestedBitrate, 192000, 128000, 96000].filter(
      (b, i, arr) => arr.indexOf(b) === i,
    );

    for (const bitrate of bitrateFallbacks) {
      const codec = await getFirstEncodableAudioCodec(supportedCodecs);
      if (codec) {
        const isSupported = await this.isAudioConfigSupported(
          codec,
          bitrate,
          audioSettings.channels,
          audioSettings.sampleRate,
        );
        if (isSupported) {
          return { codec, bitrate };
        }
      }
    }

    for (const fallbackCodec of ["aac", "mp3", "opus"]) {
      if (
        supportedCodecs.some((c: string) =>
          String(c).toLowerCase().includes(fallbackCodec) ||
          (fallbackCodec === "aac" && String(c).toLowerCase().includes("mp4a")),
        )
      ) {
        for (const bitrate of bitrateFallbacks) {
          const isSupported = await this.isAudioConfigSupported(
            fallbackCodec,
            bitrate,
            audioSettings.channels,
            audioSettings.sampleRate,
          );
          if (isSupported) {
            return { codec: fallbackCodec, bitrate };
          }
        }
      }
    }

    const defaultCodec = await getFirstEncodableAudioCodec(supportedCodecs);
    return {
      codec: defaultCodec || "aac",
      bitrate: 128000,
    };
  }

  private async isAudioConfigSupported(
    codec: string,
    bitrate: number,
    channels: number,
    sampleRate: number,
  ): Promise<boolean> {
    if (typeof AudioEncoder === "undefined") {
      return true;
    }

    try {
      let codecString: string;
      if (codec === "aac" || codec.includes("mp4a")) {
        codecString = "mp4a.40.2";
      } else if (codec === "opus") {
        codecString = "opus";
      } else if (codec === "mp3") {
        codecString = "mp3";
      } else {
        codecString = codec;
      }

      const config: AudioEncoderConfig = {
        codec: codecString,
        sampleRate,
        numberOfChannels: channels,
        bitrate,
      };

      const support = await AudioEncoder.isConfigSupported(config);
      return support.supported === true;
    } catch {
      return false;
    }
  }

  async *exportVideo(
    project: Project,
    settings: Partial<VideoExportSettings> = {},
    writableStream?: FileSystemWritableFileStream,
  ): AsyncGenerator<ExportProgress, ExportResult> {
    this.ensureInitialized();

    const missingKinds = this.missingClipKindError(project);
    if (missingKinds) return { success: false, error: missingKinds };

    // Ensure the decode strategy is applied even if setRenderMode() ran before
    // the videoEngine was created.
    this.videoEngine?.setExportDecodeMode(this.renderMode);

    if (!this.mediabunny) {
      const errorMessage = this.isWebCodecsSupported()
        ? "MediaBunny library failed to load. Please refresh the page and try again."
        : "Video export requires WebCodecs API which is not supported in your browser. Please use Chrome, Edge, or another WebCodecs-compatible browser.";
      return {
        success: false,
        error: this.createError("UNSUPPORTED_CODEC", errorMessage, "preparing"),
      };
    }

    const fullSettings: VideoExportSettings = {
      ...DEFAULT_VIDEO_SETTINGS,
      ...settings,
      audioSettings: {
        ...DEFAULT_VIDEO_SETTINGS.audioSettings,
        ...settings.audioSettings,
      },
    };

    // What was asked for, before the ProRes remap and the ceiling change it.
    // `output` on the result reports both, so no caller has to assume the
    // request is what came out.
    const requested: ExportOutputInfo["requested"] = {
      width: fullSettings.width,
      height: fullSettings.height,
      frameRate: fullSettings.frameRate,
      codec: fullSettings.codec,
      format: fullSettings.format,
      bitrateKbps: fullSettings.bitrate,
    };
    const capReasons: string[] = [];

    if (fullSettings.codec === "prores") {
      fullSettings.codec = "h264";
      fullSettings.format = "mp4";
      fullSettings.bitrate = 25000;
      fullSettings.quality = 95;
      capReasons.push(PRORES_CAP_REASON);
    }

    const timelineDuration = await this.resolveExportDuration(project);

    // Same helper the export dialog and the MCP render tools plan with, so
    // what they offer and report and what this writes cannot drift apart.
    const plan = planVideoExportCap({
      width: fullSettings.width,
      height: fullSettings.height,
      frameRate: fullSettings.frameRate,
      codec: fullSettings.codec,
      durationSec: timelineDuration,
    });
    if (plan.capped) {
      // ProRes's 25 Mbps stand-in is the same at every size, so a capped
      // ProRes export keeps it, as a 1080p ProRes export does.
      if (requested.codec !== "prores") {
        fullSettings.bitrate = bitrateForCappedExport(
          fullSettings.bitrate,
          fullSettings,
          plan,
        );
      }
      capReasons.push(...plan.reasons);
    }
    fullSettings.width = plan.width;
    fullSettings.height = plan.height;
    fullSettings.frameRate = plan.frameRate;

    this.abortController = new AbortController();
    this.currentExport = { startTime: Date.now(), framesRendered: 0 };

    await this.initializeGPUForExport(
      fullSettings.width,
      fullSettings.height,
    );

    this.videoEngine?.resetExportState();

    if (timelineDuration <= 0) {
      return {
        success: false,
        error: this.createError(
          "MUXER_ERROR",
          "Timeline is empty. Add clips before exporting.",
          "preparing",
        ),
      };
    }

    if (!writableStream) {
      return {
        success: false,
        error: this.createError(
          "MUXER_ERROR",
          "No writable stream provided. Export requires a file destination.",
          "preparing",
        ),
      };
    }

    if ((fullSettings.copyJoin ?? "off") !== "off" && requested.codec !== "prores") {
      const copied = yield* this.exportVideoByCopy(
        project,
        fullSettings,
        requested,
        writableStream,
        timelineDuration,
      );
      if (copied) return copied;
      // Not possible (or it failed before anything worth keeping): the normal
      // export below starts from an empty file.
      this.abortController = new AbortController();
      this.currentExport = { startTime: Date.now(), framesRendered: 0 };
    }

    const totalFrames = exportFrameCount(timelineDuration, fullSettings.frameRate);
    let bytesWritten = 0;

    const outputInfo: ExportOutputInfo = {
      width: fullSettings.width,
      height: fullSettings.height,
      frameRate: fullSettings.frameRate,
      totalFrames,
      durationSec: totalFrames / fullSettings.frameRate,
      codec: fullSettings.codec,
      format: fullSettings.format,
      bitrateKbps: fullSettings.bitrate,
      capped: capReasons.length > 0,
      capReasons,
      requested,
    };

    // Inside the desktop app, an H.264 size the browser cannot encode goes to
    // the app's own FFmpeg (desktop-h264.ts). Its encoder lives on this page,
    // so the worker-thread path below is skipped for it.
    const viaDesktop =
      fullSettings.codec === "h264" &&
      fullSettings.format !== "webm" &&
      (await armDesktopH264(this.mediabunny!, fullSettings.width, fullSettings.height, fullSettings.frameRate));

    if (typeof Worker !== "undefined" && !viaDesktop) {
      try {
        const pipelined = yield* this.exportVideoPipelined(
          project,
          fullSettings,
          writableStream,
          totalFrames,
          timelineDuration,
        );
        if (pipelined) {
          return pipelined.success
            ? { ...pipelined, output: outputInfo }
            : pipelined;
        }
      } catch (error) {
        this.terminateWorker();
        if (this.pipelinedCommitted) {
          // Frames were already muxed into the output stream. Re-running the
          // sequential path would write a second pass over those bytes, so
          // report the failure and let the caller retry from a clean file.
          try {
            await writableStream.abort();
          } catch {}
          if (error && typeof error === "object" && "code" in error) {
            return { success: false, error: error as ExportError };
          }
          return {
            success: false,
            error: this.createError(
              "FRAME_ENCODE_FAILED",
              error instanceof Error ? error.message : "Unknown error",
              "rendering",
            ),
          };
        }
        console.warn(
          "[ExportEngine] pipelined encode worker failed before muxing any frame; using sequential path",
          error,
        );
      }
    }

    try {
      yield this.createProgress("preparing", 0, totalFrames, 0, 0);

      const {
        Output,
        StreamTarget,
        Mp4OutputFormat,
        WebMOutputFormat,
        MovOutputFormat,
        VideoSampleSource,
        AudioBufferSource,
        VideoSample,
        getFirstEncodableVideoCodec,
        getFirstEncodableAudioCodec,
        QUALITY_MEDIUM,
      } = this.mediabunny!;

      const diskWriter = writableStream;
      const chunkWriter = new WritableStream<{ data: Uint8Array; position: number }>({
        async write(chunk) {
          const buf = chunk.data.buffer.slice(
            chunk.data.byteOffset,
            chunk.data.byteOffset + chunk.data.byteLength,
          ) as ArrayBuffer;
          await diskWriter.seek(chunk.position);
          await diskWriter.write(buf);
          bytesWritten += chunk.data.byteLength;
        },
      });

      let outputFormat;
      switch (fullSettings.format) {
        case "webm":
          outputFormat = new WebMOutputFormat();
          break;
        case "mov":
          outputFormat = new MovOutputFormat();
          break;
        case "mp4":
        default:
          outputFormat = new Mp4OutputFormat({ fastStart: false });
          break;
      }

      const target = new StreamTarget(chunkWriter, {
        chunked: true,
        chunkSize: 4 * 1024 * 1024,
      });
      const output = new Output({ format: outputFormat, target });

      const videoCodec = await getFirstEncodableVideoCodec(
        outputFormat.getSupportedVideoCodecs(),
        { width: fullSettings.width, height: fullSettings.height },
      );

      if (!videoCodec) {
        throw this.createError(
          "UNSUPPORTED_CODEC",
          "No supported video codec found",
          "preparing",
        );
      }

      const audioCodecResult = await this.findSupportedAudioCodec(
        outputFormat,
        fullSettings.audioSettings,
        getFirstEncodableAudioCodec,
      );

      const videoSource = new VideoSampleSource({
        codec: videoCodec,
        bitrate: fullSettings.bitrate ? fullSettings.bitrate * 1000 : QUALITY_MEDIUM,
        keyFrameInterval:
          fullSettings.keyframeInterval / fullSettings.frameRate,
        hardwareAcceleration: "prefer-software",
      });
      const audioSource = new AudioBufferSource({
        codec: audioCodecResult.codec as "aac" | "opus" | "mp3",
        bitrate: audioCodecResult.bitrate,
      });
      output.addVideoTrack(videoSource);
      output.addAudioTrack(audioSource);
      output.setMetadataTags({
        title: project.name,
        date: new Date(),
      });

      await output.start();

      try {
        await this.encodeTimelineAudioToSource(
          project,
          audioSource,
          timelineDuration,
          fullSettings.audioSettings.loudness,
        );
      } finally {
        this.audioEngine?.clearCache();
      }
      audioSource.close();

      const mediaEngine = getMediaEngine();
      // CPU render mode decodes via HTMLVideoElement, so skip building WebCodecs
      // export decoders entirely (they run in the GPU process we're avoiding).
      if (this.renderMode !== "cpu") {
        const videoMediaIds: string[] = [];
        for (const track of project.timeline.tracks) {
          if (track.type !== "video" && track.type !== "presenter") continue;
          for (const clip of track.clips) {
            const mediaItem = project.mediaLibrary.items.find(
              (m) => m.id === clip.mediaId,
            );
            if (mediaItem?.blob && !videoMediaIds.includes(mediaItem.id)) {
              videoMediaIds.push(mediaItem.id);
              try {
                await mediaEngine.createExportDecoder(
                  mediaItem.id,
                  mediaItem.blob,
                  fullSettings.width,
                );
              } catch {}
            }
          }
        }
      }

      for (let frame = 0; frame < totalFrames; frame++) {
        if (this.abortController.signal.aborted) {
          throw this.createError(
            "CANCELLED",
            "Export cancelled by user",
            "rendering",
          );
        }

        const time = frame / fullSettings.frameRate;
        const rendered = await this.videoEngine!.renderFrame(
          project,
          time,
          fullSettings.width,
          fullSettings.height,
        );
        // Skip GPU upscaling in CPU render mode — it requires a WebGPU device.
        const shouldUpscale =
          this.renderMode !== "cpu" &&
          this.shouldApplyUpscaling(project, fullSettings);
        let frameImage = rendered.image;

        if (shouldUpscale && this.upscalingEngine?.isInitialized()) {
          const upscaled = await this.upscalingEngine.upscaleImageBitmap(
            frameImage,
            fullSettings.width,
            fullSettings.height,
            fullSettings.upscaling!,
          );
          frameImage.close();
          frameImage = upscaled;
        }

        const videoSample = new VideoSample(frameImage, {
          timestamp: time,
          duration: 1 / fullSettings.frameRate,
        });

        await videoSource.add(videoSample);
        videoSample.close();
        frameImage.close();

        this.currentExport!.framesRendered = frame + 1;

        if ((frame + 1) % 5 === 0) {
          // In CPU render mode the HTMLVideoElement IS the frame decoder.
          // Tearing it down every few frames forces a full reload + deep
          // re-seek into long sources on the next frame (slow, and a frequent
          // cause of failed/black frames). Keep it warm in CPU mode and only
          // release the lighter frame caches. GPU/auto mode decodes via
          // MediaBunny, so the video element can be recycled safely.
          if (this.renderMode !== "cpu") {
            this.videoEngine?.clearVideoElementCache();
          }
          this.videoEngine?.clearCache();
          try {
            mediaEngine.clearFrameCache();
          } catch {}
          await new Promise((resolve) => setTimeout(resolve, 2));
        }

        yield this.createProgress(
          "rendering",
          (frame + 1) / totalFrames,
          totalFrames,
          frame + 1,
          bytesWritten,
        );
      }

      videoSource.close();
      mediaEngine.disposeAllExportDecoders();
      mediaEngine.clearFrameCache();
      this.videoEngine?.clearVideoElementCache();
      this.videoEngine?.clearCache();

      yield this.createProgress(
        "muxing",
        0.98,
        totalFrames,
        totalFrames,
        bytesWritten,
      );

      await output.finalize();
      await writableStream.close();

      yield this.createProgress(
        "complete",
        1,
        totalFrames,
        totalFrames,
        bytesWritten,
      );

      return {
        success: true,
        stats: this.calculateStats(totalFrames, bytesWritten),
        output: outputInfo,
      };
    } catch (error) {
      try { await writableStream.abort(); } catch {}
      if (error && typeof error === "object" && "code" in error) {
        return { success: false, error: error as ExportError };
      }
      return {
        success: false,
        error: this.createError(
          "FRAME_ENCODE_FAILED",
          error instanceof Error ? error.message : "Unknown error",
          "rendering",
        ),
      };
    } finally {
      disarmDesktopH264();
      this.abortController = null;
      this.currentExport = null;
      this.audioEngine?.clearCache();
      this.videoEngine?.clearVideoElementCache();
      this.videoEngine?.clearCache();
      try {
        getMediaEngine().disposeAllExportDecoders();
        getMediaEngine().clearFrameCache();
      } catch {}
    }
  }

  /**
   * What a copy join of this project would do, without writing anything: the
   * plan (how much is copied, at what size) or the reason there is none. For
   * the export dialog and the render tools.
   */
  async planVideoCopyJoin(
    project: Project,
    settings: Partial<VideoExportSettings> = {},
  ): Promise<CopyJoinPlan | CopyJoinRefusal> {
    this.ensureInitialized();
    if (!this.mediabunny) {
      return { ok: false, reason: "Video export is not available in this browser.", clipNotes: [] };
    }
    project = this.withLiveClips(project);
    const sources = await this.openCopySources(project);
    try {
      const duration = await this.resolveExportDuration(project);
      const plan = await this.planCopyJoinFor(project, sources, settings, duration);
      if (!plan.ok) return plan;
      // How much of the drawn part an earlier export already left behind, and
      // how much of the sound is copied: the dialog shows both before starting.
      let savedRenderSeconds = 0;
      const store = await this.openChunkStore(settings).catch(() => null);
      if (store) {
        const config = this.copyJoinEncoderConfig(plan.width, plan.height, plan.frameRate, plan.bitrate);
        for (const span of plan.spans) {
          if (span.kind !== "render") continue;
          for (const chunk of chunkRenderSpan(span, plan.frameRate)) {
            if (await store.has(await this.renderChunkKey(project, plan, chunk, config))) {
              savedRenderSeconds += chunk.end - chunk.start;
            }
          }
        }
      }
      const row = await this.planCopyJoinAudioRow(
        project,
        sources,
        { ...settings, audioSettings: { ...DEFAULT_VIDEO_SETTINGS.audioSettings, ...settings.audioSettings } },
        duration,
      ).catch(() => null);
      return { ...plan, savedRenderSeconds, audioCopySeconds: row?.copySeconds ?? 0 };
    } finally {
      for (const source of sources.values()) source.input.dispose();
    }
  }

  /**
   * Titles, shapes, stickers and 3D live in their engines, and the project in
   * the editor's store does not always carry them. The renderer draws what the
   * engines hold, so the plan has to see the same thing or it would copy
   * footage that has a title over it.
   */
  private withLiveClips(project: Project): Project {
    const live = <T,>(read: () => T[], saved: T[] | undefined): T[] | undefined => {
      try {
        const now = read();
        return now && now.length > 0 ? now : saved;
      } catch {
        return saved;
      }
    };
    return {
      ...project,
      textClips: live(() => titleEngine.getAllTextClips(), project.textClips),
      shapeClips: live(() => graphicsEngine.getAllShapeClips(), project.shapeClips),
      svgClips: live(() => graphicsEngine.getAllSVGClips(), project.svgClips),
      stickerClips: live(() => graphicsEngine.getAllStickerClips(), project.stickerClips),
      lottieClips: live(() => graphicsEngine.getAllLottieClips(), project.lottieClips),
      pluginClips: live(() => graphicsEngine.getAllPluginClips(), project.pluginClips),
      sceneClips: live(() => sceneEngine.getAllSceneClips(), project.sceneClips),
      object3dClips: live(() => sceneEngine.getAllObjectClips(), project.object3dClips),
    };
  }

  /** The key a drawn chunk is saved under: everything that decides its bytes. */
  private renderChunkKey(
    project: Project,
    plan: CopyJoinPlan,
    chunk: RenderChunk,
    config: VideoEncoderConfig,
  ): Promise<string> {
    // A transition shows a clip before its own start, for its length.
    let reach = 0;
    for (const track of project.timeline.tracks) {
      for (const transition of track.transitions ?? []) {
        reach = Math.max(reach, (transition.duration || 0) + 1 / plan.frameRate);
      }
    }
    return chunkKey(
      chunkSignature(
        project,
        chunk,
        "picture",
        { config, frames: chunk.frames, frameRate: plan.frameRate, renderMode: this.renderMode },
        reach,
      ),
    );
  }

  /**
   * Lay the sound of a fast export out as a row of packets: copied from the
   * sources where the mix is one video's own sound, mixed and encoded in
   * chunks elsewhere. Null when this browser or these settings need the usual
   * mixer path (no AAC encoder, loudness levelling, a WebM file).
   */
  private async planCopyJoinAudioRow(
    project: Project,
    sources: ReadonlyMap<string, CopySource>,
    settings: Partial<VideoExportSettings> & { audioSettings: AudioExportSettings },
    duration: number,
    /** Move each join onto a quiet packet. Reads a second of sound per join, so only for a real export. */
    settle = false,
  ): Promise<CopyJoinAudioRow | null> {
    const format = settings.format ?? "mp4";
    if (format !== "mp4" && format !== "mov") return null;
    if (settings.audioSettings.loudness) return null; // one gain for the whole programme
    if (typeof AudioEncoder === "undefined" || typeof AudioData === "undefined") return null;
    const sounding = project.timeline.tracks.some(
      (track) => (track.type === "audio" || track.type === "video") && !track.muted && track.clips.length > 0,
    );
    if (!sounding) return null;

    const formats = new Map<string, CopyAudioFormat>();
    for (const [id, source] of sources) {
      if (source.audio) formats.set(id, source.audio.format);
    }
    const auto = (settings.copyJoin ?? "auto") === "auto";
    const speeds = getSpeedEngine();
    const copy = planAudioCopy(project, formats, {
      duration,
      sampleRate: auto ? settings.audioSettings.sampleRate : undefined,
      channels: auto ? settings.audioSettings.channels : undefined,
      speedOf: (clip) => {
        const { speed, reversed } = readClipSpeed(clip);
        return { speed, reversed, variable: hasVariableSpeed(speeds, clip.id, clip.duration, speed) };
      },
    });
    // A few seconds of copied sound is not worth a join.
    const plan = copy.ok && copy.copySeconds >= 10 ? copy : null;
    const sampleRate = plan?.sampleRate ?? settings.audioSettings.sampleRate;
    const channels = plan?.channels ?? settings.audioSettings.channels;

    let config: AudioEncoderConfig | null = null;
    for (const bitrate of [settings.audioSettings.bitrate * 1000, 192000, 128000, 96000]) {
      const candidate: AudioEncoderConfig = { codec: "mp4a.40.2", sampleRate, numberOfChannels: channels, bitrate };
      try {
        if ((await AudioEncoder.isConfigSupported(candidate)).supported) {
          config = candidate;
          break;
        }
      } catch {}
    }
    if (!config) return null;
    // Where a packet's sound sits depends on the encoder's lead-in; without a
    // measured one, copied and mixed sound could not be lined up.
    const lead = await measureAacPrimingSamples({ sampleRate, channels, bitrate: config.bitrate });
    if (lead === null) return null;

    const grid: AudioGrid = { sampleRate, frameSamples: 1024, lead };
    let runs: AudioRun[] = plan
      ? layOutAudioRuns(plan, grid, duration, (mediaId) => formats.get(mediaId)?.firstTimestamp ?? 0)
      : [{ kind: "mix", from: 0, to: slotCount(grid, duration) }];
    if (plan && settle) {
      const rated: Project = { ...project, settings: { ...project.settings, sampleRate, channels } };
      const settled: AudioCopyRun[] = [];
      for (const run of runs) {
        if (run.kind !== "copy") continue;
        settled.push(await this.settleAudioCopyRun(rated, run, grid, channels));
      }
      runs = rowFromCopies(settled, slotCount(grid, duration));
    }
    const frame = grid.frameSamples / sampleRate;
    const copySeconds = runs.reduce((sum, run) => (run.kind === "copy" ? sum + (run.to - run.from) * frame : sum), 0);
    return { grid, channels, runs, config, pre: Math.ceil(lead / grid.frameSamples) + 2, copySeconds };
  }

  /** Move a copy run's joins onto the quietest packets near them (copy-join-audio.ts). */
  private async settleAudioCopyRun(
    rated: Project,
    run: AudioCopyRun,
    grid: AudioGrid,
    channels: number,
  ): Promise<AudioCopyRun> {
    const reach = Math.min(JOIN_SEARCH_SLOTS, Math.floor((run.to - run.from) / 4));
    if (reach < 1) return run;
    const size = grid.frameSamples;
    const energies = new Map<number, number>();
    const measure = async (first: number, last: number) => {
      const samples = (last - first + 1) * size;
      // The copied sound itself: the mix at that point, slid as the run is.
      const pcm = await this.renderMixSamples(rated, first * size - grid.lead, samples, channels, run.offset);
      for (let slot = first; slot <= last; slot++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) {
          const at = c * samples + (slot - first) * size;
          for (let i = at; i < at + size; i++) sum += pcm[i] * pcm[i];
        }
        energies.set(slot, sum);
      }
    };
    try {
      await measure(run.from, run.from + reach);
      await measure(run.to - reach, run.to);
    } catch (error) {
      console.warn("[ExportEngine] copy join: joins left where they were", error);
      return run;
    }
    return settleCopyRun(run, grid, (slot) => energies.get(slot) ?? Number.POSITIVE_INFINITY);
  }

  /**
   * The packets of one mixed stretch of the row, taken from the chunk store
   * where an earlier export left them and rendered and encoded where not.
   */
  private async *mixedAudioPackets(
    project: Project,
    row: CopyJoinAudioRow,
    run: AudioMixRun,
    store: ExportChunkStore | null,
    counters: { reusedSeconds: number },
  ): AsyncGenerator<MixedAudioPacket> {
    const { grid } = row;
    const frame = grid.frameSamples / grid.sampleRate;
    for (const chunk of chunkMixRun(run)) {
      const count = chunk.to - chunk.from;
      const pre = Math.min(chunk.from, row.pre);
      let key: string | null = null;
      if (store) {
        key = await chunkKey(
          chunkSignature(
            project,
            { start: slotTime(grid, chunk.from), end: slotTime(grid, chunk.to) },
            "sound",
            {
              config: row.config,
              lead: grid.lead,
              pre,
              count,
              slide: chunk.slide
                ? {
                    before: Math.round(chunk.slide.before * 1e7),
                    after: Math.round(chunk.slide.after * 1e7),
                    at: chunk.slide.before === chunk.slide.after ? 0 : chunk.slide.at - chunk.from,
                  }
                : null,
            },
            (row.pre + 4) * frame,
          ),
        );
        const saved = await store.get(key);
        if (saved && saved.packets.length === count && saved.description && saved.codec) {
          counters.reusedSeconds += count * frame;
          for (const packet of saved.packets) {
            yield { data: packet.data, description: saved.description, codec: saved.codec };
          }
          continue;
        }
      }
      const encoded = await this.encodeMixSlots(project, row, chunk, pre);
      if (store && key) {
        await store.put(key, {
          codec: encoded.codec,
          description: encoded.description,
          packets: encoded.packets.map((data, i) => ({ data, key: true, timestamp: i * frame, duration: frame })),
        });
      }
      for (const data of encoded.packets) {
        yield { data, description: encoded.description, codec: encoded.codec };
      }
    }
  }

  /**
   * `samples` of the mix as planar floats, for the row's sample `first`,
   * slid by `offset` seconds. Silence before the timeline's start and after
   * its end.
   */
  private async renderMixSamples(
    rated: Project,
    first: number,
    samples: number,
    channels: number,
    offset: number,
  ): Promise<Float32Array<ArrayBuffer>> {
    const rate = rated.settings.sampleRate;
    const planar = new Float32Array(samples * channels);
    let start = first / rate + offset;
    let skip = 0;
    if (start < 0) {
      skip = Math.min(samples, Math.ceil(-start * rate));
      start += skip / rate;
    }
    if (skip >= samples) return planar;
    const buffer = await this.renderTimelineAudio(rated, Math.max(0, start), (samples - skip) / rate);
    if (buffer) {
      for (let c = 0; c < channels; c++) {
        const from = buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1));
        planar.set(from.subarray(0, Math.min(samples - skip, from.length)), c * samples + skip);
      }
    }
    return planar;
  }

  /**
   * Render the mix from slot `firstSlot` and encode it, giving back `count`
   * packets after the first `pre`. Fed in the encoder's own time, a packet's
   * place in the output is its place in the row, so stretches encoded apart
   * sit together as if one encoder had done them all.
   */
  private async encodeMixSlots(
    project: Project,
    row: CopyJoinAudioRow,
    run: AudioMixRun,
    pre: number,
  ): Promise<{ packets: Uint8Array[]; description: Uint8Array; codec: string }> {
    const { grid, channels } = row;
    const size = grid.frameSamples;
    const firstSlot = run.from - pre;
    const count = run.to - run.from;
    const rated: Project = {
      ...project,
      settings: { ...project.settings, sampleRate: grid.sampleRate, channels },
    };
    const outputs: Uint8Array[] = [];
    let description: Uint8Array | null = null;
    let codec: string | null = null;
    let failure: unknown = null;
    const encoder = new AudioEncoder({
      output: (chunk, meta) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        outputs.push(data);
        const d = meta?.decoderConfig?.description;
        if (d) {
          description = ArrayBuffer.isView(d)
            ? new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer)
            : new Uint8Array((d as ArrayBuffer).slice(0));
          codec = meta?.decoderConfig?.codec ?? row.config.codec;
        }
      },
      error: (error) => {
        failure = error;
      },
    });
    try {
      encoder.configure(row.config);
      // Two slots past the last one kept, so its packet never leans on padding.
      const slots = pre + count + 2;
      const piece = 512;
      for (let done = 0; done < slots; done += piece) {
        if (this.abortController?.signal.aborted) {
          throw this.createError("CANCELLED", "Export cancelled by user", "encoding");
        }
        if (failure) throw failure;
        const now = Math.min(piece, slots - done);
        const samples = now * size;
        // The mix is rendered slid by the same amount as the copied sound
        // beside it (copy-join-audio.ts), crossing from one neighbour's
        // amount to the other's where they differ.
        const first = (firstSlot + done) * size;
        const head = slideAt(run, grid, first);
        const tail = slideAt(run, grid, first + samples - 1);
        let planar: Float32Array<ArrayBuffer>;
        if (head.mix === tail.mix && (head.mix === 0 || head.mix === 1)) {
          planar = await this.renderMixSamples(rated, first, samples, channels, head.mix === 0 ? head.before : head.after);
        } else {
          const a = await this.renderMixSamples(rated, first, samples, channels, head.before);
          const b = await this.renderMixSamples(rated, first, samples, channels, head.after);
          planar = a;
          for (let i = 0; i < samples; i++) {
            const w = slideAt(run, grid, first + i).mix;
            if (w === 0) continue;
            for (let c = 0; c < channels; c++) {
              const at = c * samples + i;
              planar[at] = planar[at] * (1 - w) + b[at] * w;
            }
          }
        }
        const data = new AudioData({
          format: "f32-planar",
          sampleRate: grid.sampleRate,
          numberOfFrames: samples,
          numberOfChannels: channels,
          timestamp: Math.round((done * size * 1e6) / grid.sampleRate),
          data: planar,
        });
        encoder.encode(data);
        data.close();
        while (encoder.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 2));
      }
      await encoder.flush();
    } finally {
      if (encoder.state !== "closed") encoder.close();
    }
    if (failure) throw failure;
    if (outputs.length < pre + count || !description || !codec) {
      throw new Error("Copy join: the sound encoder gave back too few packets");
    }
    return { packets: outputs.slice(pre, pre + count), description, codec };
  }

  private async openCopySources(project: Project): Promise<Map<string, CopySource>> {
    const sources = new Map<string, CopySource>();
    for (const track of project.timeline.tracks) {
      if (track.type !== "video" || track.hidden) continue;
      for (const clip of track.clips) {
        if (sources.has(clip.mediaId)) continue;
        const item = project.mediaLibrary.items.find((m) => m.id === clip.mediaId);
        // A source split into parts, or one that is only a link, is drawn.
        if (!item || item.type !== "video" || !item.blob || item.parts?.length || item.isPlaceholder || item.isPending) {
          continue;
        }
        try {
          const source = await openCopySource(this.mediabunny!, item.id, item.blob);
          if (source) sources.set(item.id, source);
        } catch (error) {
          console.warn("[ExportEngine] copy join: could not read", item.name, error);
        }
      }
    }
    return sources;
  }

  private async planCopyJoinFor(
    project: Project,
    sources: Map<string, CopySource>,
    settings: Partial<VideoExportSettings>,
    duration: number,
  ): Promise<CopyJoinPlan | CopyJoinRefusal> {
    if (sources.size === 0) {
      return { ok: false, reason: "No video on the timeline has its file on this device.", clipNotes: [] };
    }
    // Which sizes this browser can encode drawn spans at, asked up front
    // because the planner's question is synchronous.
    const encodable = new Set<string>();
    if (typeof VideoEncoder !== "undefined") {
      for (const { format } of sources.values()) {
        if (format.codec !== "avc") continue;
        const key = `${format.codedWidth}x${format.codedHeight}`;
        if (encodable.has(key)) continue;
        try {
          const support = await VideoEncoder.isConfigSupported(
            this.copyJoinEncoderConfig(format.codedWidth, format.codedHeight, format.frameRate, format.bitrate),
          );
          if (support.supported) encodable.add(key);
        } catch {}
      }
    }
    const mode = settings.copyJoin ?? "auto";
    const plan = await planCopyJoin(
      project,
      new Map([...sources].map(([id, source]) => [id, source.format])),
      keyFrameLookup(sources),
      {
        duration,
        container: settings.format ?? "mp4",
        width: mode === "auto" ? settings.width : undefined,
        height: mode === "auto" ? settings.height : undefined,
        canRender: (codec, width, height) => codec === "avc" && encodable.has(`${width}x${height}`),
      },
    );
    if (!plan.ok || mode !== "auto") return plan;
    const refuse = (reason: string): CopyJoinRefusal => ({ ok: false, reason, clipNotes: [] });
    const wanted = settings.codec ? COPY_CODEC_OF[settings.codec] : "avc";
    if (wanted !== plan.codec) {
      return refuse(`The video is ${plan.codec.toUpperCase()}, not the codec asked for.`);
    }
    if (settings.bitrate && plan.bitrate && plan.bitrate > settings.bitrate * 1000 * 1.5) {
      return refuse(
        `The source is ${Math.round(plan.bitrate / 1e6)} Mbps, well above the ${Math.round(settings.bitrate / 1000)} Mbps asked for, so a copy would be a much larger file.`,
      );
    }
    return plan;
  }

  private copyJoinEncoderConfig(
    width: number,
    height: number,
    frameRate: number,
    bitrate: number | null,
  ): VideoEncoderConfig {
    return {
      codec: avcCodecStringFor(width, height, frameRate),
      width,
      height,
      framerate: frameRate,
      bitrate: Math.round(bitrate ?? width * height * frameRate * 0.1),
      hardwareAcceleration: "prefer-software",
      latencyMode: "quality",
      avc: { format: "avc" },
    };
  }

  /**
   * Export by copying untouched source video and encoding only what has to be
   * drawn (copy-join-plan.ts). Returns null when the timeline does not allow
   * it, or when it failed and left the file empty for the normal export.
   */
  private async *exportVideoByCopy(
    project: Project,
    fullSettings: VideoExportSettings,
    requested: ExportOutputInfo["requested"],
    writableStream: FileSystemWritableFileStream,
    timelineDuration: number,
  ): AsyncGenerator<ExportProgress, ExportResult | null> {
    const mb = this.mediabunny!;
    const signal = this.abortController!.signal;
    project = this.withLiveClips(project);
    const sources = await this.openCopySources(project);
    let encoder: VideoEncoder | null = null;
    let bytesWritten = 0;
    let wrote = false;
    try {
      const planned = await this.planCopyJoinFor(
        project,
        sources,
        {
          ...fullSettings,
          width: requested.width,
          height: requested.height,
          bitrate: requested.bitrateKbps,
        },
        timelineDuration,
      );
      if (!planned.ok) {
        console.info("[ExportEngine] copy join not used:", planned.reason);
        return null;
      }
      const plan: CopyJoinPlan = planned;

      const totalFrames = Math.max(1, Math.round(timelineDuration * plan.frameRate));
      yield this.createProgress("preparing", 0, totalFrames, 0, 0);

      const diskWriter = writableStream;
      const chunkWriter = new WritableStream<{ data: Uint8Array; position: number }>({
        async write(chunk) {
          const buf = chunk.data.buffer.slice(
            chunk.data.byteOffset,
            chunk.data.byteOffset + chunk.data.byteLength,
          ) as ArrayBuffer;
          await diskWriter.seek(chunk.position);
          await diskWriter.write(buf);
          bytesWritten += chunk.data.byteLength;
        },
      });
      const outputFormat =
        fullSettings.format === "webm"
          ? new mb.WebMOutputFormat()
          : fullSettings.format === "mov"
            ? new mb.MovOutputFormat()
            : new mb.Mp4OutputFormat({ fastStart: false });
      const output = new mb.Output({
        format: outputFormat,
        target: new mb.StreamTarget(chunkWriter, { chunked: true, chunkSize: 4 * 1024 * 1024 }),
      });
      const videoSource = new mb.EncodedVideoPacketSource(plan.codec);
      // No frame rate on the track: it would round every timestamp to that
      // grid, and copied frames keep the exact times their source gave them.
      output.addVideoTrack(videoSource, { rotation: plan.rotation });
      const store = await this.openChunkStore(fullSettings).catch(() => null);
      if (store) await store.prune().catch(() => {});
      const reused = { reusedSeconds: 0 };
      const audioReused = { reusedSeconds: 0 };
      const audioStats: CopyJoinAudioStats = { copiedPackets: 0, mixedPackets: 0, brokenRuns: 0 };

      // Sound: a row of packets, copied where it can be, when this browser
      // allows; otherwise the whole mix through the usual encoder.
      const row = await this.planCopyJoinAudioRow(project, sources, fullSettings, timelineDuration, true).catch(
        (error) => {
          console.warn("[ExportEngine] copy join: sound is mixed the usual way", error);
          return null;
        },
      );
      let pumpAudio: (until: number) => Promise<void>;
      let closeAudio: () => void;
      if (row) {
        const audioSource = new mb.EncodedAudioPacketSource("aac");
        output.addAudioTrack(audioSource);
        const audio = writeCopyJoinAudio(
          {
            mb,
            runs: row.runs,
            grid: row.grid,
            channels: row.channels,
            sources,
            audioSource,
            mixRun: (run) => this.mixedAudioPackets(project, row, run, store, audioReused),
            signal,
          },
          audioStats,
        );
        let audioUntil = 0;
        let audioDone = false;
        pumpAudio = async (until) => {
          while (!audioDone && audioUntil < until) {
            const next = await audio.next();
            if (next.done) {
              audioDone = true;
              break;
            }
            audioUntil = next.value;
          }
        };
        closeAudio = () => audioSource.close();
      } else {
        const audioCodec = await this.findSupportedAudioCodec(
          outputFormat,
          fullSettings.audioSettings,
          mb.getFirstEncodableAudioCodec,
        );
        const audioSource = new mb.AudioBufferSource({
          codec: audioCodec.codec as "aac" | "opus" | "mp3",
          bitrate: audioCodec.bitrate,
        });
        output.addAudioTrack(audioSource);
        // Sound is pulled a little ahead of the picture as the copy advances.
        const audio = this.timelineAudioForEncode(
          project,
          timelineDuration,
          fullSettings.audioSettings.loudness,
        );
        let audioUntil = 0;
        let audioDone = false;
        pumpAudio = async (until) => {
          while (!audioDone && audioUntil < until) {
            const next = await audio.next();
            if (next.done) {
              audioDone = true;
              break;
            }
            await audioSource.add(next.value);
            audioUntil += next.value.duration;
          }
        };
        closeAudio = () => audioSource.close();
      }
      output.setMetadataTags({ title: project.name, date: new Date() });
      await output.start();
      wrote = true;

      // The renderer is set up at the first chunk that has to be drawn: an
      // export whose drawn chunks are all saved never needs it.
      let rendererReady = false;
      const ensureRenderer = async () => {
        if (rendererReady) return;
        rendererReady = true;
        await this.initializeGPUForExport(plan.width, plan.height);
        this.videoEngine?.resetExportState();
        if (this.renderMode !== "cpu") {
          const mediaEngine = getMediaEngine();
          for (const item of project.mediaLibrary.items) {
            if (item.type !== "video" || !item.blob) continue;
            try {
              await mediaEngine.createExportDecoder(item.id, item.blob, plan.width);
            } catch {}
          }
        }
      };

      // One encoder for every drawn span, so they all share one setup.
      const queue: RenderedPacket[] = [];
      let encoderError: unknown = null;
      let setup: { description: Uint8Array; codec: string } | null = null;
      const config = this.copyJoinEncoderConfig(plan.width, plan.height, plan.frameRate, plan.bitrate);
      const ensureEncoder = () => {
        if (encoder) return encoder;
        encoder = new VideoEncoder({
          output: (chunk, meta) => {
            const data = new Uint8Array(chunk.byteLength);
            chunk.copyTo(data);
            const description = meta?.decoderConfig?.description;
            if (description) {
              setup = {
                description: ArrayBuffer.isView(description)
                  ? new Uint8Array(
                      description.buffer.slice(
                        description.byteOffset,
                        description.byteOffset + description.byteLength,
                      ) as ArrayBuffer,
                    )
                  : new Uint8Array((description as ArrayBuffer).slice(0)),
                codec: meta?.decoderConfig?.codec ?? config.codec,
              };
            }
            const key = chunk.type === "key";
            // Every key frame names its encoder setup: the chunk before it
            // may have come from the store, made by another encoder.
            queue.push({
              data,
              key,
              timestamp: chunk.timestamp / 1e6,
              duration: (chunk.duration ?? 1e6 / plan.frameRate) / 1e6,
              description: key ? setup?.description : undefined,
              codec: key ? setup?.codec : undefined,
            });
          },
          error: (error) => {
            encoderError = error;
          },
        });
        encoder.configure(config);
        return encoder;
      };
      const engine = this;
      async function* renderSpan(span: RenderSpan): AsyncGenerator<RenderedPacket> {
        // Drawn in chunks of a few seconds, each saved once encoded, so the
        // next export of this project redraws only the chunks that changed.
        for (const chunk of chunkRenderSpan(span, plan.frameRate)) {
          if (signal.aborted) return;
          const key = store ? await engine.renderChunkKey(project, plan, chunk, config) : null;
          const saved = store && key ? await store.get(key) : null;
          if (
            saved &&
            saved.packets.length === chunk.frames &&
            saved.packets[0].key &&
            saved.description &&
            saved.codec
          ) {
            reused.reusedSeconds += chunk.end - chunk.start;
            for (const packet of saved.packets) {
              yield {
                data: packet.data,
                key: packet.key,
                timestamp: chunk.start + packet.timestamp,
                duration: packet.duration,
                description: packet.key ? saved.description : undefined,
                codec: packet.key ? saved.codec : undefined,
              };
            }
            continue;
          }

          await ensureRenderer();
          const enc = ensureEncoder();
          const kept: ChunkPacket[] = [];
          const drain = function* (): Generator<RenderedPacket> {
            while (queue.length) {
              const packet = queue.shift() as RenderedPacket;
              kept.push({
                data: packet.data,
                key: packet.key,
                timestamp: packet.timestamp - chunk.start,
                duration: packet.duration,
              });
              yield packet;
            }
          };
          for (let i = 0; i < chunk.frames; i++) {
            if (signal.aborted) return;
            if (encoderError) throw encoderError;
            const time = chunk.start + i / plan.frameRate;
            const rendered = await engine.videoEngine!.renderFrame(project, time, plan.width, plan.height);
            const frame = new VideoFrame(rendered.image, {
              timestamp: Math.round(time * 1e6),
              duration: Math.round(1e6 / plan.frameRate),
            });
            // Every chunk opens on a key frame: that is where copied footage,
            // or a saved chunk, hands over.
            enc.encode(frame, { keyFrame: i === 0 });
            frame.close();
            rendered.image.close();
            while (enc.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 2));
            yield* drain();
            if ((i + 1) % 5 === 0) {
              if (engine.renderMode !== "cpu") engine.videoEngine?.clearVideoElementCache();
              engine.videoEngine?.clearCache();
              try {
                getMediaEngine().clearFrameCache();
              } catch {}
            }
          }
          await enc.flush();
          if (encoderError) throw encoderError;
          yield* drain();
          const made = setup as { description: Uint8Array; codec: string } | null;
          if (store && key && made && kept.length === chunk.frames && kept[0].key) {
            await store.put(key, { codec: made.codec, description: made.description, packets: kept });
          }
        }
      }

      let written = 0;
      let failure: unknown = null;
      let finished = false;
      const job = writeCopyJoin({
        mb,
        plan,
        sources,
        videoSource,
        renderSpan,
        signal,
        beforeTime: (seconds) => pumpAudio(seconds + 2),
        onProgress: (seconds) => {
          written = seconds;
        },
      }).then(
        () => {
          finished = true;
        },
        (error) => {
          failure = error ?? new Error("copy join failed");
          finished = true;
        },
      );
      while (!finished) {
        await Promise.race([job, new Promise((r) => setTimeout(r, 250))]);
        const frame = Math.min(totalFrames, Math.round(written * plan.frameRate));
        this.currentExport!.framesRendered = frame;
        yield this.createProgress("rendering", Math.min(0.97, written / timelineDuration), totalFrames, frame, bytesWritten);
      }
      if (failure) throw failure;

      videoSource.close();
      await pumpAudio(Number.POSITIVE_INFINITY);
      closeAudio();
      yield this.createProgress("muxing", 0.98, totalFrames, totalFrames, bytesWritten);
      await output.finalize();
      await writableStream.close();
      yield this.createProgress("complete", 1, totalFrames, totalFrames, bytesWritten);

      return {
        success: true,
        stats: this.calculateStats(totalFrames, bytesWritten),
        output: {
          width: plan.width,
          height: plan.height,
          frameRate: plan.frameRate,
          totalFrames,
          durationSec: timelineDuration,
          codec: EXPORT_CODEC_OF[plan.codec],
          format: fullSettings.format,
          bitrateKbps: plan.bitrate ? Math.round(plan.bitrate / 1000) : requested.bitrateKbps,
          capped: false,
          capReasons: [],
          requested,
          copyJoin: {
            copiedSec: plan.copySeconds,
            renderedSec: plan.renderSeconds,
            joins: plan.spans.length - 1,
            reusedSec: reused.reusedSeconds,
            audio: row
              ? {
                  copiedSec: (audioStats.copiedPackets * row.grid.frameSamples) / row.grid.sampleRate,
                  mixedSec: (audioStats.mixedPackets * row.grid.frameSamples) / row.grid.sampleRate,
                  reusedSec: audioReused.reusedSeconds,
                }
              : undefined,
          },
        },
      };
    } catch (error) {
      if (signal.aborted || isCopyJoinCancelled(error)) {
        try { await writableStream.abort(); } catch {}
        return {
          success: false,
          error: this.createError("CANCELLED", "Export cancelled by user", "rendering"),
        };
      }
      console.warn("[ExportEngine] copy join failed; exporting the normal way", error);
      if (wrote) {
        // Empty the file so the normal export does not sit on top of this one.
        try {
          await writableStream.seek(0);
          await writableStream.truncate(0);
        } catch {
          try { await writableStream.abort(); } catch {}
          return {
            success: false,
            error: this.createError(
              "MUXER_ERROR",
              error instanceof Error ? error.message : "Copy join failed",
              "rendering",
            ),
          };
        }
      }
      return null;
    } finally {
      for (const source of sources.values()) source.input.dispose();
      try {
        const live = encoder as VideoEncoder | null;
        if (live && live.state !== "closed") live.close();
      } catch {}
      this.audioEngine?.clearCache();
      this.videoEngine?.clearVideoElementCache();
      this.videoEngine?.clearCache();
      try {
        getMediaEngine().disposeAllExportDecoders();
        getMediaEngine().clearFrameCache();
      } catch {}
    }
  }

  private terminateWorker(): void {
    if (this.exportWorker) {
      this.exportWorker.terminate();
      this.exportWorker = null;
    }
  }

  /**
   * Overlap encode with the next frame's decode/composite via export-worker.ts.
   * Falls back to the sequential main-thread loop when Worker is unavailable.
   */
  private async *exportVideoPipelined(
    project: Project,
    fullSettings: VideoExportSettings,
    writableStream: FileSystemWritableFileStream,
    totalFrames: number,
    /** The length the frames cover (resolveExportDuration), so the mix stops there too. */
    durationSec: number,
  ): AsyncGenerator<ExportProgress, ExportResult | null> {
    const worker = new Worker(new URL("./export-worker.ts", import.meta.url), {
      type: "module",
    });
    this.exportWorker = worker;
    this.pipelinedCommitted = false;
    let bytesWritten = 0;
    let inflight = 0;
    let workerError: string | null = null;
    let complete = false;
    let ready = false;
    // What this thread was doing when the worker gave up, for the error: a
    // worker that stops hearing back from its encoder looks the same whether
    // the encoder died or this thread stopped feeding it.
    let framesSent = 0;
    let lastRenderDoneAt = 0;
    let lastAckAt = 0;
    const ago = (at: number) =>
      at ? `${((Date.now() - at) / 1000).toFixed(1)}s ago` : "never";
    const decodePathsSummary = () => {
      const p = this.videoEngine?.getExportDecodeStats().paths;
      return p
        ? `, decode ${p.exportDecoder} export/${p.fallbackDecoder} fallback/${p.videoElement} element`
        : "";
    };
    const withMainState = (message: string) =>
      `${message} [main: ${framesSent} frames sent, ${inflight} unacked, last render ${ago(
        lastRenderDoneAt,
      )}, last ack ${ago(lastAckAt)}, ${bytesWritten}B written, bitmaps ${bitmapsCreated} made/${bitmapsClosed} closed here${decodePathsSummary()}]`;
    installBitmapCounting();
    bitmapsCreated = 0;
    bitmapsClosed = 0;
    /**
     * After the worker has given up: can this thread still render a frame and
     * read it back, and what does the GPU say it is. Tells a compositor side
     * that is poisoned too from one that is fine while the encoder's frames
     * are not. Bounded so a wedged GPU cannot hold the error back.
     */
    const probeMain = async (time: number): Promise<string> => {
      const limit = <T>(p: Promise<T>, ms: number, label: string) =>
        Promise.race([
          p,
          new Promise<string>((resolve) =>
            setTimeout(() => resolve(`${label} >${ms}ms`), ms),
          ),
        ]);
      const parts: string[] = [];
      const memory = (performance as { memory?: { usedJSHeapSize: number } }).memory;
      if (memory) parts.push(`heap ${Math.round(memory.usedJSHeapSize / 1048576)}MB`);
      try {
        const rendered = await limit(
          this.videoEngine!.renderFrame(project, time, fullSettings.width, fullSettings.height).then(
            async (result) => {
              const videoFrame = new VideoFrame(result.image, { timestamp: 0 });
              try {
                await videoFrame.copyTo(new ArrayBuffer(videoFrame.allocationSize()));
                return `render+readback ok ${videoFrame.format ?? ""}`;
              } finally {
                videoFrame.close();
                result.image.close();
              }
            },
          ),
          5_000,
          "render stalled",
        );
        parts.push(String(rendered));
      } catch (error) {
        parts.push(`render/readback threw ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        const gpu = (navigator as unknown as {
          gpu?: {
            requestAdapter(): Promise<{
              info?: Record<string, string>;
              requestAdapterInfo?: () => Promise<Record<string, string>>;
            } | null>;
          };
        }).gpu;
        if (gpu) {
          const adapter = await limit(gpu.requestAdapter(), 2_000, "adapter");
          if (adapter && typeof adapter === "object") {
            const info = adapter.info ?? (await adapter.requestAdapterInfo?.());
            parts.push(`gpu ${info?.vendor ?? "?"}/${info?.architecture ?? "?"}/${info?.description ?? ""}`);
          } else {
            parts.push(`gpu ${String(adapter)}`);
          }
        }
      } catch (error) {
        parts.push(`gpu threw ${error instanceof Error ? error.message : String(error)}`);
      }
      return `[probe ${parts.join("; ")}]`;
    };

    const waiters: Array<() => void> = [];
    const kick = () => {
      for (const w of waiters.splice(0)) w();
    };

    // Muxed chunks arrive out of order (the muxer back-patches headers), so the
    // seek+write pairs have to run one at a time — overlapping them lets one
    // chunk's write land at another's seek position. The chain also gives us
    // something to await before closing, so the file isn't truncated mid-write.
    let diskWrites: Promise<void> = Promise.resolve();
    let diskError: string | null = null;
    const queueDiskWrite = (chunk: { data: Uint8Array; position: number }) => {
      const buf = chunk.data.buffer.slice(
        chunk.data.byteOffset,
        chunk.data.byteOffset + chunk.data.byteLength,
      ) as ArrayBuffer;
      bytesWritten += chunk.data.byteLength;
      diskWrites = diskWrites.then(async () => {
        if (diskError) return;
        try {
          await writableStream.seek(chunk.position);
          await writableStream.write(buf);
        } catch (error) {
          diskError ??= error instanceof Error ? error.message : String(error);
        }
      });
    };

    const failWorker = (message: string) => {
      workerError ??= message;
      kick();
    };

    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data as {
        type: string;
        error?: string;
        chunk?: { data: Uint8Array; position: number };
        currentFrame?: number;
      };
      if (msg.type === "error") workerError ??= msg.error ?? "encode worker error";
      if (msg.type === "ready") ready = true;
      if (msg.type === "complete") complete = true;
      if (msg.type === "frameProcessed") {
        inflight = Math.max(0, inflight - 1);
        lastAckAt = Date.now();
      }
      if (msg.type === "chunk" && msg.chunk) queueDiskWrite(msg.chunk);
      // Wake waiters on every message, errors included. Waking only on success
      // messages is what let a reported encode failure sit unnoticed while the
      // frame loop stayed parked on a frame the worker had already given up on.
      kick();
    };

    // A worker that dies outright (top-level throw, OOM kill) sends no message
    // at all, so without these the frame loop would wait on an ack that can
    // never arrive.
    worker.onerror = (event: ErrorEvent | Event) => {
      const message =
        (event as ErrorEvent)?.message || "encode worker crashed";
      failWorker(message);
    };
    worker.onmessageerror = () => {
      failWorker("encode worker sent an undeserializable message");
    };

    /**
     * Park until `pred` holds, the worker reports an error, or `timeoutMs`
     * elapses. The timeout is the backstop for a worker that goes silent
     * without reporting anything; values stay under the automation layer's
     * export stall watchdog so the specific cause surfaces instead of that
     * watchdog's generic guess.
     */
    const waitUntil = (pred: () => boolean, what: string, timeoutMs: number) =>
      new Promise<void>((resolve, reject) => {
        let settled = false;
        const settle = (fn: () => void) => {
          settled = true;
          clearTimeout(timer);
          fn();
        };
        // Re-registers on every kick until satisfied. The `settled` guard keeps
        // a timed-out waiter from re-queueing itself on later kicks forever.
        const check = () => {
          if (settled) return;
          if (workerError) settle(() => reject(new Error(workerError!)));
          else if (pred()) settle(resolve);
          else waiters.push(check);
        };
        const timer = setTimeout(() => {
          settle(() =>
            reject(
              new Error(
                `Encode worker stopped responding while waiting for ${what} ` +
                  `(${timeoutMs / 1000}s with no reply)`,
              ),
            ),
          );
        }, timeoutMs);
        check();
      });

    yield this.createProgress("preparing", 0, totalFrames, 0, 0);

    worker.postMessage({
      type: "init",
      settings: fullSettings,
      projectName: project.name,
      useStreamTarget: true,
    });
    await waitUntil(() => ready, "encoder startup", WORKER_INIT_TIMEOUT_MS);
    // The worker's muxer is started, so it may already have emitted the file
    // header. From here the sequential fallback would write a second muxing
    // pass over those bytes; only a worker that never came up can fall back.
    this.pipelinedCommitted = true;

    // Held to the picture's length: unbounded, the mix ran to the unprobed
    // timeline end, past a padded clip the frames had been clamped to (the
    // sequential path already encodes exactly `durationSec`).
    const audioBuffer = await this.renderTimelineAudio(project, 0, durationSec);
    if (audioBuffer) {
      const channels: Float32Array[] = [];
      for (let i = 0; i < audioBuffer.numberOfChannels; i++) {
        channels.push(audioBuffer.getChannelData(i));
      }
      // The sequential path meters and normalises the mix chunk by chunk. Here
      // the whole mix is in hand, so one pass lands it on the target before
      // the samples go to the encoder. Without this the pipelined export, the
      // path every browser with workers takes, shipped the raw level.
      if (fullSettings.audioSettings.loudness) {
        this.normalizeMix(channels, audioBuffer.sampleRate, fullSettings.audioSettings.loudness);
      }
      worker.postMessage({
        type: "addAudio",
        audioBuffer: {
          channels,
          sampleRate: audioBuffer.sampleRate,
          length: audioBuffer.length,
        },
      });
    }

    const me = getMediaEngine();
    if (this.renderMode !== "cpu") {
      for (const track of project.timeline.tracks) {
        if (track.type !== "video" && track.type !== "presenter") continue;
        for (const clip of track.clips) {
          const mediaItem = project.mediaLibrary.items.find((m) => m.id === clip.mediaId);
          if (mediaItem?.blob) {
            try {
              await me.createExportDecoder(mediaItem.id, mediaItem.blob, fullSettings.width);
            } catch {}
          }
        }
      }
    }

    const shouldUpscale =
      this.renderMode !== "cpu" &&
      this.shouldApplyUpscaling(project, fullSettings);
    const renderForExport = async (time: number): Promise<ImageBitmap> => {
      const rendered = await this.videoEngine!.renderFrame(
        project,
        time,
        fullSettings.width,
        fullSettings.height,
      );
      lastRenderDoneAt = Date.now();
      let frameImage = rendered.image;
      if (shouldUpscale && this.upscalingEngine?.isInitialized()) {
        const upscaled = await this.upscalingEngine.upscaleImageBitmap(
          frameImage,
          fullSettings.width,
          fullSettings.height,
          fullSettings.upscaling!,
        );
        frameImage.close();
        frameImage = upscaled;
      }
      return frameImage;
    };

    const exportStartedAt = Date.now();
    let readbackRetries = 0;
    const readbackRetryLog: string[] = [];

    for (let frame = 0; frame < totalFrames; frame++) {
      if (this.abortController?.signal.aborted) {
        worker.postMessage({ type: "cancel" });
        throw this.createError("CANCELLED", "Export cancelled by user", "rendering");
      }
      const time = frame / fullSettings.frameRate;
      if (workerError) {
        throw new Error(`${withMainState(workerError)} ${await probeMain(time)}`);
      }

      let frameImage = await renderForExport(time);
      let pixels: FramePixels | null = null;
      for (let attempt = 0; ; attempt++) {
        try {
          pixels = readBackFrame(frameImage);
          break;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const elapsed = ((Date.now() - exportStartedAt) / 1000).toFixed(1);
          const line = `frame ${frame} try ${attempt + 1} at ${elapsed}s: ${message}`;
          if (attempt >= FRAME_READBACK_RETRIES) {
            throw new Error(
              `${withMainState(
                `Readback of frame ${frame} failed ${attempt + 1} times (${readbackRetryLog
                  .concat(line)
                  .slice(-4)
                  .join(" | ")})`,
              )} ${await probeMain(time)}`,
            );
          }
          readbackRetries++;
          if (readbackRetryLog.length < 8) readbackRetryLog.push(line);
          console.error(`[Export] Readback failed, rendering the frame again (${line})`);
          frameImage = await renderForExport(time);
        }
      }

      try {
        while (inflight >= 2) {
          // Acks arrive in submission order, so the frame this wait is blocked
          // on is the oldest one still outstanding.
          await waitUntil(
            () => inflight < 2 || workerError != null,
            `frame ${frame - inflight} to finish encoding`,
            FRAME_ACK_TIMEOUT_MS,
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${withMainState(message)} ${await probeMain(time)}`);
      }
      inflight++;
      framesSent++;
      if (pixels) {
        worker.postMessage(
          {
            type: "addFrame",
            pixels,
            frameIndex: frame,
            timestamp: time,
            totalFrames,
            settings: fullSettings,
          },
          [pixels.data],
        );
      } else {
        worker.postMessage(
          {
            type: "addFrame",
            frame: frameImage,
            frameIndex: frame,
            timestamp: time,
            totalFrames,
            settings: fullSettings,
          },
          [frameImage],
        );
      }

      this.currentExport!.framesRendered = frame + 1;
      yield this.createProgress(
        "rendering",
        (frame + 1) / totalFrames,
        totalFrames,
        frame + 1,
        bytesWritten,
      );
    }

    worker.postMessage({ type: "finalize" });
    await waitUntil(
      () => complete || workerError != null,
      "muxing to finish",
      FINALIZE_TIMEOUT_MS,
    );
    if (workerError) throw new Error(withMainState(workerError));

    // Every chunk the muxer emitted has to reach disk before the handle closes.
    await diskWrites;
    if (diskError) {
      throw new Error(`Failed to write the exported file to disk: ${diskError}`);
    }
    await writableStream.close();
    this.terminateWorker();

    yield this.createProgress("complete", 1, totalFrames, totalFrames, bytesWritten);
    return {
      success: true,
      stats: {
        ...this.calculateStats(totalFrames, bytesWritten),
        ...(readbackRetries ? { readbackRetries, readbackRetryLog } : {}),
      },
    };
  }

  async *exportAudio(
    project: Project,
    settings: Partial<AudioExportSettings> = {},
  ): AsyncGenerator<ExportProgress, ExportResult> {
    this.ensureInitialized();

    const fullSettings: AudioExportSettings = {
      ...DEFAULT_AUDIO_SETTINGS,
      ...settings,
    };

    if (!this.mediabunny && fullSettings.format !== "wav") {
      return {
        success: false,
        error: this.createError(
          "UNSUPPORTED_CODEC",
          `Audio export to ${fullSettings.format} format requires MediaBunny. WAV format is available as a fallback.`,
          "preparing",
        ),
      };
    }

    this.abortController = new AbortController();
    this.currentExport = { startTime: Date.now(), framesRendered: 0 };

    const { timeline } = project;
    const timelineDuration = await this.resolveExportDuration(project);

    if (timelineDuration <= 0) {
      return {
        success: false,
        error: this.createError(
          "AUDIO_ENCODE_FAILED",
          "Timeline is empty. Add clips before exporting.",
          "preparing",
        ),
      };
    }

    try {
      yield this.createProgress("preparing", 0, 1, 0, 0);
      const audioBuffer = await this.renderTimelineAudio(project);

      if (!audioBuffer) {
        throw this.createError(
          "AUDIO_ENCODE_FAILED",
          "No audio to export",
          "rendering",
        );
      }

      yield this.createProgress("encoding", 0.5, 1, 0, 0);

      // Encode based on format
      let blob: Blob;

      if (fullSettings.format === "wav") {
        blob = this.encodeWav(audioBuffer, fullSettings);
      } else {
        // Use MediaBunny for other formats
        blob = await this.encodeAudioWithMediaBunny(audioBuffer, fullSettings);
      }

      yield this.createProgress("complete", 1, 1, 1, blob.size);

      return {
        success: true,
        blob,
        stats: {
          duration: Date.now() - this.currentExport!.startTime,
          framesRendered: 1,
          averageSpeed: 1,
          fileSize: blob.size,
          averageBitrate: (blob.size * 8) / timelineDuration,
        },
      };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error) {
        return { success: false, error: error as ExportError };
      }
      return {
        success: false,
        error: this.createError(
          "AUDIO_ENCODE_FAILED",
          error instanceof Error ? error.message : "Unknown error",
          "encoding",
        ),
      };
    } finally {
      this.abortController = null;
      this.currentExport = null;
    }
  }

  async exportFrame(
    project: Project,
    time: number,
    settings: Partial<ImageExportSettings> = {},
  ): Promise<ExportResult> {
    this.ensureInitialized();

    const missingKinds = this.missingClipKindError(project);
    if (missingKinds) return { success: false, error: missingKinds };

    const fullSettings: ImageExportSettings = {
      ...DEFAULT_IMAGE_SETTINGS,
      width: project.settings.width,
      height: project.settings.height,
      ...settings,
    };

    // A still is a standalone render, so start the time-dependent state clean.
    // Otherwise the particle simulation carries over from whatever was rendered
    // last and the same frame comes out differently on a second call.
    this.videoEngine?.resetExportState();

    try {
      const renderedFrame = await this.videoEngine!.renderFrame(
        project,
        time,
        fullSettings.width,
        fullSettings.height,
      );

      // Scale if needed (fallback in case render didn't match)
      let canvas: OffscreenCanvas;
      if (
        fullSettings.width !== renderedFrame.width ||
        fullSettings.height !== renderedFrame.height
      ) {
        canvas = new OffscreenCanvas(fullSettings.width, fullSettings.height);
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(
            renderedFrame.image,
            0,
            0,
            fullSettings.width,
            fullSettings.height,
          );
        }
        renderedFrame.image.close();
      } else {
        canvas = new OffscreenCanvas(renderedFrame.width, renderedFrame.height);
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(renderedFrame.image, 0, 0);
        }
        renderedFrame.image.close();
      }
      const mimeType = this.getImageMimeType(fullSettings.format);
      const blob = await canvas.convertToBlob({
        type: mimeType,
        quality: fullSettings.quality / 100,
      });

      return {
        success: true,
        blob,
        stats: {
          duration: 0,
          framesRendered: 1,
          averageSpeed: 0,
          fileSize: blob.size,
          averageBitrate: 0,
        },
      };
    } catch (error) {
      return {
        success: false,
        error: this.createError(
          "FRAME_ENCODE_FAILED",
          error instanceof Error ? error.message : "Unknown error",
          "rendering",
        ),
      };
    }
  }

  async exportImage(
    project: Project,
    settings: Partial<ImageExportSettings> = {},
  ): Promise<ExportResult> {
    return this.exportFrame(project, 0, settings);
  }

  /**
   * Animated GIF over a range of the timeline.
   *
   * Same compositor as video — each frame goes through `renderFrame` — but the
   * output is a real `image/gif` rather than the legacy `"gif"` preset that
   * quietly wrote WebM VP9. Silent and looping by definition, and clamped to
   * `MAX_GIF_DURATION_SECONDS` because the format has no interframe
   * compression worth the name.
   */
  async *exportGif(
    project: Project,
    settings: Partial<GifExportSettings> = {},
  ): AsyncGenerator<ExportProgress, ExportResult> {
    this.ensureInitialized();

    const missingKinds = this.missingClipKindError(project);
    if (missingKinds) return { success: false, error: missingKinds };

    const timelineDuration = this.calculateTimelineDuration(project.timeline);
    const requested: GifExportSettings = {
      ...DEFAULT_GIF_SETTINGS,
      width: project.settings.width,
      height: project.settings.height,
      endTime: Math.min(
        DEFAULT_GIF_SETTINGS.endTime,
        timelineDuration || DEFAULT_GIF_SETTINGS.endTime,
      ),
      ...settings,
    };
    const range = clampGifExportRange(
      requested.startTime,
      requested.endTime,
      timelineDuration,
    );
    const fullSettings: GifExportSettings = { ...requested, ...range };

    const frameRate = Math.max(1, Math.round(fullSettings.frameRate));
    const totalFrames = Math.max(
      1,
      Math.round((fullSettings.endTime - fullSettings.startTime) * frameRate),
    );
    // GIF delays are centiseconds; the encoder rounds, so keep fps honest.
    const delayMs = Math.max(20, Math.round(1000 / frameRate));
    const width = Math.max(2, Math.round(fullSettings.width));
    const height = Math.max(2, Math.round(fullSettings.height));

    this.abortController = new AbortController();
    this.currentExport = { startTime: Date.now(), framesRendered: 0 };

    // A GIF is a standalone render like a still: reset time-dependent state so
    // particles/animation don't inherit whatever was last on screen.
    this.videoEngine?.resetExportState();

    try {
      yield this.createProgress("preparing", 0, totalFrames, 0, 0);

      const { GIFEncoder, quantize, applyPalette } = await import("gifenc");
      const encoder = GIFEncoder();

      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) {
        throw this.createError(
          "ENCODER_INIT_FAILED",
          "2D context unavailable for GIF export",
          "preparing",
        );
      }

      for (let frame = 0; frame < totalFrames; frame++) {
        if (this.abortController.signal.aborted) {
          throw this.createError(
            "CANCELLED",
            "Export cancelled by user",
            "rendering",
          );
        }

        const time = fullSettings.startTime + frame / frameRate;
        const rendered = await this.videoEngine!.renderFrame(
          project,
          time,
          width,
          height,
        );
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(rendered.image, 0, 0, width, height);
        rendered.image.close();

        const { data } = ctx.getImageData(0, 0, width, height);
        const palette = quantize(data, fullSettings.colors, {
          format: "rgb565",
        });
        const index = applyPalette(data, palette, "rgb565");
        encoder.writeFrame(index, width, height, {
          palette,
          delay: delayMs,
          // `repeat` is only read from the first frame: 0 = loop forever,
          // -1 = play once.
          ...(frame === 0 ? { repeat: fullSettings.loop ? 0 : -1 } : {}),
        });

        this.currentExport.framesRendered = frame + 1;

        if ((frame + 1) % 5 === 0) {
          this.videoEngine?.clearCache();
          // Yield to the event loop so a long GIF doesn't freeze the tab.
          await new Promise((resolve) => setTimeout(resolve, 2));
        }

        yield this.createProgress(
          "rendering",
          (frame + 1) / totalFrames,
          totalFrames,
          frame + 1,
          0,
        );
      }

      yield this.createProgress(
        "encoding",
        0.98,
        totalFrames,
        totalFrames,
        0,
      );

      encoder.finish();
      const bytes = encoder.bytes();
      const blob = new Blob([bytes as unknown as BlobPart], {
        type: "image/gif",
      });

      yield this.createProgress(
        "complete",
        1,
        totalFrames,
        totalFrames,
        blob.size,
      );

      return {
        success: true,
        blob,
        stats: this.calculateStats(totalFrames, blob.size),
      };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error) {
        return { success: false, error: error as ExportError };
      }
      return {
        success: false,
        error: this.createError(
          "FRAME_ENCODE_FAILED",
          error instanceof Error ? error.message : "Unknown error",
          "encoding",
        ),
      };
    } finally {
      this.abortController = null;
      this.currentExport = null;
      this.videoEngine?.clearVideoElementCache();
      this.videoEngine?.clearCache();
    }
  }

  async *exportImageSequence(
    project: Project,
    settings: Partial<SequenceExportSettings> = {},
  ): AsyncGenerator<ExportProgress, ExportResult> {
    this.ensureInitialized();

    const missingKinds = this.missingClipKindError(project);
    if (missingKinds) return { success: false, error: missingKinds };

    const { timeline } = project;
    const frameRate = project.settings.frameRate;
    const totalFrames = exportFrameCount(timeline.duration, frameRate);

    const fullSettings: SequenceExportSettings = {
      ...DEFAULT_IMAGE_SETTINGS,
      width: project.settings.width,
      height: project.settings.height,
      startFrame: 0,
      endFrame: totalFrames - 1,
      namingPattern: "frame_{0000}",
      ...settings,
    };

    this.abortController = new AbortController();
    this.currentExport = { startTime: Date.now(), framesRendered: 0 };

    const framesToExport = fullSettings.endFrame - fullSettings.startFrame + 1;
    const blobs: Blob[] = [];

    try {
      yield this.createProgress("preparing", 0, framesToExport, 0, 0);

      for (let i = 0; i < framesToExport; i++) {
        if (this.abortController.signal.aborted) {
          throw this.createError(
            "CANCELLED",
            "Export cancelled by user",
            "rendering",
          );
        }

        const frameNumber = fullSettings.startFrame + i;
        const time = frameNumber / frameRate;

        const result = await this.exportFrame(project, time, fullSettings);
        if (result.success && result.blob) {
          blobs.push(result.blob);
        }

        this.currentExport!.framesRendered = i + 1;

        yield this.createProgress(
          "rendering",
          (i + 1) / framesToExport,
          framesToExport,
          i + 1,
          blobs.reduce((sum, b) => sum + b.size, 0),
        );
      }

      yield this.createProgress(
        "complete",
        1,
        framesToExport,
        framesToExport,
        0,
      );

      const totalSize = blobs.reduce((sum, b) => sum + b.size, 0);

      return {
        success: true,
        blob: blobs[0],
        stats: this.calculateStats(framesToExport, totalSize),
      };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error) {
        return { success: false, error: error as ExportError };
      }
      return {
        success: false,
        error: this.createError(
          "FRAME_ENCODE_FAILED",
          error instanceof Error ? error.message : "Unknown error",
          "rendering",
        ),
      };
    } finally {
      this.abortController = null;
      this.currentExport = null;
    }
  }

  cancel(): void {
    if (this.abortController) {
      this.abortController.abort();
    }
    // The abort flag is only read at the top of a frame iteration, so it can't
    // free a frame loop parked on an encoder that has stopped acking frames.
    // Terminating releases that encoder, which a retry would otherwise have to
    // compete with for GPU and codec resources.
    this.terminateWorker();
  }

  getPresets(): ExportPreset[] {
    return [
      {
        id: "4k-master",
        name: "4K Master Quality",
        description: "Maximum quality 4K for professional delivery",
        category: "broadcast",
        settings: {
          ...DEFAULT_VIDEO_SETTINGS,
          ...VIDEO_QUALITY_PRESETS["4k-high"],
          codec: "h265",
          quality: 95,
        },
      },
      {
        id: "4k-prores-hq",
        name: "4K ProRes HQ",
        description: "Professional 4K ProRes for editing/mastering",
        category: "broadcast",
        settings: {
          ...DEFAULT_VIDEO_SETTINGS,
          width: 3840,
          height: 2160,
          frameRate: 30,
          format: "mov",
          codec: "prores",
          proresProfile: "hq",
          bitrate: 880000,
          quality: 100,
        },
      },
      {
        id: "4k-prores-4444",
        name: "4K ProRes 4444",
        description: "Highest quality ProRes with alpha channel support",
        category: "broadcast",
        settings: {
          ...DEFAULT_VIDEO_SETTINGS,
          width: 3840,
          height: 2160,
          frameRate: 30,
          format: "mov",
          codec: "prores",
          proresProfile: "4444",
          bitrate: 1320000,
          quality: 100,
        },
      },
      {
        id: "youtube-4k",
        name: "YouTube 4K",
        description: "4K UHD optimized for YouTube",
        category: "social",
        settings: {
          ...DEFAULT_VIDEO_SETTINGS,
          ...VIDEO_QUALITY_PRESETS["4k"],
          codec: "h264",
        },
      },
      {
        id: "youtube-4k-60",
        name: "YouTube 4K 60fps",
        description: "4K 60fps for YouTube gaming/motion",
        category: "social",
        settings: {
          ...DEFAULT_VIDEO_SETTINGS,
          ...VIDEO_QUALITY_PRESETS["4k-60"],
          codec: "h264",
        },
      },
      {
        id: "youtube-1080p-high",
        name: "YouTube 1080p High",
        description: "High bitrate 1080p for YouTube",
        category: "social",
        settings: {
          ...DEFAULT_VIDEO_SETTINGS,
          ...VIDEO_QUALITY_PRESETS["1080p-high"],
          codec: "h264",
        },
      },
      {
        id: "youtube-1080p",
        name: "YouTube 1080p",
        description: "Standard 1080p for YouTube",
        category: "social",
        settings: {
          ...DEFAULT_VIDEO_SETTINGS,
          ...VIDEO_QUALITY_PRESETS["1080p"],
          codec: "h264",
        },
      },
      {
        id: "tiktok-1080p",
        name: "TikTok/Reels",
        description: "Vertical 1080x1920 for TikTok/Reels",
        category: "social",
        settings: {
          ...DEFAULT_VIDEO_SETTINGS,
          width: 1080,
          height: 1920,
          bitrate: 15000,
          frameRate: 30,
          codec: "h264",
        },
      },
      {
        id: "twitter",
        name: "Twitter/X",
        description: "Optimized for Twitter",
        category: "social",
        settings: {
          ...DEFAULT_VIDEO_SETTINGS,
          ...VIDEO_QUALITY_PRESETS["720p"],
          codec: "h264",
        },
      },
      {
        id: "web-vp9",
        name: "Web (VP9)",
        description: "WebM VP9 for web embedding (720p for stability)",
        category: "web",
        settings: {
          ...DEFAULT_VIDEO_SETTINGS,
          format: "webm",
          codec: "vp9",
          ...VIDEO_QUALITY_PRESETS["720p"],
        },
      },
      {
        id: "archive-4k",
        name: "Archive 4K",
        description: "High quality 4K for archival",
        category: "archive",
        settings: {
          ...DEFAULT_VIDEO_SETTINGS,
          ...VIDEO_QUALITY_PRESETS["4k-high"],
          codec: "h265",
        },
      },
      {
        id: "archive-prores",
        name: "Archive ProRes",
        description: "Lossless quality ProRes for archival",
        category: "archive",
        settings: {
          ...DEFAULT_VIDEO_SETTINGS,
          width: 1920,
          height: 1080,
          format: "mov",
          codec: "prores",
          proresProfile: "hq",
          bitrate: 220000,
          quality: 100,
        },
      },
      {
        id: "audio-mp3",
        name: "MP3 Audio",
        description: "MP3 320kbps",
        category: "custom",
        settings: DEFAULT_AUDIO_SETTINGS,
      },
      {
        id: "audio-wav",
        name: "WAV Audio",
        description: "Uncompressed WAV 24-bit",
        category: "archive",
        settings: {
          ...DEFAULT_AUDIO_SETTINGS,
          format: "wav",
          bitDepth: 24,
          sampleRate: 48000,
        },
      },
    ];
  }

  createPreset(
    name: string,
    settings: VideoExportSettings | AudioExportSettings | ImageExportSettings,
  ): ExportPreset {
    return {
      id: `custom-${Date.now()}`,
      name,
      description: "Custom preset",
      settings,
      category: "custom",
    };
  }

  estimateFileSize(
    project: Project,
    settings: VideoExportSettings | AudioExportSettings,
  ): number {
    const duration = project.timeline.duration;

    if ("codec" in settings) {
      const videoBitrate = settings.bitrate * 1000;
      const audioBitrate = settings.audioSettings.bitrate * 1000;
      return Math.ceil(((videoBitrate + audioBitrate) * duration) / 8);
    } else {
      if (settings.format === "wav") {
        return Math.ceil(
          duration *
            settings.sampleRate *
            settings.channels *
            (settings.bitDepth / 8),
        );
      }
      return Math.ceil((settings.bitrate * 1000 * duration) / 8);
    }
  }

  estimateExportTime(
    project: Project,
    settings: VideoExportSettings | AudioExportSettings,
  ): number {
    const duration = project.timeline.duration;

    if ("codec" in settings) {
      const pixelCount = settings.width * settings.height;
      const complexity = pixelCount / (1920 * 1080);
      const codecFactor =
        settings.codec === "h265" || settings.codec === "av1" ? 2 : 1;
      return duration * complexity * codecFactor * 0.5;
    } else {
      return duration * 0.1;
    }
  }

  private async renderTimelineAudio(
    project: Project,
    startTime: number = 0,
    duration?: number,
  ): Promise<AudioBuffer | null> {
    const { timeline } = project;

    const hasAudio = timeline.tracks.some(
      (track) =>
        (track.type === "audio" || track.type === "video" || track.type === "presenter") &&
        !track.muted &&
        track.clips.length > 0,
    );

    if (!hasAudio) {
      return null;
    }

    const timelineDuration = this.calculateTimelineDuration(timeline);
    if (timelineDuration <= 0) {
      return null;
    }

    const renderDuration = Math.max(
      0,
      Math.min(duration ?? timelineDuration, timelineDuration - startTime),
    );
    if (renderDuration <= 0) {
      return null;
    }

    const rendered = await this.audioEngine!.renderAudio(
      project,
      startTime,
      renderDuration,
    );

    return rendered.buffer;
  }

  private async encodeTimelineAudioToSource(
    project: Project,
    audioSource: InstanceType<typeof import("mediabunny").AudioBufferSource>,
    timelineDuration: number,
    loudness?: { targetLufs: number; ceilingDb: number },
  ): Promise<void> {
    for await (const audioBuffer of this.timelineAudioForEncode(project, timelineDuration, loudness)) {
      await audioSource.add(audioBuffer);

      // Yield between chunks so the browser can reclaim the previous buffer
      // before the next long-running render starts.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /**
   * The timeline's mix, levelled, one chunk at a time and in order. A caller
   * that pulls it as the video advances keeps sound and picture side by side
   * in the file instead of writing an hour of sound first.
   */
  private async *timelineAudioForEncode(
    project: Project,
    timelineDuration: number,
    loudness?: { targetLufs: number; ceilingDb: number },
  ): AsyncGenerator<AudioBuffer> {
    if (timelineDuration <= 0) {
      return;
    }

    // Loudness normalisation needs the whole programme before the first
    // sample is encoded, so it renders the mix twice: once to meter it, once
    // to encode it with the gain the meter asked for.
    const plan = loudness
      ? await this.planTimelineLoudness(project, timelineDuration, loudness)
      : null;
    const limiter: LimiterState = { envelope: 1 };
    const ceiling = loudness ? 10 ** (loudness.ceilingDb / 20) : 1;

    for await (const audioBuffer of this.renderTimelineAudioChunks(project, timelineDuration)) {
      if (plan && (plan.gain !== 1 || plan.limit)) {
        const channels: Float32Array[] = [];
        for (let c = 0; c < audioBuffer.numberOfChannels; c++) {
          channels.push(audioBuffer.getChannelData(c));
        }
        const next = applyGainAndLimit(
          channels,
          plan.gain,
          ceiling,
          audioBuffer.sampleRate,
          limiter,
        );
        limiter.envelope = next.envelope;
        // getChannelData may hand out a copy rather than the buffer's own
        // samples, in which case the gain above never reached the encoder and
        // the file came out at the un-normalised level. Writing the processed
        // channels back makes the gain land either way.
        if (typeof audioBuffer.copyToChannel === "function") {
          for (let c = 0; c < channels.length; c++) {
            audioBuffer.copyToChannel(channels[c] as Float32Array<ArrayBuffer>, c);
          }
        }
      }

      yield audioBuffer;
    }
  }

  /** The mix in chunks, so a long timeline never sits in memory at once. */
  private async *renderTimelineAudioChunks(
    project: Project,
    timelineDuration: number,
  ): AsyncGenerator<AudioBuffer> {
    const chunkDuration = ExportEngine.AUDIO_EXPORT_CHUNK_DURATION_SECONDS;
    for (
      let startTime = 0;
      startTime < timelineDuration;
      startTime += chunkDuration
    ) {
      if (this.abortController?.signal.aborted) {
        throw this.createError(
          "CANCELLED",
          "Export cancelled by user",
          "encoding",
        );
      }
      const currentChunkDuration = Math.min(
        chunkDuration,
        timelineDuration - startTime,
      );
      const audioBuffer = await this.renderTimelineAudio(
        project,
        startTime,
        currentChunkDuration,
      );
      if (audioBuffer) yield audioBuffer;
    }
  }

  /** Meter a whole mix and land it on the target, in place on `channels`. */
  private normalizeMix(
    channels: Float32Array[],
    sampleRate: number,
    target: { targetLufs: number; ceilingDb: number },
  ): LoudnessPlan | null {
    if (channels.length === 0 || (channels[0]?.length ?? 0) === 0) return null;
    const meter = new LoudnessMeter(sampleRate, channels.length);
    meter.add(channels);
    const plan = planLoudness(meter.integratedLufs(), meter.samplePeak, target);
    console.log(
      `[ExportEngine] Loudness ${plan.measuredLufs?.toFixed(1) ?? "n/a"} LUFS → ${target.targetLufs} LUFS (gain ${plan.gainDb.toFixed(1)} dB${plan.limit ? ", limited" : ""})`,
    );
    if (plan.gain !== 1 || plan.limit) {
      applyGainAndLimit(channels, plan.gain, 10 ** (target.ceilingDb / 20), sampleRate);
    }
    return plan;
  }

  /** Meter the whole mix (BS.1770) and decide the gain that lands it on target. */
  private async planTimelineLoudness(
    project: Project,
    timelineDuration: number,
    target: { targetLufs: number; ceilingDb: number },
  ): Promise<LoudnessPlan | null> {
    let meter: LoudnessMeter | null = null;
    for await (const audioBuffer of this.renderTimelineAudioChunks(project, timelineDuration)) {
      meter ??= new LoudnessMeter(audioBuffer.sampleRate, audioBuffer.numberOfChannels);
      const channels: Float32Array[] = [];
      for (let c = 0; c < audioBuffer.numberOfChannels; c++) {
        channels.push(audioBuffer.getChannelData(c));
      }
      meter.add(channels);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    if (!meter) return null;
    const plan = planLoudness(meter.integratedLufs(), meter.samplePeak, target);
    console.log(
      `[ExportEngine] Loudness ${plan.measuredLufs?.toFixed(1) ?? "n/a"} LUFS → ${target.targetLufs} LUFS (gain ${plan.gainDb.toFixed(1)} dB${plan.limit ? ", limited" : ""})`,
    );
    return plan;
  }

  private async encodeAudioWithMediaBunny(
    buffer: AudioBuffer,
    settings: AudioExportSettings,
  ): Promise<Blob> {
    const {
      Output,
      BufferTarget,
      Mp3OutputFormat,
      AdtsOutputFormat,
      FlacOutputFormat,
      OggOutputFormat,
      AudioSampleSource,
      AudioSample,
      getFirstEncodableAudioCodec,
    } = this.mediabunny!;

    // Every format offered by the dialog and by `editor_export_audio` encodes
    // to what its extension claims. Falling back to WAV here — which is what
    // aac/flac/ogg used to do — wrote WAV bytes into a `.aac` file, which some
    // players open and some reject, and which nothing reports as wrong.
    let outputFormat:
      | InstanceType<typeof Mp3OutputFormat>
      | InstanceType<typeof AdtsOutputFormat>
      | InstanceType<typeof FlacOutputFormat>
      | InstanceType<typeof OggOutputFormat>;
    switch (settings.format) {
      case "mp3":
        outputFormat = new Mp3OutputFormat();
        break;
      case "aac":
        outputFormat = new AdtsOutputFormat();
        break;
      case "flac":
        outputFormat = new FlacOutputFormat();
        break;
      case "ogg":
        outputFormat = new OggOutputFormat();
        break;
      default:
        return this.encodeWav(buffer, settings);
    }

    const target = new BufferTarget();
    const output = new Output({ format: outputFormat, target });

    if (isExtensionAudioCodec(settings.format)) {
      await this.ensureAudioEncoder(settings.format);
    }
    const audioCodec = await getFirstEncodableAudioCodec(
      outputFormat.getSupportedAudioCodecs(),
    );
    if (!audioCodec) {
      // Defaulting to "mp3" here would put MP3 frames inside an ADTS or Ogg
      // container. Say which format this browser cannot encode instead. OGG
      // (Opus) is the compressed format every browser encodes, including the
      // worker boxes' Linux Chrome, which has no AAC or FLAC encoder.
      throw this.createError(
        "UNSUPPORTED_CODEC",
        `This browser cannot encode ${settings.format.toUpperCase()} audio. Export as WAV, or as OGG if you need a compressed file.`,
        "encoding",
      );
    }

    const audioSource = new AudioSampleSource({
      codec: audioCodec,
      bitrate: settings.bitrate * 1000,
    });

    output.addAudioTrack(audioSource);
    await output.start();
    const audioSamples = AudioSample.fromAudioBuffer(buffer, 0);
    for (const sample of audioSamples) {
      await audioSource.add(sample);
      sample.close();
    }

    audioSource.close();
    await output.finalize();

    const resultBuffer = target.buffer;
    if (!resultBuffer) {
      throw new Error("Audio encoding failed");
    }

    return new Blob([resultBuffer], {
      type: this.getAudioMimeType(settings.format),
    });
  }

  /** Register mediabunny's encoder for a codec unless the browser already has one. */
  private ensureAudioEncoder(codec: ExtensionAudioCodec): Promise<void> {
    let ready = this.extensionEncoders.get(codec);
    if (!ready) {
      ready = (async () => {
        const { canEncodeAudio } = this.mediabunny!;
        if (await canEncodeAudio(codec)) return;
        switch (codec) {
          case "mp3":
            (await import("@mediabunny/mp3-encoder")).registerMp3Encoder();
            break;
          case "aac":
            (await import("@mediabunny/aac-encoder")).registerAacEncoder();
            break;
          case "flac":
            (await import("@mediabunny/flac-encoder")).registerFlacEncoder();
            break;
        }
      })().catch((error) => {
        this.extensionEncoders.delete(codec);
        console.warn(`[ExportEngine] ${codec.toUpperCase()} encoder not available:`, error);
      });
      this.extensionEncoders.set(codec, ready);
    }
    return ready;
  }

  private encodeWav(buffer: AudioBuffer, settings: AudioExportSettings): Blob {
    const numberOfChannels = Math.min(
      buffer.numberOfChannels,
      settings.channels,
    );
    const sampleRate = settings.sampleRate;
    const bitDepth = settings.bitDepth;

    if (bitDepth === 32) {
      return this.encodeWav32Float(buffer, numberOfChannels, sampleRate);
    }

    const encoder = getWavEncoder();
    const samples: Float32Array[] = [];
    for (let ch = 0; ch < numberOfChannels; ch++) {
      samples.push(buffer.getChannelData(ch));
    }

    const wavData = encoder.encodeFullWav(
      samples,
      sampleRate,
      bitDepth as 16 | 24,
    );

    return new Blob([wavData.buffer as ArrayBuffer], { type: "audio/wav" });
  }

  private encodeWav32Float(
    buffer: AudioBuffer,
    numberOfChannels: number,
    sampleRate: number,
  ): Blob {
    const bitDepth = 32;
    const bytesPerSample = 4;
    const blockAlign = numberOfChannels * bytesPerSample;
    const byteRate = sampleRate * blockAlign;
    const dataLength = buffer.length * blockAlign;
    const headerLength = 44;
    const totalLength = headerLength + dataLength;

    const arrayBuffer = new ArrayBuffer(totalLength);
    const view = new DataView(arrayBuffer);

    this.writeString(view, 0, "RIFF");
    view.setUint32(4, totalLength - 8, true);
    this.writeString(view, 8, "WAVE");
    this.writeString(view, 12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 3, true);
    view.setUint16(22, numberOfChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitDepth, true);
    this.writeString(view, 36, "data");
    view.setUint32(40, dataLength, true);

    let offset = 44;
    for (let i = 0; i < buffer.length; i++) {
      for (let channel = 0; channel < numberOfChannels; channel++) {
        view.setFloat32(offset, buffer.getChannelData(channel)[i], true);
        offset += bytesPerSample;
      }
    }

    return new Blob([arrayBuffer], { type: "audio/wav" });
  }

  private writeString(view: DataView, offset: number, str: string): void {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  }

  private getAudioMimeType(format: AudioExportSettings["format"]): string {
    switch (format) {
      case "mp3":
        return "audio/mpeg";
      case "wav":
        return "audio/wav";
      case "aac":
        return "audio/aac";
      case "flac":
        return "audio/flac";
      case "ogg":
        return "audio/ogg";
      default:
        return "audio/mpeg";
    }
  }

  private getImageMimeType(format: ImageExportSettings["format"]): string {
    switch (format) {
      case "png":
        return "image/png";
      case "webp":
        return "image/webp";
      case "jpg":
      default:
        return "image/jpeg";
    }
  }

  private createProgress(
    phase: ExportProgress["phase"],
    progress: number,
    totalFrames: number,
    currentFrame: number,
    bytesWritten: number,
  ): ExportProgress {
    const elapsed = this.currentExport
      ? (Date.now() - this.currentExport.startTime) / 1000
      : 0;
    const framesPerSecond = elapsed > 0 ? currentFrame / elapsed : 0;
    const remainingFrames = totalFrames - currentFrame;
    const estimatedTimeRemaining =
      framesPerSecond > 0 ? remainingFrames / framesPerSecond : 0;

    return {
      phase,
      progress,
      estimatedTimeRemaining,
      currentFrame,
      totalFrames,
      bytesWritten,
      currentBitrate: elapsed > 0 ? (bytesWritten * 8) / elapsed : 0,
    };
  }

  /**
   * A clip whose kind is not registered in this bundle would be a hole in the
   * picture, so nothing is encoded. Only clips on a
   * shown row count: a hidden row is not drawn anyway.
   */
  private missingClipKindError(project: Project): ExportError | null {
    let clips: ReturnType<typeof graphicsEngine.getAllPluginClips>;
    try {
      clips = graphicsEngine.getAllPluginClips();
    } catch {
      return null;
    }
    const hidden = new Set(
      (project.timeline?.tracks ?? []).filter((t) => t.hidden).map((t) => t.id),
    );
    const missing = missingClipKinds(clips.filter((c) => !hidden.has(c.trackId)));
    if (missing.length === 0) return null;
    return this.createError(
      "MISSING_CLIP_KIND",
      `This project has clips this copy of Action Editor cannot draw (${missing.join(", ")}). ` +
        "Remove them, or export where they can be drawn.",
      "preparing",
    );
  }

  private createError(
    code: ExportError["code"],
    message: string,
    phase: ExportProgress["phase"],
  ): ExportError {
    return {
      code,
      message,
      phase,
      recoverable: code === "CANCELLED",
    };
  }

  private calculateStats(totalFrames: number, fileSize: number): ExportStats {
    const duration = this.currentExport
      ? Date.now() - this.currentExport.startTime
      : 0;
    const framesRendered = this.currentExport?.framesRendered || totalFrames;

    return {
      duration,
      framesRendered,
      averageSpeed: duration > 0 ? (framesRendered / duration) * 1000 : 0,
      fileSize,
      averageBitrate: duration > 0 ? (fileSize * 8000) / duration : 0,
    };
  }

  /**
   * Video-track duration from the bitstream, not the container. A file whose
   * audio (or duration atom) is longer than the picture would otherwise stretch
   * the clip and encode black after the last video sample.
   */
  private async probeVideoTrackDuration(blob: Blob): Promise<number> {
    if (!this.mediabunny) return 0;
    const { Input, ALL_FORMATS, BlobSource } = this.mediabunny;
    const input = new Input({
      source: new BlobSource(blob),
      formats: ALL_FORMATS,
    });
    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) return 0;
      const duration = await videoTrack.computeDuration();
      return Number.isFinite(duration) && duration > 0 ? duration : 0;
    } catch {
      return 0;
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  /**
   * The length `exportVideo` will encode for this project, by the same rules
   * and probes. The encoder ceiling depends on it (over two minutes is held to
   * 1080p30), so a caller that plans the size first has to measure the same
   * way: the MCP tools counted every clip, a 1h background sentinel included,
   * and capped a ten-second video. Probes need `initialize()` first; without
   * them a padded clip counts at its full length.
   */
  async exportDuration(project: Project): Promise<number> {
    return this.resolveExportDuration(project);
  }

  /**
   * {@link exportDuration} without the per-file probe, for UI that cannot
   * wait on one. Differs only for a video clip padded past its footage.
   */
  estimateExportDuration(project: Project): number {
    return this.calculateTimelineDuration(project.timeline);
  }

  /**
   * Composition length for this export: same as the timeline max, but
   * (1) background / 1h sentinel layers do not count, and
   * (2) a video clip padded past its actual video track is clamped so we do
   * not encode a black tail from a lying container duration.
   */
  private async resolveExportDuration(project: Project): Promise<number> {
    const videoDurations = new Map<string, number>();
    for (const track of project.timeline.tracks) {
      if (track.type !== "video" && track.type !== "presenter") continue;
      for (const clip of track.clips) {
        const media = project.mediaLibrary.items.find((m) => m.id === clip.mediaId);
        if (!media?.blob || videoDurations.has(media.id)) continue;
        const probed = await this.probeVideoTrackDuration(media.blob);
        if (probed > 0) videoDurations.set(media.id, probed);
      }
    }
    return this.calculateTimelineDuration(project.timeline, videoDurations);
  }

  private calculateTimelineDuration(
    timeline: Project["timeline"],
    videoTrackDurations?: Map<string, number>,
  ): number {
    let maxEndTime = 0;
    for (const track of timeline.tracks) {
      if (track.type === "background") continue;
      for (const clip of track.clips) {
        if (clip.duration >= BACKGROUND_SENTINEL_SEC) continue;
        let endTime = clip.startTime + clip.duration;
        const videoDur = clip.mediaId
          ? videoTrackDurations?.get(clip.mediaId)
          : undefined;
        if (videoDur && videoDur > 0) {
          const mediaSpan = Math.max(0, videoDur - (clip.inPoint ?? 0));
          if (clip.duration > mediaSpan + 0.5) {
            endTime = clip.startTime + mediaSpan;
          }
        }
        if (endTime > maxEndTime) {
          maxEndTime = endTime;
        }
      }
    }
    const textClips = titleEngine.getAllTextClips();
    for (const textClip of textClips) {
      if (textClip.duration >= BACKGROUND_SENTINEL_SEC) continue;
      const endTime = textClip.startTime + textClip.duration;
      if (endTime > maxEndTime) {
        maxEndTime = endTime;
      }
    }
    // Decorative graphics layers (full-canvas backgrounds) are inserted spanning
    // a 1h sentinel so they always cover whatever content is added. They must
    // NOT drive the render length, or the export would encode ~1h of frames
    // (108k frames @30fps) past the real content. Skip any decorative clip at or
    // beyond the sentinel; real content (media/text/subtitles) sets the length.
    const shapeClips = graphicsEngine.getAllShapeClips();
    for (const shapeClip of shapeClips) {
      if (shapeClip.duration >= BACKGROUND_SENTINEL_SEC) continue;
      const endTime = shapeClip.startTime + shapeClip.duration;
      if (endTime > maxEndTime) {
        maxEndTime = endTime;
      }
    }
    const svgClips = graphicsEngine.getAllSVGClips();
    for (const svgClip of svgClips) {
      if (svgClip.duration >= BACKGROUND_SENTINEL_SEC) continue;
      const endTime = svgClip.startTime + svgClip.duration;
      if (endTime > maxEndTime) {
        maxEndTime = endTime;
      }
    }
    const stickerClips = graphicsEngine.getAllStickerClips();
    for (const stickerClip of stickerClips) {
      if (stickerClip.duration >= BACKGROUND_SENTINEL_SEC) continue;
      const endTime = stickerClip.startTime + stickerClip.duration;
      if (endTime > maxEndTime) {
        maxEndTime = endTime;
      }
    }
    const lottieClips = graphicsEngine.getAllLottieClips();
    for (const lottieClip of lottieClips) {
      if (lottieClip.duration >= BACKGROUND_SENTINEL_SEC) continue;
      const endTime = lottieClip.startTime + lottieClip.duration;
      if (endTime > maxEndTime) {
        maxEndTime = endTime;
      }
    }
    for (const pluginClip of graphicsEngine.getAllPluginClips()) {
      if (pluginClip.duration >= BACKGROUND_SENTINEL_SEC) continue;
      const endTime = pluginClip.startTime + pluginClip.duration;
      if (endTime > maxEndTime) {
        maxEndTime = endTime;
      }
    }
    for (const sceneClip of sceneEngine.getAllSceneClips()) {
      if (sceneClip.duration >= BACKGROUND_SENTINEL_SEC) continue;
      const endTime = sceneClip.startTime + sceneClip.duration;
      if (endTime > maxEndTime) {
        maxEndTime = endTime;
      }
    }
    if (timeline.subtitles) {
      for (const subtitle of timeline.subtitles) {
        if (subtitle.endTime > maxEndTime) {
          maxEndTime = subtitle.endTime;
        }
      }
    }

    return maxEndTime;
  }

  private shouldApplyUpscaling(
    project: Project,
    settings: VideoExportSettings,
  ): boolean {
    if (!settings.upscaling?.enabled) {
      return false;
    }

    const sourceWidth = project.settings.width;
    const sourceHeight = project.settings.height;
    const targetWidth = settings.width;
    const targetHeight = settings.height;

    return targetWidth > sourceWidth || targetHeight > sourceHeight;
  }

  dispose(): void {
    this.cancel();
    this.terminateWorker();
    this.mediabunny = null;
    this.videoEngine = null;
    this.audioEngine = null;
    if (this.upscalingEngine) {
      this.upscalingEngine.clearTexturePool();
      this.upscalingEngine = null;
    }
    this.initialized = false;
  }
}
let exportEngineInstance: ExportEngine | null = null;

export function getExportEngine(): ExportEngine {
  if (!exportEngineInstance) {
    exportEngineInstance = new ExportEngine();
  }
  return exportEngineInstance;
}

export async function initializeExportEngine(): Promise<ExportEngine> {
  const engine = getExportEngine();
  await engine.initialize();
  return engine;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
