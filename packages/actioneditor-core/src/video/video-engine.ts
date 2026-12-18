import type {
  Timeline,
  Track,
  Clip,
  Effect,
  Transform,
  Subtitle,
  Transition,
} from "../types/timeline";
import { compareTrackPaintOrder, isImageTrackType } from "../types/timeline";
import type { MediaItem, Project } from "../types/project";
import type { TextClip } from "../text/types";
import type { ShapeClip, EmphasisAnimation, LottieClip, PluginClip } from "../graphics/types";
import { getClipKind, upgradeClipData } from "../plugins/registry";
import { drawClipKindFrame } from "../plugins/draw";
import { LOTTIE_CLIP_KIND, lottieAsPluginClip } from "../plugins/lottie-envelope";
import type { ClipRenderEnv } from "../plugins/types";
import type { SceneClip, Object3DClip } from "../scene3d/types";
import { sceneEngine } from "../scene3d/scene-engine";
import { drawViewportImage, viewportRect } from "../scene3d/viewport-layout";
import { titleEngine } from "../text/title-engine";
import { drawSubtitle } from "../text/caption-draw";
import { graphicsEngine } from "../graphics/graphics-engine";
import { VideoEffectsEngine } from "./video-effects-engine";
import { getMediaEngine } from "../media/mediabunny-engine";
import type {
  RenderedFrame,
  CompositeLayer,
  BlendMode,
  FrameCacheConfig,
  FrameCacheStats,
  CachedFrame,
  VideoClipRenderInfo,
  VideoCodecSupport,
  FilterDefinition,
  PreloadRequest,
} from "./types";
import { getSpeedEngine } from "./speed-engine";
import {
  ParallelFrameDecoder,
  getParallelFrameDecoder,
} from "./parallel-frame-decoder";
import {
  CompositeFrameBuffer,
  getCompositeFrameBuffer,
} from "./frame-ring-buffer";
import { GPUCompositor, initializeGPUCompositor } from "./gpu-compositor";
import { getRendererFactory, type Renderer } from "./renderer-factory";
import { keyframeEngine } from "./keyframe-engine";
import {
  type GifFrameCache,
  createGifFrameCache,
  getGifFrameAtTime,
  isAnimatedGif,
} from "../media/gif-decoder";
import { getParticleEngine } from "../effects/particle-engine";
import { initializeBackgroundRemovalEngine } from "../ai/background-removal-engine";
import {
  getAdjustmentLayerEngine,
  type AdjustmentLayer,
} from "./adjustment-layer-engine";
import { drawClipWithMasks } from "./mask-compositor";
import {
  type CanvasFit,
  canvasFitSize,
  clipHonorsCanvasFit,
  croppedSourceRect,
  fitBoxPlacement,
  normalizeCanvasFit,
} from "./fit-box";
import { fold3DTransform } from "./perspective-3d";
import {
  ALPHA_MATTE_PACKING,
  looksPacked,
  unpackAlphaMatte,
  unpackedMatteSize,
} from "./alpha-matte";
import {
  createTransitionEngine,
  type TransitionEngine,
} from "./transition-engine";
import type { MaskEngine } from "./mask-engine";
import { ColorGradingEngine } from "./color-grading-engine";
import {
  applyColorGrading,
  getColorGradingSettings,
  hasAnyGrade,
} from "./color-grading-store";

const DEFAULT_CACHE_CONFIG: FrameCacheConfig = {
  maxFrames: 100,
  maxSizeBytes: 500 * 1024 * 1024, // 500MB
  preloadAhead: 30, // ~1 second at 30fps
  preloadBehind: 10,
};

/**
 * Ceiling on one MediaBunny/WebCodecs decode attempt. A healthy decode resolves
 * in milliseconds, but a decoder whose GPU process died mid-export leaves
 * `getCanvas` pending forever — and this runs inside the export's per-frame
 * loop, so the whole export would hang on a single frame. Generous enough that
 * a cold deep seek on a slow disk still completes.
 */
const MEDIABUNNY_DECODE_TIMEOUT_MS = 20_000;

/**
 * Bound a decode attempt, resolving to `null` on timeout.
 *
 * `null` is the established "unusable frame" signal here: the caller falls back
 * to HTMLVideoElement decode, and a frame that fails both paths is counted in
 * the export decode stats, which drives the CPU-mode and short-clip retries.
 * Timing out therefore degrades through the existing ladder instead of failing
 * the export outright.
 *
 * `onTimeout` separates a wedged decoder from a merely unseekable timestamp.
 * A `null` *result* is a per-frame condition worth retrying; a timeout means
 * the decoder itself stopped answering, which won't improve on the next frame.
 */
async function withDecodeDeadline<T>(
  work: Promise<T>,
  what: string,
  onTimeout: () => void,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      console.warn(
        `[VideoEngine] MediaBunny decode timed out after ` +
          `${MEDIABUNNY_DECODE_TIMEOUT_MS / 1000}s (${what}) — ` +
          "treating the frame as undecodable and falling back",
      );
      onTimeout();
      resolve(null);
    }, MEDIABUNNY_DECODE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export interface FrameRenderOptions {
  textClips?: TextClip[];
  shapeClips?: ShapeClip[];
}

/**
 * Renders one scene's Three.js world at `time` into a bitmap the compositor can
 * stamp. Supplied by the UI package because WebGL does not belong in core; when
 * it is unset (unit tests, workers with no GL) 3D layers are simply skipped.
 *
 * There is no bake: objects appear, disappear and keyframe independently, so
 * every output frame re-evaluates the world rather than replaying a video.
 */
export type Scene3DFrameProvider = (
  scene: SceneClip,
  objects: Object3DClip[],
  time: number,
  width: number,
  height: number,
) => Promise<CanvasImageSource | null>;

/**
 * Renders a Lottie clip at `time`. Same contract as the 3D provider — a canvas
 * seeked to one frame, never a playing animation, so preview and export agree.
 */
export type LottieFrameProvider = (
  clip: LottieClip,
  time: number,
  width: number,
  height: number,
) => Promise<CanvasImageSource | null>;

/**
 * VideoEngine handles video frame rendering and composition.
 * Supports GPU acceleration, parallel decoding, frame caching, and effects.
 *
 * Usage:
 * ```ts
 * const engine = new VideoEngine({ maxFrames: 200 });
 * await engine.initialize();
 * const frame = await engine.renderFrame(project, 1.5);
 * ```
 */
export class VideoEngine {
  private mediabunny: typeof import("mediabunny") | null = null;
  private initialized = false;
  private frameCache: Map<string, CachedFrame> = new Map();
  private gifFrameCache: Map<string, GifFrameCache> = new Map();
  private staticImageCache: Map<string, ImageBitmap> = new Map();
  private cacheConfig: FrameCacheConfig;
  private cacheStats = { hits: 0, misses: 0 };
  private preloadQueue: PreloadRequest[] = [];
  private isPreloading = false;
  private compositeCanvas: OffscreenCanvas | null = null;
  private compositeCtx: OffscreenCanvasRenderingContext2D | null = null;
  private decodeCanvas: OffscreenCanvas | null = null;
  private decodeCtx: OffscreenCanvasRenderingContext2D | null = null;
  /** Sized to the source, for reading back alpha-packed frames unscaled. */
  private packedDecodeCanvas: OffscreenCanvas | null = null;
  private packedDecodeCtx: OffscreenCanvasRenderingContext2D | null = null;
  /**
   * Injected by the app so export applies the same per-clip masks the editor
   * shows. Null means no masking, which is the pre-existing behaviour.
   */
  private maskEngine: MaskEngine | null = null;

  /**
   * WebGL/Lottie renderers, injected by the app. Both preview and export go
   * through these, so there is no second compositor to drift from.
   */
  private scene3DFrameProvider: Scene3DFrameProvider | null = null;
  private lottieFrameProvider: LottieFrameProvider | null = null;

  private parallelDecoder: ParallelFrameDecoder | null = null;
  private compositeBuffer: CompositeFrameBuffer | null = null;
  private useParallelDecoding = true;
  private videoElementCache: Map<
    string,
    { video: HTMLVideoElement; url: string }
  > = new Map();

  private gpuCompositor: GPUCompositor | null = null;
  private gpuRenderer: Renderer | null = null;
  private effectsEngine: VideoEffectsEngine | null = null;
  /** Built lazily, sized to whichever frame is being graded. */
  private colorGradingEngine: ColorGradingEngine | null = null;
  /** Built lazily, only when a frame actually falls inside a transition. */
  private transitionEngine: TransitionEngine | null = null;
  private lastExportTime: number = -1;
  private exportFrameRate: number = 30;
  /**
   * Decode strategy for export frames. "cpu" forces the HTMLVideoElement decode
   * path (no WebCodecs/GPU-process decoder), used as a fallback when the GPU
   * device is unstable (e.g. Windows TDR on weak hardware).
   */
  private exportDecodeMode: "auto" | "cpu" = "auto";
  /**
   * Latched once a MediaBunny decode blew its deadline, which means the
   * decoder stopped answering rather than the timestamp being unseekable.
   * Routes the rest of the export down the HTMLVideoElement path instead of
   * spending the full deadline again on every remaining frame. Reset per
   * export by {@link beginExportDecodeTracking}.
   */
  private mediabunnyDecodeWedged = false;
  /**
   * Which decode path answered each export frame: the decoder built ahead of
   * the render, the per-file fallback decoder behind getFrameAtTime, or the
   * HTMLVideoElement. Reported with the export's main-thread state so a slow
   * or failing render says which decoder it was on.
   */
  private decodePaths = { exportDecoder: 0, fallbackDecoder: 0, videoElement: 0 };

  /**
   * Per-export video decode bookkeeping. When the GPU process dies mid-export
   * (Windows TDR), the WebCodecs decoder can return no frame at all without
   * throwing — the export then "succeeds" with black video. Tracking attempts
   * vs. failures lets the caller detect that and retry on the CPU path.
   */
  private trackExportDecodes = false;
  private videoDecodeAttempts = 0;
  private videoDecodeFailures = 0;

  /**
   * Creates a new VideoEngine instance.
   *
   * @param config - Optional frame cache configuration
   */
  constructor(config: Partial<FrameCacheConfig> = {}) {
    this.cacheConfig = { ...DEFAULT_CACHE_CONFIG, ...config };
  }

  /**
   * Initializes the VideoEngine, setting up decoders and GPU compositor.
   * Must be called before rendering frames.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    if (!this.isWebCodecsSupported()) {
      console.warn("[VideoEngine] WebCodecs not supported in this browser");
    }

    try {
      this.mediabunny = await import("mediabunny");
    } catch (error) {
      console.warn(
        "[VideoEngine] MediaBunny not available, some features will be limited:",
        error,
      );
      this.mediabunny = null;
    }

    try {
      if (this.useParallelDecoding) {
        this.parallelDecoder = getParallelFrameDecoder();
        await this.parallelDecoder.initialize();
      }
    } catch (error) {
      console.warn(
        "[VideoEngine] Parallel decoder initialization failed:",
        error,
      );
      this.parallelDecoder = null;
    }

    this.compositeBuffer = getCompositeFrameBuffer();
    this.initialized = true;
  }

  private isWebCodecsSupported(): boolean {
    return (
      typeof VideoDecoder !== "undefined" && typeof VideoEncoder !== "undefined"
    );
  }

  /**
   * Checks if MediaBunny (media utility library) is available.
   *
   * @returns true if MediaBunny is loaded, false otherwise
   */
  isMediaBunnyAvailable(): boolean {
    return this.mediabunny !== null;
  }

  /**
   * Gets the parallel frame decoder instance.
   *
   * @returns ParallelFrameDecoder or null if not initialized
   */
  getParallelDecoder(): ParallelFrameDecoder | null {
    return this.parallelDecoder;
  }

  /**
   * Gets the composite frame buffer for frame management.
   *
   * @returns CompositeFrameBuffer or null if not initialized
   */
  getCompositeBuffer(): CompositeFrameBuffer | null {
    return this.compositeBuffer;
  }

  /**
   * Gets the GPU compositor instance.
   *
   * @returns GPUCompositor or null if not initialized
   */
  getGPUCompositor(): GPUCompositor | null {
    return this.gpuCompositor;
  }

  /**
   * Initializes GPU acceleration for frame compositing.
   *
   * @param width - Canvas width in pixels
   * @param height - Canvas height in pixels
   */
  async initializeGPUCompositor(width: number, height: number): Promise<void> {
    if (this.gpuCompositor) return;

    try {
      const canvas = new OffscreenCanvas(width, height);
      const factory = getRendererFactory();
      this.gpuRenderer = await factory.createRenderer({
        canvas,
        width,
        height,
      });

      this.gpuCompositor = initializeGPUCompositor({
        width,
        height,
        backgroundColor: [0, 0, 0, 1],
        antialias: true,
      });

      this.gpuCompositor.setRenderer(this.gpuRenderer);
    } catch (error) {
      console.warn(
        "[VideoEngine] GPU compositor initialization failed, using CPU fallback:",
        error,
      );
    }
  }

  /**
   * Checks if the VideoEngine is initialized.
   *
   * @returns true if engine is ready for rendering, false otherwise
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Enable or disable parallel decoding. Disable for export to ensure reliable sequential decoding.
   */
  setParallelDecoding(enabled: boolean): void {
    this.useParallelDecoding = enabled;
  }

  /**
   * Set the export decode strategy. "cpu" routes frame decoding through the
   * HTMLVideoElement path instead of the WebCodecs decoder, avoiding the GPU
   * process entirely (used by the adaptive export fallback after a device loss).
   */
  setExportDecodeMode(mode: "auto" | "cpu"): void {
    this.exportDecodeMode = mode;
  }

  /** Start counting per-frame video decode attempts/failures for an export. */
  beginExportDecodeTracking(): void {
    this.videoDecodeAttempts = 0;
    this.videoDecodeFailures = 0;
    this.decodePaths = { exportDecoder: 0, fallbackDecoder: 0, videoElement: 0 };
    this.trackExportDecodes = true;
    this.mediabunnyDecodeWedged = false;
  }

  /** Snapshot the current export video decode counters. */
  getExportDecodeStats(): {
    attempts: number;
    failures: number;
    paths: { exportDecoder: number; fallbackDecoder: number; videoElement: number };
  } {
    return {
      attempts: this.videoDecodeAttempts,
      failures: this.videoDecodeFailures,
      paths: { ...this.decodePaths },
    };
  }

  /** Stop counting export video decodes (so live preview doesn't pollute them). */
  stopExportDecodeTracking(): void {
    this.trackExportDecodes = false;
  }

  /**
   * Decode a frame using MediaBunny's WebCodecs-based decoder.
   * Much faster than video element seeking for export.
   */
  async decodeFrameWithMediaBunny(
    blob: Blob,
    time: number,
    width: number,
    _height: number,
    mediaId?: string,
  ): Promise<ImageBitmap | null> {
    try {
      const mediaEngine = getMediaEngine();
      if (!mediaEngine.isAvailable()) {
        await mediaEngine.initialize();
      }

      // A decoder that has already stopped answering won't recover mid-export,
      // and retrying it burns the full deadline on every remaining frame. Go
      // straight to the HTMLVideoElement path instead.
      if (this.mediabunnyDecodeWedged) return null;

      const wedged = () => {
        this.mediabunnyDecodeWedged = true;
      };

      if (mediaId) {
        const exportDecoder = mediaEngine.getExportDecoder(mediaId);
        if (exportDecoder) {
          const canvas = await withDecodeDeadline(
            exportDecoder.getFrame(time),
            `export decoder at ${time.toFixed(2)}s`,
            wedged,
          );
          if (canvas) {
            if (this.trackExportDecodes) this.decodePaths.exportDecoder++;
            return createImageBitmap(canvas);
          }
          if (this.mediabunnyDecodeWedged) return null;
        }
      }

      const result = await withDecodeDeadline(
        mediaEngine.getFrameAtTime(blob, time, width),
        `getFrameAtTime at ${time.toFixed(2)}s`,
        wedged,
      );
      if (result?.canvas) {
        if (this.trackExportDecodes) this.decodePaths.fallbackDecoder++;
        return createImageBitmap(result.canvas);
      }
      console.warn(
        `[VideoEngine] MediaBunny produced no frame at ${time.toFixed(2)}s ` +
          `(mediaId=${mediaId ?? "n/a"}) — will fall back to video-element decode`,
      );
      return null;
    } catch (error) {
      console.warn("[VideoEngine] MediaBunny frame decode failed:", error);
      return null;
    }
  }

  /**
   * Decode a frame using native video element (fallback method).
   */
  async decodeFrameWithVideoElement(
    mediaId: string,
    blob: Blob,
    time: number,
    width: number,
    height: number,
  ): Promise<ImageBitmap | null> {
    const video = await this.seekVideoElement(mediaId, blob, time);
    if (!video) return null;
    if (this.trackExportDecodes) this.decodePaths.videoElement++;

    // Fit the frame inside width x height at its own aspect ratio and hand back
    // just the picture, the way the MediaBunny path does. Letterboxing it into a
    // width x height canvas with black bars made a vertical clip on a 16:9
    // timeline an opaque full-frame bitmap that hid every track beneath it (a
    // blurred cover copy behind a sharp column rendered as black sides) — and
    // only on this fallback path, so the preview and the export disagreed.
    const videoAspect = video.videoWidth / video.videoHeight;
    const canvasAspect = width / height;
    const drawWidth = Math.max(1, Math.round(videoAspect > canvasAspect ? width : height * videoAspect));
    const drawHeight = Math.max(1, Math.round(videoAspect > canvasAspect ? width / videoAspect : height));

    if (
      !this.decodeCanvas ||
      this.decodeCanvas.width !== drawWidth ||
      this.decodeCanvas.height !== drawHeight
    ) {
      this.decodeCanvas = new OffscreenCanvas(drawWidth, drawHeight);
      this.decodeCtx = this.decodeCanvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    }
    const ctx = this.decodeCtx!;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(video, 0, 0, drawWidth, drawHeight);

    return createImageBitmap(this.decodeCanvas);
  }

  /**
   * Decode one frame of media whose transparency is packed into its pixels,
   * returning it unpacked and genuinely transparent.
   *
   * Decoded through a video element at the file's own resolution rather than
   * through the usual path, because the usual path letterboxes the frame into the
   * project canvas first — which resamples across the seam between the colour and
   * its matte, and there is no recovering the alpha from that.
   */
  private async decodePackedAlphaFrame(
    mediaId: string,
    blob: Blob,
    time: number,
  ): Promise<ImageBitmap | null> {
    const video = await this.seekVideoElement(mediaId, blob, time);
    if (!video) return null;

    const packedWidth = video.videoWidth;
    const packedHeight = video.videoHeight;
    if (!looksPacked(packedWidth, packedHeight)) {
      console.warn(
        `[VideoEngine] Media ${mediaId} is flagged as ${ALPHA_MATTE_PACKING} but decodes ` +
          `${packedWidth}x${packedHeight}, which cannot be packed — drawing it opaque instead`,
      );
      return null;
    }
    const { width, height } = unpackedMatteSize(packedWidth, packedHeight);

    // A separate canvas from `decodeCanvas`: this one is sized to the source, not
    // to the project, and resizing it per frame would throw away the allocation
    // the ordinary decode path is reusing.
    if (
      !this.packedDecodeCanvas ||
      this.packedDecodeCanvas.width !== packedWidth ||
      this.packedDecodeCanvas.height !== packedHeight
    ) {
      this.packedDecodeCanvas = new OffscreenCanvas(packedWidth, packedHeight);
      this.packedDecodeCtx = this.packedDecodeCanvas.getContext("2d", {
        willReadFrequently: true,
      }) as OffscreenCanvasRenderingContext2D;
    }
    const ctx = this.packedDecodeCtx;
    if (!ctx) return null;

    // No smoothing and no scaling: one source pixel to one canvas pixel, or the
    // matte blurs into the colour along the seam.
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, packedWidth, packedHeight);
    ctx.drawImage(video, 0, 0);
    const packed = ctx.getImageData(0, 0, packedWidth, packedHeight);
    const straight = new ImageData(width, height);
    straight.data.set(unpackAlphaMatte(packed.data, width, height));
    return createImageBitmap(straight);
  }

  /**
   * Park a cached video element on `time`, or return null if it will not get
   * there. Shared by every video-element decode so they agree on what counts as a
   * completed seek — a stale frame silently shipped is the bug this guards.
   */
  private async seekVideoElement(
    mediaId: string,
    blob: Blob,
    time: number,
  ): Promise<HTMLVideoElement | null> {
    let cached = this.videoElementCache.get(mediaId);

    if (!cached) {
      const url = URL.createObjectURL(blob);
      const video = document.createElement("video");
      video.src = url;
      video.muted = true;
      video.playsInline = true;
      video.preload = "auto";

      await new Promise<void>((resolve, reject) => {
        video.onloadedmetadata = () => resolve();
        video.onerror = () => reject(new Error("Video load failed"));
        setTimeout(() => reject(new Error("Video load timeout")), 25_000);
      });

      cached = { video, url };
      this.videoElementCache.set(mediaId, cached);
    }

    const { video } = cached;

    // Wait for the seek to the requested time to actually complete. Seeking deep
    // into a long source (e.g. a clip ~1h into a 2h video) can take well over a
    // second on the first frame, so allow a generous window. Critically, we only
    // proceed once the `seeked` event has fired AND the element has decoded frame
    // data at (approximately) the target time — otherwise we'd draw a stale or
    // blank frame and silently ship black video.
    //
    // The `seeked` listener is registered BEFORE assigning `currentTime` so a
    // fast seek can't fire (and be missed) before we're listening.
    const SEEK_TIMEOUT_MS = 15_000;
    const SEEK_TOLERANCE_S = 0.1; // ~3 frames @ 30fps
    const seekCompleted = await new Promise<boolean>((resolve) => {
      let resolved = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (ok: boolean) => {
        if (resolved) return;
        resolved = true;
        video.removeEventListener("seeked", onSeeked);
        if (timer) clearTimeout(timer);
        resolve(ok);
      };
      const onSeeked = () => finish(true);
      video.addEventListener("seeked", onSeeked);
      // Already parked at (near) the target with frame data — no seek needed.
      if (video.readyState >= 2 && Math.abs(video.currentTime - time) < 0.05) {
        finish(true);
        return;
      }
      timer = setTimeout(() => finish(false), SEEK_TIMEOUT_MS);
      // Kick off the seek now that the listener is registered.
      video.currentTime = time;
    });

    // Treat as a failure (return null, never draw) if the seek timed out, the
    // element still has no decoded frame data, OR it landed at the wrong time.
    // The last case is the silent-black bug: `seeked` can fire with a stale
    // currentTime, which previously drew a black/stale frame that counted as a
    // successful decode. The caller treats a null decode as a tracked failure.
    if (
      !seekCompleted ||
      video.readyState < 2 ||
      Math.abs(video.currentTime - time) > SEEK_TOLERANCE_S
    ) {
      console.warn(
        `[VideoEngine] Video-element seek to ${time.toFixed(2)}s did not complete ` +
          `(readyState=${video.readyState}, currentTime=${video.currentTime.toFixed(2)}s, ` +
          `completed=${seekCompleted}) — returning null frame`,
      );
      return null;
    }

    return video;
  }

  /**
   * Clear the video element cache, releasing resources.
   */
  clearVideoElementCache(): void {
    for (const [, cached] of this.videoElementCache) {
      cached.video.pause();
      cached.video.removeAttribute("src");
      cached.video.load();
      URL.revokeObjectURL(cached.url);
    }
    this.videoElementCache.clear();
  }

  private ensureInitialized(): void {
    if (!this.initialized || !this.mediabunny) {
      throw new Error("VideoEngine not initialized. Call initialize() first.");
    }
  }

  /**
   * Renders a single video frame at a specific time with all overlays.
   * Combines video tracks, text clips, shape graphics, and subtitles.
   * Uses GPU acceleration if available, otherwise falls back to CPU rendering.
   * Renders tracks using painter's algorithm: higher index tracks render first (appear behind),
   * lower index tracks render last (appear on top).
   *
   * @param project - The project containing timeline and media
   * @param time - Time in seconds to render at
   * @param targetWidth - Optional canvas width (defaults to project settings)
   * @param targetHeight - Optional canvas height (defaults to project settings)
   * @returns Rendered frame with ImageBitmap and metadata
   */
  /**
   * Run background removal on a decoded frame, or return null when the clip
   * has none enabled. Failures return null so a frame still renders — an
   * un-keyed frame is a far better outcome than a hole in the export.
   *
   * The engine is initialized lazily here because the export path has no
   * editor to have done it: preview initialized it from the inspector panel,
   * which is exactly why this only ever worked in preview.
   */
  private async applyBackgroundRemoval(
    clipId: string,
    bitmap: ImageBitmap,
  ): Promise<ImageBitmap | null> {
    try {
      // `initializeBackgroundRemovalEngine` is get-or-create; the plain getter
      // returns null until something constructs the singleton, and in the
      // export path nothing has.
      const engine = initializeBackgroundRemovalEngine();
      if (!engine.getSettings(clipId).enabled) return null;
      if (!engine.isInitialized()) await engine.initialize();

      const result = await engine.processFrame(
        clipId,
        bitmap,
        bitmap.width,
        bitmap.height,
      );
      if (result && result.width > 0 && result.height > 0) return result;
    } catch (error) {
      console.warn(
        `[video-engine] Background removal failed for clip ${clipId}:`,
        error,
      );
    }
    return null;
  }

  /**
   * Apply a clip's colour grade, or return null when it has none.
   *
   * The grade comes from the shared core store rather than the UI's effects
   * bridge — that bridge is unreachable from here, which is exactly why grading
   * was preview-only.
   */
  private async applyColorGrading(
    clipId: string,
    bitmap: ImageBitmap,
  ): Promise<ImageBitmap | null> {
    const settings = getColorGradingSettings(clipId);
    if (!hasAnyGrade(settings)) return null;

    try {
      if (!this.colorGradingEngine) {
        this.colorGradingEngine = new ColorGradingEngine(
          bitmap.width,
          bitmap.height,
        );
        this.colorGradingEngine.initialize();
      } else {
        // Clips can differ in resolution; the engine returns its own canvas, so
        // a mismatch would rescale the frame.
        this.colorGradingEngine.resize(bitmap.width, bitmap.height);
      }

      const result = await applyColorGrading(
        this.colorGradingEngine,
        bitmap,
        settings,
      );
      if (result.image.width > 0 && result.image.height > 0) return result.image;
    } catch (error) {
      console.warn(
        `[video-engine] Colour grading failed for clip ${clipId}:`,
        error,
      );
      // Drop the engine so a transient GL failure doesn't poison every later frame.
      this.colorGradingEngine = null;
    }
    return null;
  }

  private foldRotate3D(
    t: Transform,
    layer?: { width: number; height: number },
  ): Transform {
    return fold3DTransform(t, layer);
  }

  /**
   * The cross-clip transition covering `time` on this track, if any.
   *
   * A transition straddles the cut: it runs from half its duration before the end
   * of the outgoing clip to half its duration after. Read from `track.transitions`
   * — the project — rather than from the editor's transition bridge, because the
   * export has no editor and that is exactly why transitions used to appear in the
   * preview and then vanish from the render.
   */
  private findActiveTransition(
    track: Track,
    time: number,
  ): { transition: Transition; clipA: Clip; clipB: Clip } | null {
    for (const transition of track.transitions ?? []) {
      const clipA = track.clips.find((c) => c.id === transition.clipAId);
      const clipB = track.clips.find((c) => c.id === transition.clipBId);
      if (!clipA || !clipB) continue;
      const start = clipA.startTime + clipA.duration - transition.duration / 2;
      if (time >= start && time <= start + transition.duration) {
        return { transition, clipA, clipB };
      }
    }
    return null;
  }

  /**
   * Decode one clip's frame for a transition, at a wall-clock time that is
   * usually outside the clip.
   *
   * Half the transition sits past the outgoing clip's end and half before the
   * incoming clip's start, so each needs footage it does not have on the timeline.
   * With no source handles to draw on, the source time is clamped into the clip,
   * which holds that clip's first or last frame for its half of the blend. That is
   * what the editor preview shows, and matching it matters more than being clever.
   */
  private async decodeTransitionFrame(
    clip: Clip,
    project: Project,
    time: number,
    width: number,
    height: number,
  ): Promise<ImageBitmap | null> {
    const mediaItem = project.mediaLibrary.items.find(
      (m) => m.id === clip.mediaId,
    );
    if (!mediaItem?.blob) return null;

    const clamped = Math.min(
      Math.max(time, clip.startTime),
      clip.startTime + clip.duration,
    );
    const info = this.createClipRenderInfo(clip, clamped);

    if (mediaItem.type === "image") {
      try {
        return await createImageBitmap(mediaItem.blob);
      } catch {
        return null;
      }
    }
    if (this.exportDecodeMode === "cpu") {
      return this.decodeFrameWithVideoElement(
        mediaItem.id,
        mediaItem.blob,
        info.sourceTime,
        width,
        height,
      );
    }
    return (
      (await this.decodeFrameWithMediaBunny(
        mediaItem.blob,
        info.sourceTime,
        width,
        height,
        clip.mediaId,
      )) ??
      (await this.decodeFrameWithVideoElement(
        mediaItem.id,
        mediaItem.blob,
        info.sourceTime,
        width,
        height,
      ))
    );
  }

  /**
   * Blend the two clips of an active transition into one frame, or return null
   * when either side cannot be decoded (the caller then renders the track
   * normally, which is a hard cut — the same thing the editor falls back to).
   */
  private async renderTransitionFrame(
    pair: { transition: Transition; clipA: Clip; clipB: Clip },
    track: Track,
    project: Project,
    time: number,
    width: number,
    height: number,
  ): Promise<ImageBitmap | null> {
    const { transition, clipA, clipB } = pair;
    const [outgoing, incoming] = await Promise.all([
      this.decodeTransitionFrame(clipA, project, time, width, height),
      this.decodeTransitionFrame(clipB, project, time, width, height),
    ]);
    if (!outgoing || !incoming) return null;
    // One after the other: the effects engine is created lazily and shared.
    // Each side is then placed on a canvas-sized layer with its own fit and
    // transform, as normal playback draws it: the transition engine stretches
    // its inputs over the whole canvas, so handing it the bare decodes blew a
    // contained vertical clip up to full frame for the length of the blend.
    const outgoingLook = await this.placeTransitionSide(
      clipA,
      outgoing,
      track,
      project,
      time,
      width,
      height,
    );
    const incomingLook = await this.placeTransitionSide(
      clipB,
      incoming,
      track,
      project,
      time,
      width,
      height,
    );

    if (!this.transitionEngine) {
      this.transitionEngine = createTransitionEngine(width, height);
    } else {
      this.transitionEngine.resize(width, height);
    }

    const start = clipA.startTime + clipA.duration - transition.duration / 2;
    const progress =
      transition.duration > 0
        ? Math.min(1, Math.max(0, (time - start) / transition.duration))
        : 1;
    try {
      const result = await this.transitionEngine.renderTransition(
        outgoingLook,
        incomingLook,
        transition,
        progress,
      );
      if (result?.frame && result.frame.width > 0) {
        if (result.frame !== outgoingLook) outgoingLook.close();
        if (result.frame !== incomingLook) incomingLook.close();
        return result.frame;
      }
    } catch (error) {
      console.warn(
        `[video-engine] Transition ${transition.id} failed to render:`,
        error,
      );
    }
    // A failed blend is still a frame: show whichever side the playhead is nearer.
    return progress < 0.5 ? outgoingLook : incomingLook;
  }

  /**
   * One side of a transition: the decoded frame with its look applied, drawn
   * onto a transparent canvas-sized layer at the clip's own fit and transform
   * (keyframes and emphasis read at the time clamped into the clip, the same
   * clamp the decode uses). Closes `decoded`.
   */
  private async placeTransitionSide(
    clip: Clip,
    decoded: ImageBitmap,
    track: Track,
    project: Project,
    time: number,
    width: number,
    height: number,
  ): Promise<ImageBitmap> {
    const look = await this.processClipBitmap(clip, decoded, width, height);
    const clamped = Math.min(
      Math.max(time, clip.startTime),
      clip.startTime + clip.duration,
    );
    const mediaItem = project.mediaLibrary.items.find(
      (m) => m.id === clip.mediaId,
    );
    const layer = new OffscreenCanvas(width, height);
    const layerCtx = layer.getContext("2d") as OffscreenCanvasRenderingContext2D;
    this.drawClipFrame(layerCtx, {
      clip,
      trackType: track.type,
      mediaItem,
      frame: look,
      baseTransform: this.createClipRenderInfo(clip, clamped).transform,
      time: clamped,
      width,
      height,
      settings: project.settings,
      // The blended layer is composited as one picture; a blend mode inside
      // an otherwise empty layer would only darken or drop the clip.
      blend: false,
    });
    if (look !== decoded) look.close();
    decoded.close();
    return createImageBitmap(layer);
  }

  /**
   * A decoded frame of `clip` with its look applied: background removal, the
   * effect chain, then colour grading — the preview's order in
   * `applyEffectsToFrame`. Shared by the normal draw and the transition blend,
   * which used to blend raw decodes, so a blurred end card showed sharp (with
   * whatever the footage had burned in) for the half of the transition it was in.
   * Returns `bitmap` itself when nothing applies.
   */
  private async processClipBitmap(
    clip: Clip,
    bitmap: ImageBitmap,
    width: number,
    height: number,
  ): Promise<ImageBitmap> {
    // Background removal runs before the effect chain, matching the
    // preview's order in `applyEffectsToFrame`. It used to run in
    // preview only, so a keyed-out background reappeared in the export.
    let sourceBitmap = bitmap;
    const bgRemoved = await this.applyBackgroundRemoval(clip.id, bitmap);
    if (bgRemoved) sourceBitmap = bgRemoved;

    let processedBitmap = sourceBitmap;
    if (clip.effects && clip.effects.length > 0) {
      try {
        if (!this.effectsEngine) {
          // CPU only: `applyEffects` draws every chain on a 2D canvas, so the
          // WebGL2 context and shaders a GPU engine builds were never used. In
          // a busy editor tab that setup can fail (WebGL contexts run out),
          // and the failure dropped every clip's effects from the frame.
          this.effectsEngine = new VideoEffectsEngine({
            width,
            height,
            useGPU: false,
            preferWebGPU: false,
          });
          const initPromise = this.effectsEngine.initialize();
          const timeoutPromise = new Promise<boolean>((_, reject) =>
            setTimeout(() => reject(new Error("Effects init timeout")), 5000)
          );
          await Promise.race([initPromise, timeoutPromise]);
        }
        const effectsResult = await this.effectsEngine.applyEffects(
          sourceBitmap,
          clip.effects,
        );
        processedBitmap = effectsResult.image;
      } catch (error) {
        console.warn(
          `Failed to apply effects to clip ${clip.id}:`,
          error,
        );
        this.effectsEngine = null;
      }
    }

    // Colour grading after the effect chain, matching the preview's order
    // in `applyEffectsToFrame`. This ran in preview only, so a graded look
    // — wheels, curves, a LUT, HSL — was simply absent from the render.
    const graded = await this.applyColorGrading(
      clip.id,
      processedBitmap,
    );
    if (graded) {
      if (processedBitmap !== sourceBitmap) processedBitmap.close();
      processedBitmap = graded;
    }
    return processedBitmap;
  }

  /** Blend opacity is stored 0..100 (percent); undefined means fully opaque. */
  private blendAlpha(blendOpacity: number | undefined): number {
    if (typeof blendOpacity !== "number") return 1;
    return Math.max(0, Math.min(1, blendOpacity / 100));
  }

  /**
   * Overlay a pre-rendered layer canvas (text/graphics) onto the composite with
   * its blend mode + blend opacity applied. Text/graphics engines bake their
   * own transform.opacity into the layer canvas, so blendOpacity multiplies on
   * top of that (matching the preview, where it's a separate material.opacity).
   */
  private drawLayerCanvasWithBlend(
    ctx: OffscreenCanvasRenderingContext2D,
    layerCanvas: OffscreenCanvas | HTMLCanvasElement,
    blendMode: BlendMode | undefined,
    blendOpacity: number | undefined,
  ): void {
    ctx.save();
    if (blendMode && blendMode !== "normal") {
      ctx.globalCompositeOperation = this.getCanvasBlendMode(blendMode);
    }
    const alpha = this.blendAlpha(blendOpacity);
    if (alpha !== 1) ctx.globalAlpha = alpha;
    ctx.drawImage(layerCanvas as HTMLCanvasElement, 0, 0);
    ctx.restore();
  }

  async renderFrame(
    project: Project,
    time: number,
    targetWidth?: number,
    targetHeight?: number,
  ): Promise<RenderedFrame> {
    this.ensureInitialized();

    const { timeline, mediaLibrary, settings } = project;
    const width = targetWidth ?? settings.width;
    const height = targetHeight ?? settings.height;

    const scaleX = width / settings.width;
    const scaleY = height / settings.height;
    /** Uniform scale factor for pixel-based properties (font sizes, stroke widths, etc.) */
    const renderScale = Math.min(scaleX, scaleY);

    const activeTextClips = this.getActiveTextClips(timeline, time);
    const activeShapeClips = this.getActiveShapeClips(timeline, time);
    const activeSVGClips = this.getActiveSVGClips(timeline, time);
    const activeStickerClips = this.getActiveStickerClips(timeline, time);
    const activeLottieClips = this.getActiveLottieClips(timeline, time);
    const activePluginClips = this.getActivePluginClips(timeline, time);
    const pluginEnv: ClipRenderEnv = {
      frameWidth: width,
      frameHeight: height,
      mode: "export",
    };
    const activeSubtitles = this.getActiveSubtitles(timeline, time);


    const allRenderableTracks = timeline.tracks
      .map((track, idx) => ({ track, originalIndex: idx }))
      .filter(
        ({ track }) =>
          (track.type === "video" ||
            isImageTrackType(track.type) ||
            track.type === "text" ||
            track.type === "graphics" ||
            track.type === "presenter" ||
            track.type === "scene3d") &&
          !track.hidden,
      )
      // A backdrop sits behind every other layer whatever its index; tracks
      // are otherwise drawn highest-index-first, so index 0 is the FRONT.
      // Nothing re-pins the backdrop on insert, so the order is enforced in
      // the comparator, which the editor's preview shares.
      .sort((a, b) =>
        compareTrackPaintOrder(
          { type: a.track.type, index: a.originalIndex },
          { type: b.track.type, index: b.originalIndex },
        ),
      );

    if (
      !this.compositeCanvas ||
      this.compositeCanvas.width !== width ||
      this.compositeCanvas.height !== height
    ) {
      this.compositeCanvas = new OffscreenCanvas(width, height);
      this.compositeCtx = this.compositeCanvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
    }
    const canvas = this.compositeCanvas;
    const ctx = this.compositeCtx!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, width, height);

    for (const { track } of allRenderableTracks) {
      if (track.type === "video" || isImageTrackType(track.type) || track.type === "presenter") {
        // A cut covered by a transition renders as one blended frame for the whole
        // track, the way the editor preview does it, instead of as the two clips
        // drawn independently — which is a hard cut with extra steps.
        const pair = this.findActiveTransition(track, time);
        if (pair) {
          const blended = await this.renderTransitionFrame(
            pair,
            track,
            project,
            time,
            width,
            height,
          );
          if (blended) {
            ctx.drawImage(blended, 0, 0, width, height);
            blended.close();
            continue;
          }
        }

        const clips = this.getClipsAtTime(track, time);
        for (const clip of clips) {
          const clipInfo = this.createClipRenderInfo(clip, time);
          const mediaItem = mediaLibrary.items.find(
            (m) => m.id === clipInfo.mediaId,
          );
          if (!mediaItem?.blob) continue;

          let bitmap: ImageBitmap | null = null;
          let bitmapFromCache = false;

          if (mediaItem.type === "image") {
            try {
              if (isAnimatedGif(mediaItem.blob)) {
                let gifCache = this.gifFrameCache.get(mediaItem.id);
                if (!gifCache) {
                  const newCache = await createGifFrameCache(mediaItem.blob);
                  if (newCache) {
                    this.gifFrameCache.set(mediaItem.id, newCache);
                    gifCache = newCache;
                  }
                }
                if (gifCache && gifCache.frames.length > 0) {
                  const clipLocalTime = time - clip.startTime;
                  const frameIndex = getGifFrameAtTime(
                    gifCache,
                    clipLocalTime * 1000,
                  );
                  bitmap = gifCache.frames[frameIndex];
                  bitmapFromCache = true;
                } else {
                  bitmap = await createImageBitmap(mediaItem.blob);
                }
              } else {
                const cached = this.staticImageCache.get(mediaItem.id);
                if (cached) {
                  bitmap = cached;
                  bitmapFromCache = true;
                } else {
                  bitmap = await createImageBitmap(mediaItem.blob);
                  this.staticImageCache.set(mediaItem.id, bitmap);
                  bitmapFromCache = true;
                }
              }
            } catch (error) {
              console.warn(
                `Failed to create ImageBitmap for image ${mediaItem.id}:`,
                error,
              );
            }
          } else if (mediaItem.alphaPacking === ALPHA_MATTE_PACKING) {
            // Transparency packed into the pixels — has to be unpacked before it
            // can be composited, whatever the decode mode. Falling through to the
            // ordinary path on failure draws it opaque, which at least shows the
            // presenter rather than nothing.
            bitmap = await this.decodePackedAlphaFrame(
              mediaItem.id,
              mediaItem.blob,
              clipInfo.sourceTime,
            );
            if (!bitmap) {
              bitmap = await this.decodeFrameWithVideoElement(
                mediaItem.id,
                mediaItem.blob,
                clipInfo.sourceTime,
                width,
                height,
              );
            }
          } else if (this.exportDecodeMode === "cpu") {
            // CPU mode: decode via HTMLVideoElement only — no WebCodecs/GPU-process
            // decoder. Resilient on machines where the GPU device keeps dying.
            bitmap = await this.decodeFrameWithVideoElement(
              mediaItem.id,
              mediaItem.blob,
              clipInfo.sourceTime,
              width,
              height,
            );
          } else {
            bitmap = await this.decodeFrameWithMediaBunny(
              mediaItem.blob,
              clipInfo.sourceTime,
              width,
              height,
              clipInfo.mediaId,
            );
            if (!bitmap) {
              bitmap = await this.decodeFrameWithVideoElement(
                mediaItem.id,
                mediaItem.blob,
                clipInfo.sourceTime,
                width,
                height,
              );
            }
          }

          // Track video (not image) decode health during export so the caller
          // can detect a dead GPU decoder that silently yields black frames.
          if (this.trackExportDecodes && mediaItem.type !== "image") {
            this.videoDecodeAttempts++;
            if (!bitmap) this.videoDecodeFailures++;
          }

          if (bitmap) {
            const processedBitmap = await this.processClipBitmap(
              clip,
              bitmap,
              width,
              height,
            );

            this.drawClipFrame(ctx, {
              clip,
              trackType: track.type,
              mediaItem,
              frame: processedBitmap,
              baseTransform: clipInfo.transform,
              time,
              width,
              height,
              settings,
              blend: true,
            });

            if (processedBitmap !== bitmap) {
              processedBitmap.close();
            }
            if (!bitmapFromCache) {
              bitmap.close();
            }
          }
        }
      } else if (track.type === "graphics") {
        const trackShapeClips = activeShapeClips.filter(
          (sc) => sc.trackId === track.id,
        );
        for (const shapeClip of trackShapeClips) {
          await this.renderShapeClipToCanvasCtx(
            ctx,
            shapeClip,
            time,
            width,
            height,
            renderScale,
          );
        }

        const trackSVGClips = activeSVGClips.filter(
          (sc) => sc.trackId === track.id,
        );
        for (const svgClip of trackSVGClips) {
          await this.renderSVGClipToCanvasCtx(
            ctx,
            svgClip,
            time,
            width,
            height,
            renderScale,
          );
        }

        const trackStickerClips = activeStickerClips.filter(
          (sc) => sc.trackId === track.id,
        );
        for (const stickerClip of trackStickerClips) {
          await this.renderStickerClipToCanvasCtx(
            ctx,
            stickerClip,
            time,
            width,
            height,
            renderScale,
          );
        }
        const trackLottieClips = activeLottieClips.filter(
          (lc) => lc.trackId === track.id,
        );
        for (const lottieClip of trackLottieClips) {
          await this.renderLottieClipToCanvasCtx(ctx, lottieClip, time, width, height);
        }
        for (const pluginClip of activePluginClips) {
          if (pluginClip.trackId !== track.id) continue;
          await this.renderPluginClipToCanvasCtx(ctx, pluginClip, time, width, height, pluginEnv);
        }
      } else if (track.type === "text") {
        const trackTextClips = activeTextClips.filter(
          (tc) => tc.trackId === track.id,
        );
        for (const textClip of trackTextClips) {
          this.renderTextClipToCanvasCtx(ctx, textClip, time, width, height, renderScale);
        }
      } else if (track.type === "scene3d") {
        for (const sceneClip of sceneEngine.getSceneClipsForTrack(track.id)) {
          if (time < sceneClip.startTime) continue;
          if (time >= sceneClip.startTime + sceneClip.duration) continue;
          await this.renderSceneClipToCanvasCtx(
            ctx,
            sceneClip,
            timeline,
            time,
            width,
            height,
          );
        }
      }
    }

    // Adjustment layers grade everything composited beneath them, so they run
    // after the track loop and before overlays that shouldn't be graded.
    await this.applyAdjustmentLayers(ctx, canvas, time, width, height);

    this.renderParticlesToContext(ctx, time, width, height);

    for (const subtitle of activeSubtitles) {
      this.renderSubtitleToCanvasCtx(ctx, subtitle, width, height, time, renderScale);
    }

    const imageBitmap = await createImageBitmap(canvas);

    return {
      image: imageBitmap,
      timestamp: time,
      width,
      height,
    };
  }

  /**
   * The transform a media clip draws with at `time`: its keyframed transform
   * (`baseTransform`) with the emphasis animation folded in.
   */
  private clipFinalTransform(
    clip: Clip,
    baseTransform: Transform,
    time: number,
    settings: { width: number; height: number },
  ): Transform {
    if (
      !clip.emphasisAnimation ||
      (clip.emphasisAnimation as EmphasisAnimation).type === "none"
    ) {
      return baseTransform;
    }
    const emphasisState = this.applyEmphasisAnimation(
      clip.emphasisAnimation as EmphasisAnimation,
      time - clip.startTime,
    );
    return {
      ...baseTransform,
      opacity: baseTransform.opacity * emphasisState.opacity,
      scale: {
        x: baseTransform.scale.x * emphasisState.scale * emphasisState.scaleX,
        y: baseTransform.scale.y * emphasisState.scale * emphasisState.scaleY,
      },
      position: {
        x: baseTransform.position.x + emphasisState.offsetX * settings.width,
        y: baseTransform.position.y + emphasisState.offsetY * settings.height,
      },
      rotation: baseTransform.rotation + emphasisState.rotation,
    };
  }

  /**
   * Draw one media clip's (already processed) frame onto a canvas-sized
   * context with its transform, fit, masks and — when `blend` — its blend
   * mode. Shared by the normal track draw and the transition blend, which used
   * to hand the transition the bare decodes so both sides were stretched over
   * the whole canvas instead of sitting where the clip does.
   */
  private drawClipFrame(
    ctx: OffscreenCanvasRenderingContext2D,
    args: {
      clip: Clip;
      trackType: Track["type"];
      mediaItem: MediaItem | undefined;
      frame: ImageBitmap;
      baseTransform: Transform;
      time: number;
      width: number;
      height: number;
      settings: { width: number; height: number };
      blend: boolean;
    },
  ): void {
    const { clip, mediaItem, frame, time, width, height, settings } = args;
    const scaleX = width / settings.width;
    const scaleY = height / settings.height;
    const finalTransform = this.clipFinalTransform(
      clip,
      args.baseTransform,
      time,
      settings,
    );

    // `position` is in canvas pixels, so it has to be restated in the
    // output's pixels. `scale` must not be: it is a pure multiplier on
    // a fit that already uses the output canvas size, so scaling it here
    // applied the size ratio twice and zoomed every media clip by that
    // ratio — invisible at 1:1, a 2x zoom that pushes content off-canvas
    // when a 1080p project is exported at 4K. The preview passes the raw
    // transform to `drawFrameWithTransform`, which is the behaviour this
    // has to match.
    const scaledTransform: Transform = {
      ...finalTransform,
      position: {
        x: finalTransform.position.x * scaleX,
        y: finalTransform.position.y * scaleY,
      },
    };

    // Fold 3D rotation and perspective into the 2D transform, and apply
    // per-clip blend mode + blend opacity so exported frames match the
    // editor preview. The frame's own size is what perspective scales
    // against: a rotated 4K plate brings its near edge much further
    // forward than a thumbnail does.
    const drawTransform = this.foldRotate3D(scaledTransform, {
      width: frame.width,
      height: frame.height,
    });
    const clipBlendMode = (clip as { blendMode?: BlendMode }).blendMode;
    const effectiveOpacity =
      finalTransform.opacity *
      this.blendAlpha((clip as { blendOpacity?: number }).blendOpacity);

    // Footage on a video track honours its own fit (cover fills the frame);
    // everything else contains, as it always has.
    const canvasFit = clipHonorsCanvasFit(args.trackType, mediaItem?.type)
      ? normalizeCanvasFit(drawTransform.fitMode)
      : "contain";
    const meta = mediaItem?.metadata;
    const nativeSize =
      meta && meta.width > 0 && meta.height > 0
        ? { width: meta.width * scaleX, height: meta.height * scaleY }
        : undefined;

    ctx.save();
    if (args.blend && clipBlendMode && clipBlendMode !== "normal") {
      ctx.globalCompositeOperation = this.getCanvasBlendMode(clipBlendMode);
    }
    // Masks are canvas-space, so they apply to the transformed clip
    // rather than the decoded frame. Isolation only happens when this
    // clip actually has masks; otherwise this draws straight through.
    drawClipWithMasks(
      ctx,
      {
        maskEngine: this.maskEngine,
        clipId: clip.id,
        canvasWidth: width,
        canvasHeight: height,
        time,
      },
      (drawCtx) => {
        this.drawFrameToContext(
          drawCtx as OffscreenCanvasRenderingContext2D,
          frame,
          drawTransform,
          effectiveOpacity,
          width,
          height,
          settings.width,
          settings.height,
          drawTransform.cropFillMode,
          canvasFit,
          nativeSize,
        );
      },
    );
    ctx.restore();
  }

  private drawFrameToContext(
    ctx: OffscreenCanvasRenderingContext2D,
    frame: ImageBitmap,
    transform: Transform,
    opacity: number,
    canvasWidth: number,
    canvasHeight: number,
    drawWidth?: number,
    drawHeight?: number,
    expandedFillMode?: "blur" | "black",
    canvasFit: CanvasFit = "contain",
    nativeSize?: { width: number; height: number },
  ): void {
    ctx.save();
    ctx.globalAlpha = opacity;

    // A crop with a fit box is the part of the picture fitted into the box
    // (below); alone it fills the canvas.
    if (transform.crop && !transform.fitBox) {
      // ── CROP PATH ──────────────────────────────────────────────────
      const sx = transform.crop.x * frame.width;
      const sy = transform.crop.y * frame.height;
      const sWidth = transform.crop.width * frame.width;
      const sHeight = transform.crop.height * frame.height;

      // Check if this is an expanded crop (aspect ratio differs from canvas)
      // An expanded crop happens when text-aware reframing widens the crop
      // beyond the target aspect ratio.
      const cropAR = sWidth / sHeight;
      const canvasAR = canvasWidth / canvasHeight;
      const isExpanded = Math.abs(cropAR - canvasAR) > 0.02;

      if (isExpanded) {
        // ── EXPANDED CROP: blur/black fill + sharp content centered ──
        const fillMode = expandedFillMode ?? "blur";

        if (fillMode === "blur") {
          // Draw blurred background filling the entire canvas
          ctx.filter = "blur(20px)";
          ctx.drawImage(
            frame,
            sx, sy, sWidth, sHeight,
            -20, -20, canvasWidth + 40, canvasHeight + 40, // overscan to avoid blur edge artifacts
          );
          ctx.filter = "none";
        }
        // else: "black" — the canvas is already cleared to black by renderFrame

        // Draw sharp content, fit within canvas preserving the crop's AR
        let dw: number, dh: number, dx: number, dy: number;
        if (cropAR > canvasAR) {
          // Crop is wider than canvas → fit by width, bars top/bottom
          dw = canvasWidth;
          dh = canvasWidth / cropAR;
          dx = 0;
          dy = (canvasHeight - dh) / 2;
        } else {
          // Crop is taller → fit by height, bars left/right
          dh = canvasHeight;
          dw = canvasHeight * cropAR;
          dx = (canvasWidth - dw) / 2;
          dy = 0;
        }
        ctx.drawImage(frame, sx, sy, sWidth, sHeight, dx, dy, dw, dh);
      } else {
        // ── STANDARD CROP: fill entire canvas ──
        ctx.drawImage(
          frame,
          sx, sy, sWidth, sHeight,
          0, 0, canvasWidth, canvasHeight,
        );
      }
    } else {
      // ── NON-CROP PATH ──────────────────────────────────────────────
      // Contain-fit the source within the canvas, preserving its aspect
      // ratio (letterbox/pillarbox). transform.scale is a pure multiplier.
      //
      // IMPORTANT: This must match the editor preview renderer
      // (drawFrameWithTransform in canvas-renderers.ts). Previously this
      // path stretched the frame to the canvas dimensions and relied on a
      // precisely-computed non-uniform transform.scale to "undo" the
      // distortion. That diverged from the preview (which contain-fits),
      // so any normal/uniform transform exported stretched while the
      // preview looked correct. Contain-fitting here keeps export == preview.

      // ── Background fill (for zoomed-out layouts with letterbox/pillarbox) ──
      if (transform.backgroundFill && transform.backgroundFill !== "black") {
        ctx.save();
        if (transform.backgroundFill === "blur") {
          // Draw blurred, stretched version of the frame filling the entire canvas
          ctx.filter = "blur(20px)";
          ctx.drawImage(
            frame,
            0, 0, frame.width, frame.height,
            -20, -20, canvasWidth + 40, canvasHeight + 40, // overscan for blur edges
          );
          ctx.filter = "none";
        } else if (transform.backgroundFill === "color" && transform.backgroundFillColor) {
          ctx.fillStyle = transform.backgroundFillColor;
          ctx.fillRect(0, 0, canvasWidth, canvasHeight);
        }
        ctx.restore();
      }

      const centerX = canvasWidth / 2;
      const centerY = canvasHeight / 2;

      if (transform.fitBox) {
        // A placed picture: fitted into its box and clipped to it, then moved
        // and scaled from there. The preview draws the same way.
        const kept = croppedSourceRect(transform.crop, { width: frame.width, height: frame.height });
        const placed = fitBoxPlacement(
          transform.fitBox,
          transform.fitMode,
          { width: kept.sw, height: kept.sh },
          { width: canvasWidth, height: canvasHeight },
        );
        ctx.translate(
          placed.box.x + placed.box.w / 2 + transform.position.x,
          placed.box.y + placed.box.h / 2 + transform.position.y,
        );
        ctx.rotate((transform.rotation * Math.PI) / 180);
        ctx.beginPath();
        ctx.rect(-placed.box.w / 2, -placed.box.h / 2, placed.box.w, placed.box.h);
        ctx.clip();
        ctx.scale(transform.scale.x, transform.scale.y);
        ctx.drawImage(
          frame,
          kept.sx,
          kept.sy,
          kept.sw,
          kept.sh,
          -placed.drawW * transform.anchor.x,
          -placed.drawH * transform.anchor.y,
          placed.drawW,
          placed.drawH,
        );
        ctx.restore();
        return;
      }

      ctx.translate(
        centerX + transform.position.x,
        centerY + transform.position.y,
      );

      ctx.rotate((transform.rotation * Math.PI) / 180);
      ctx.scale(transform.scale.x, transform.scale.y);

      // Fit to the canvas, contained unless the caller passes the clip's own
      // fit (footage honours `cover` etc.). The frame's pixel dimensions
      // already preserve the source aspect (the decoder emits frames at the
      // source aspect). `canvasFitSize` is the preview's sizing too.
      const { drawW: fitWidth, drawH: fitHeight } = canvasFitSize(
        canvasFit,
        { width: frame.width, height: frame.height },
        { width: canvasWidth, height: canvasHeight },
        nativeSize,
      );

      const drawX = -fitWidth * transform.anchor.x;
      const drawY = -fitHeight * transform.anchor.y;
      ctx.drawImage(frame, drawX, drawY, fitWidth, fitHeight);
    }

    ctx.restore();
  }

  private getActiveTextClips(timeline: Timeline, time: number): TextClip[] {
    const allTextClips = titleEngine.getAllTextClips();
    const textTracks = timeline.tracks.filter(
      (t) => t.type === "text" && !t.hidden,
    );
    const textTrackIds = new Set(textTracks.map((t) => t.id));

    return allTextClips.filter((clip) => {
      if (!textTrackIds.has(clip.trackId)) return false;
      const clipEnd = clip.startTime + clip.duration;
      return time >= clip.startTime && time < clipEnd;
    });
  }

  private getActiveShapeClips(timeline: Timeline, time: number): ShapeClip[] {
    const allShapeClips = graphicsEngine.getAllShapeClips();
    const graphicsTracks = timeline.tracks.filter(
      (t) => t.type === "graphics" && !t.hidden,
    );
    const graphicsTrackIds = new Set(graphicsTracks.map((t) => t.id));

    return allShapeClips.filter((clip) => {
      if (!graphicsTrackIds.has(clip.trackId)) return false;
      const clipEnd = clip.startTime + clip.duration;
      return time >= clip.startTime && time < clipEnd;
    });
  }

  private getActiveSVGClips(
    timeline: Timeline,
    time: number,
  ): import("../graphics/types").SVGClip[] {
    const allSVGClips = graphicsEngine.getAllSVGClips();
    const graphicsTracks = timeline.tracks.filter(
      (t) => t.type === "graphics" && !t.hidden,
    );
    const graphicsTrackIds = new Set(graphicsTracks.map((t) => t.id));

    return allSVGClips.filter((clip) => {
      if (!graphicsTrackIds.has(clip.trackId)) return false;
      const clipEnd = clip.startTime + clip.duration;
      return time >= clip.startTime && time < clipEnd;
    });
  }

  private getActiveStickerClips(
    timeline: Timeline,
    time: number,
  ): import("../graphics/types").StickerClip[] {
    const allStickerClips = graphicsEngine.getAllStickerClips();
    const graphicsTracks = timeline.tracks.filter(
      (t) => t.type === "graphics" && !t.hidden,
    );
    const graphicsTrackIds = new Set(graphicsTracks.map((t) => t.id));

    return allStickerClips.filter((clip) => {
      if (!graphicsTrackIds.has(clip.trackId)) return false;
      const clipEnd = clip.startTime + clip.duration;
      return time >= clip.startTime && time < clipEnd;
    });
  }

  private renderTextClipToCanvasCtx(
    ctx: OffscreenCanvasRenderingContext2D,
    textClip: TextClip,
    time: number,
    width: number,
    height: number,
    renderScale: number = 1,
  ): void {
    const clipLocalTime = time - textClip.startTime;
    // Scale pixel-based text properties when rendering at a different resolution
    const baseClip = renderScale !== 1
      ? this.scaleTextClipForExport(textClip, renderScale)
      : textClip;
    // Fold 3D rotation and perspective into the 2D transform so it matches the
    // preview (the title engine applies transform.scale/rotation).
    const scaledClip = {
      ...baseClip,
      transform: this.foldRotate3D(baseClip.transform, { width, height }),
    } as TextClip;
    const result = titleEngine.renderText(
      scaledClip,
      width,
      height,
      clipLocalTime,
    );

    this.drawLayerCanvasWithBlend(
      ctx,
      result.canvas,
      textClip.blendMode,
      textClip.blendOpacity,
    );
  }

  /**
   * Creates a copy of a TextClip with all pixel-based style values scaled
   * proportionally for export at a different resolution.
   */
  private scaleTextClipForExport(clip: TextClip, scale: number): TextClip {
    const scaleNum = (v: number | undefined): number | undefined =>
      v !== undefined ? Math.round(v * scale) : undefined;
    const scaledStyle = {
      ...clip.style,
      // Unrounded: a rounded size or wrap width (37.3 px at half size is 19, not
      // 18.65) wrapped a tight box differently from the full-size video.
      fontSize: clip.style.fontSize * scale,
      strokeWidth: scaleNum(clip.style.strokeWidth),
      shadowBlur: scaleNum(clip.style.shadowBlur),
      shadowOffsetX: scaleNum(clip.style.shadowOffsetX),
      shadowOffsetY: scaleNum(clip.style.shadowOffsetY),
      letterSpacing: clip.style.letterSpacing * scale,
      maxWidth: clip.style.maxWidth !== undefined
        ? clip.style.maxWidth * scale
        : undefined,
      paragraphSpacing: clip.style.paragraphSpacing !== undefined
        ? clip.style.paragraphSpacing * scale
        : undefined,
      bulletTab: clip.style.bulletTab !== undefined
        ? clip.style.bulletTab * scale
        : undefined,
    };
    // Words of another size (styled runs) are px too.
    const styledRuns = clip.styledRuns?.runs.some((r) => r.fontSize)
      ? { ...clip.styledRuns, runs: clip.styledRuns.runs.map((r) => (r.fontSize ? { ...r, fontSize: r.fontSize * scale } : r)) }
      : clip.styledRuns;
    // Scale pixel-based animation params (e.g. blur amount)
    let scaledAnimation = clip.animation;
    if (scaledAnimation && scaledAnimation.params.blurAmount !== undefined) {
      scaledAnimation = {
        ...scaledAnimation,
        params: {
          ...scaledAnimation.params,
          blurAmount: Math.round(scaledAnimation.params.blurAmount * scale),
        },
      };
    }
    return { ...clip, style: scaledStyle, animation: scaledAnimation, ...(styledRuns ? { styledRuns } : {}) } as TextClip;
  }

  private async renderShapeClipToCanvasCtx(
    ctx: OffscreenCanvasRenderingContext2D,
    shapeClip: ShapeClip,
    time: number,
    width: number,
    height: number,
    renderScale: number = 1,
  ): Promise<void> {
    const clipLocalTime = time - shapeClip.startTime;
    // Scale pixel-based shape style properties for export
    const baseClip = renderScale !== 1
      ? this.scaleShapeClipForExport(shapeClip, renderScale)
      : shapeClip;
    const scaledClip = {
      ...baseClip,
      transform: this.foldRotate3D(baseClip.transform, { width, height }),
    } as ShapeClip;
    const result = await graphicsEngine.renderGraphic(
      scaledClip,
      clipLocalTime,
      width,
      height,
    );

    this.drawLayerCanvasWithBlend(
      ctx,
      result.canvas,
      shapeClip.blendMode,
      shapeClip.blendOpacity,
    );
  }

  /**
   * Creates a copy of a ShapeClip with pixel-based style values scaled
   * proportionally for export at a different resolution.
   */
  private scaleShapeClipForExport(clip: ShapeClip, scale: number): ShapeClip {
    const { style } = clip;
    const scaledStyle = {
      ...style,
      stroke: {
        ...style.stroke,
        width: Math.round(style.stroke.width * scale),
        dashArray: style.stroke.dashArray?.map(v => Math.round(v * scale)),
        dashOffset: style.stroke.dashOffset !== undefined
          ? Math.round(style.stroke.dashOffset * scale)
          : undefined,
      },
      shadow: style.shadow
        ? {
            ...style.shadow,
            blur: Math.round(style.shadow.blur * scale),
            offsetX: Math.round(style.shadow.offsetX * scale),
            offsetY: Math.round(style.shadow.offsetY * scale),
          }
        : style.shadow,
      cornerRadius: style.cornerRadius !== undefined
        ? Math.round(style.cornerRadius * scale)
        : undefined,
    };
    return { ...clip, style: scaledStyle } as ShapeClip;
  }

  private async renderSVGClipToCanvasCtx(
    ctx: OffscreenCanvasRenderingContext2D,
    svgClip: import("../graphics/types").SVGClip,
    time: number,
    width: number,
    height: number,
    renderScale: number = 1,
  ): Promise<void> {
    const clipLocalTime = time - svgClip.startTime;
    // Scale SVG transform to maintain proportional size at different resolutions
    const baseClip = renderScale !== 1
      ? this.scaleGraphicTransformForExport(svgClip, renderScale)
      : svgClip;
    const scaledClip = {
      ...baseClip,
      transform: this.foldRotate3D(baseClip.transform, { width, height }),
    } as import("../graphics/types").SVGClip;
    const result = await graphicsEngine.renderGraphic(
      scaledClip,
      clipLocalTime,
      width,
      height,
    );

    this.drawLayerCanvasWithBlend(
      ctx,
      result.canvas,
      svgClip.blendMode,
      svgClip.blendOpacity,
    );
  }

  private async renderStickerClipToCanvasCtx(
    ctx: OffscreenCanvasRenderingContext2D,
    stickerClip: import("../graphics/types").StickerClip,
    time: number,
    width: number,
    height: number,
    renderScale: number = 1,
  ): Promise<void> {
    const clipLocalTime = time - stickerClip.startTime;
    // Scale sticker transform to maintain proportional size at different resolutions
    const baseClip = renderScale !== 1
      ? this.scaleGraphicTransformForExport(stickerClip, renderScale)
      : stickerClip;
    const scaledClip = {
      ...baseClip,
      transform: this.foldRotate3D(baseClip.transform, { width, height }),
    } as import("../graphics/types").StickerClip;
    const result = await graphicsEngine.renderGraphic(
      scaledClip,
      clipLocalTime,
      width,
      height,
    );

    this.drawLayerCanvasWithBlend(
      ctx,
      result.canvas,
      stickerClip.blendMode,
      stickerClip.blendOpacity,
    );
  }

  private getActiveLottieClips(timeline: Timeline, time: number): LottieClip[] {
    const graphicsTrackIds = new Set(
      timeline.tracks.filter((t) => t.type === "graphics" && !t.hidden).map((t) => t.id),
    );
    return graphicsEngine.getAllLottieClips().filter((clip) => {
      if (!graphicsTrackIds.has(clip.trackId)) return false;
      return time >= clip.startTime && time < clip.startTime + clip.duration;
    });
  }

  /**
   * Drawn by the `builtin/lottie` clip kind (plugins/lottie-envelope.ts). A
   * provider set on this engine with setLottieFrameProvider still wins, so
   * code that set one keeps working.
   *
   * Not on the seam yet: a Lottie clip is a clip type of its own with this
   * method of its own, keep in step with renderLottieClip in
   * packages/actioneditor-editor/editor/preview/canvas-renderers.ts.
   */
  private async renderLottieClipToCanvasCtx(
    ctx: OffscreenCanvasRenderingContext2D,
    clip: LottieClip,
    time: number,
    width: number,
    height: number,
  ): Promise<void> {
    const kind = this.lottieFrameProvider ? null : getClipKind(LOTTIE_CLIP_KIND);
    if (!this.lottieFrameProvider && !kind) return;

    const placed = { ...clip, transform: this.graphicTransformAt(clip, time) };
    const rect = viewportRect(placed.transform, width, height);
    let frame: CanvasImageSource | null = null;
    try {
      frame = this.lottieFrameProvider
        ? await this.lottieFrameProvider(placed, time, rect.width, rect.height)
        : await kind!.render(lottieAsPluginClip(placed), time, rect.width, rect.height, {
            frameWidth: width,
            frameHeight: height,
            mode: "export",
          });
    } catch (error) {
      console.warn("[VideoEngine] Lottie frame provider failed:", error);
      return;
    }
    if (!frame) return;

    drawViewportImage(ctx, frame, rect);
  }

  /**
   * Where a Lottie or clip-kind clip draws at `time`: its keyframed transform
   * with its emphasis folded in, as the preview places it
   * (renderShapeClipToCanvas in canvas-renderers.ts).
   */
  private graphicTransformAt(clip: LottieClip | PluginClip, time: number): Transform {
    const local = time - clip.startTime;
    const base =
      clip.keyframes && clip.keyframes.length > 0
        ? this.getAnimatedTransform(clip as unknown as Clip, local)
        : clip.transform;
    const emphasis = clip.emphasisAnimation;
    if (!emphasis || emphasis.type === "none") return base;
    const state = this.applyEmphasisAnimation(emphasis, local);
    return {
      ...base,
      opacity: base.opacity * state.opacity,
      scale: {
        x: base.scale.x * state.scale * state.scaleX,
        y: base.scale.y * state.scale * state.scaleY,
      },
      position: { x: base.position.x + state.offsetX, y: base.position.y + state.offsetY },
      rotation: base.rotation + state.rotation,
    };
  }

  private getActivePluginClips(timeline: Timeline, time: number): PluginClip[] {
    const graphicsTrackIds = new Set(
      timeline.tracks.filter((t) => t.type === "graphics" && !t.hidden).map((t) => t.id),
    );
    return graphicsEngine.getAllPluginClips().filter((clip) => {
      if (!graphicsTrackIds.has(clip.trackId)) return false;
      return time >= clip.startTime && time < clip.startTime + clip.duration;
    });
  }

  /**
   * Reads the clip-kind registry (plugins/registry.ts): what a kind draws is
   * its own `render`, so a new kind is registered, never given a branch here.
   *
   * A clip drawn by a registered clip kind: the kind
   * draws an image at the clip's pixel size, the host places it with the
   * clip's keyframed transform, emphasis and blend, as the preview does. A clip whose
   * kind is missing draws nothing here; export refuses such a project before
   * it starts (ExportEngine), so this is only reached by a still or a preview
   * frame.
   */
  private async renderPluginClipToCanvasCtx(
    ctx: OffscreenCanvasRenderingContext2D,
    clip: PluginClip,
    time: number,
    width: number,
    height: number,
    env: ClipRenderEnv,
  ): Promise<void> {
    const kind = getClipKind(clip.kind);
    if (!kind) return;
    const rect = viewportRect(this.graphicTransformAt(clip, time), width, height);
    let frame: CanvasImageSource | null = null;
    try {
      frame = await kind.render(upgradeClipData(kind, clip), time, rect.width, rect.height, env);
    } catch (error) {
      if (kind.strict) {
        const why = error instanceof Error ? error.message : String(error);
        throw new Error(`${kind.label} could not draw the frame at ${time.toFixed(2)} s: ${why}`);
      }
      console.warn(`[VideoEngine] Clip kind ${clip.kind} failed to draw:`, error);
      return;
    }
    if (!frame) return;
    drawClipKindFrame(ctx, frame, rect, clip.blendMode, clip.blendOpacity);
  }

  /**
   * Composites one 3D scene as a rectangle of the canvas.
   *
   * The provider renders the world at this instant — which objects exist, where
   * they are, which mouths are open — so there is nothing pre-baked to fall out
   * of sync when a clip is dragged. With no provider registered (a worker or a
   * unit test with no WebGL) the layer is skipped rather than crashing the frame.
   */
  private async renderSceneClipToCanvasCtx(
    ctx: OffscreenCanvasRenderingContext2D,
    sceneClip: SceneClip,
    timeline: Timeline,
    time: number,
    width: number,
    height: number,
  ): Promise<void> {
    if (!this.scene3DFrameProvider) return;

    const rect = viewportRect(sceneClip.viewport, width, height);
    const objects = sceneEngine.getActiveObjectsForScene(
      timeline,
      sceneClip.id,
      time,
    );

    let frame: CanvasImageSource | null = null;
    try {
      frame = await this.scene3DFrameProvider(
        sceneClip,
        objects,
        time,
        rect.width,
        rect.height,
      );
    } catch (error) {
      console.warn("[VideoEngine] 3D scene frame provider failed:", error);
      return;
    }
    if (!frame) return;

    drawViewportImage(ctx, frame, rect);
  }

  /**
   * Scales a graphic clip's transform.scale for export at a different resolution.
   * SVGs and stickers render at fixed pixel dimensions, so their transform.scale
   * must be multiplied by the render scale to maintain proportional sizing.
   */
  private scaleGraphicTransformForExport<T extends import("../graphics/types").GraphicClip>(
    clip: T,
    scale: number,
  ): T {
    return {
      ...clip,
      transform: {
        ...clip.transform,
        scale: {
          x: clip.transform.scale.x * scale,
          y: clip.transform.scale.y * scale,
        },
      },
    };
  }

  private getActiveSubtitles(timeline: Timeline, time: number): Subtitle[] {
    // Respect captions track visibility — if a captions track is hidden, don't render subtitles
    const captionsTracks = timeline.tracks.filter((t) => t.type === "captions");
    const allCaptionsHidden = captionsTracks.length > 0 && captionsTracks.every((t) => t.hidden);
    if (allCaptionsHidden) return [];

    const subtitles = timeline.subtitles || [];
    return subtitles.filter((sub) => {
      return time >= sub.startTime && time < sub.endTime;
    });
  }

  /**
   * Apply each active adjustment layer's effects to the composited frame.
   *
   * An adjustment layer is an effect layer with no content of its own: it
   * grades whatever sits beneath it. It had no compositing step in either the
   * preview or the export, so layers could be created and configured and did
   * nothing at all. Implemented by re-processing the frame so far and drawing
   * the graded copy back with the layer's opacity and blend mode.
   */
  private async applyAdjustmentLayers(
    ctx: OffscreenCanvasRenderingContext2D,
    canvas: OffscreenCanvas,
    time: number,
    width: number,
    height: number,
  ): Promise<void> {
    let layers: AdjustmentLayer[];
    try {
      layers = getAdjustmentLayerEngine().getActiveLayersAtTime(time);
    } catch {
      return;
    }
    if (layers.length === 0) return;

    for (const layer of layers) {
      const effects = layer.effects.filter((e) => e.enabled);
      if (effects.length === 0 || layer.opacity <= 0) continue;

      try {
        if (!this.effectsEngine) {
          // CPU only, as in processClipBitmap: the GPU setup went unused.
          this.effectsEngine = new VideoEffectsEngine({
            width,
            height,
            useGPU: false,
            preferWebGPU: false,
          });
          await this.effectsEngine.initialize();
        }

        const frame = await createImageBitmap(canvas);
        const graded = await this.effectsEngine.applyEffects(frame, effects);

        ctx.save();
        // A layer at full opacity in normal blend replaces the frame outright,
        // which is the point: the grade is the frame. Anything less composites
        // the graded copy over the original.
        ctx.globalAlpha = Math.max(0, Math.min(1, layer.opacity));
        if (layer.blendMode && layer.blendMode !== "normal") {
          ctx.globalCompositeOperation = this.getCanvasBlendMode(layer.blendMode);
        } else if (ctx.globalAlpha >= 1) {
          ctx.globalCompositeOperation = "copy";
        }
        ctx.drawImage(graded.image, 0, 0, width, height);
        ctx.restore();
      } catch (error) {
        console.warn(
          `[video-engine] Adjustment layer ${layer.id} failed:`,
          error,
        );
        this.effectsEngine = null;
      }
    }
  }

  private renderParticlesToContext(
    ctx: OffscreenCanvasRenderingContext2D,
    time: number,
    width: number,
    height: number,
  ): void {
    const particleEngine = getParticleEngine();
    particleEngine.setCanvasSize(width, height);

    const step = 1 / this.exportFrameRate;
    // A single still (or a backwards seek) has no previous frame to advance
    // from, so one `step` of simulation would show a lone puff at the emitter
    // instead of the effect mid-life. Warm the simulation up to `time` in
    // frame-sized increments — the emitters are cheap and the window is bounded
    // by the longest configured particle lifetime, so there is nothing to gain
    // from simulating further back than that.
    const isSeek = this.lastExportTime < 0 || time < this.lastExportTime;
    if (isSeek) {
      particleEngine.reset();
      const warmupSeconds = particleEngine.getMaxParticleLifetime();
      const warmFrom = Math.max(0, time - warmupSeconds);
      for (let t = warmFrom; t < time; t += step) {
        particleEngine.update(t, step);
      }
      this.lastExportTime = Math.max(warmFrom, time - step);
    }

    const deltaTime = Math.max(0, time - this.lastExportTime) || step;
    this.lastExportTime = time;

    particleEngine.update(time, deltaTime);
    const particles = particleEngine.getParticles();

    if (particles.length === 0) return;

    ctx.save();

    for (const particle of particles) {
      if (!particle.active || particle.opacity <= 0) continue;

      ctx.globalAlpha = particle.opacity;
      ctx.fillStyle = particle.color;

      const screenY = height - particle.position.y;

      ctx.beginPath();
      ctx.arc(
        particle.position.x,
        screenY,
        particle.size / 2,
        0,
        Math.PI * 2
      );
      ctx.fill();
    }

    ctx.restore();
  }

  resetExportState(): void {
    this.lastExportTime = -1;
    const particleEngine = getParticleEngine();
    particleEngine.reset();
  }

  /**
   * A subtitle on the export's canvas. The drawing is chosen by the caption
   * animation registry (text/caption-draw.ts), the one the preview asks, so an
   * animation that previews also exports.
   */
  private renderSubtitleToCanvasCtx(
    ctx: OffscreenCanvasRenderingContext2D,
    subtitle: Subtitle,
    canvasWidth: number,
    canvasHeight: number,
    time: number,
    renderScale: number = 1,
  ): void {
    drawSubtitle(ctx, subtitle, canvasWidth, canvasHeight, time, renderScale);
  }

  private getClipsAtTime(track: Track, time: number): Clip[] {
    return track.clips.filter((clip) => {
      const clipEnd = clip.startTime + clip.duration;
      return time >= clip.startTime && time < clipEnd;
    });
  }

  private createClipRenderInfo(clip: Clip, time: number): VideoClipRenderInfo {
    const clipLocalTime = time - clip.startTime;

    const speedEngine = getSpeedEngine();
    const sourceTime =
      clip.inPoint +
      speedEngine.getSourceTimeAtPlaybackTime(clip.id, clipLocalTime);

    const animatedTransform = this.getAnimatedTransform(clip, clipLocalTime);
    const animatedEffects = this.getAnimatedEffects(clip, clipLocalTime);

    return {
      clipId: clip.id,
      mediaId: clip.mediaId,
      media: null as unknown as Blob,
      sourceTime,
      transform: animatedTransform,
      effects: animatedEffects,
      opacity: animatedTransform.opacity,
    };
  }

  private getAnimatedEffects(clip: Clip, localTime: number): Effect[] {
    const keyframes = clip.keyframes || [];
    const baseEffects = clip.effects || [];

    if (keyframes.length === 0) {
      return baseEffects;
    }

    const effectPropertyMap: Record<string, string> = {
      "effect.brightness": "brightness",
      "effect.contrast": "contrast",
      "effect.saturation": "saturation",
      "effect.blur": "blur",
    };

    const animatedParams: Record<string, number> = {};

    for (const [keyframeProp, paramName] of Object.entries(effectPropertyMap)) {
      const effectKfs = keyframeEngine.getKeyframesForProperty(
        keyframes,
        keyframeProp,
      );
      if (effectKfs.length > 0) {
        const result = keyframeEngine.getValueAtTime(effectKfs, localTime);
        if (typeof result.value === "number") {
          animatedParams[paramName] = result.value;
        }
      }
    }

    if (Object.keys(animatedParams).length === 0) {
      return baseEffects;
    }

    return baseEffects.map((effect) => {
      const updatedParams = { ...effect.params };
      for (const [paramName, value] of Object.entries(animatedParams)) {
        if (effect.type === paramName || paramName in updatedParams) {
          updatedParams[paramName] = value;
        }
      }
      return { ...effect, params: updatedParams };
    });
  }

  private getAnimatedTransform(clip: Clip, localTime: number): Transform {
    const keyframes = clip.keyframes || [];

    if (keyframes.length === 0) {
      return clip.transform;
    }

    const base = clip.transform;
    let opacity = base.opacity;
    let positionX = base.position.x;
    let positionY = base.position.y;
    let scaleX = base.scale.x;
    let scaleY = base.scale.y;
    let rotation = base.rotation;

    const opacityKfs = keyframeEngine.getKeyframesForProperty(
      keyframes,
      "opacity",
    );
    if (opacityKfs.length > 0) {
      const result = keyframeEngine.getValueAtTime(opacityKfs, localTime);
      if (typeof result.value === "number") {
        opacity = result.value;
      }
    }

    const posXKfs = keyframeEngine.getKeyframesForProperty(
      keyframes,
      "position.x",
    );
    if (posXKfs.length > 0) {
      const result = keyframeEngine.getValueAtTime(posXKfs, localTime);
      if (typeof result.value === "number") {
        positionX = result.value;
      }
    }

    const posYKfs = keyframeEngine.getKeyframesForProperty(
      keyframes,
      "position.y",
    );
    if (posYKfs.length > 0) {
      const result = keyframeEngine.getValueAtTime(posYKfs, localTime);
      if (typeof result.value === "number") {
        positionY = result.value;
      }
    }

    const scaleXKfs = keyframeEngine.getKeyframesForProperty(
      keyframes,
      "scale.x",
    );
    if (scaleXKfs.length > 0) {
      const result = keyframeEngine.getValueAtTime(scaleXKfs, localTime);
      if (typeof result.value === "number") {
        scaleX = result.value;
      }
    }

    const scaleYKfs = keyframeEngine.getKeyframesForProperty(
      keyframes,
      "scale.y",
    );
    if (scaleYKfs.length > 0) {
      const result = keyframeEngine.getValueAtTime(scaleYKfs, localTime);
      if (typeof result.value === "number") {
        scaleY = result.value;
      }
    }

    const rotationKfs = keyframeEngine.getKeyframesForProperty(
      keyframes,
      "rotation",
    );
    if (rotationKfs.length > 0) {
      const result = keyframeEngine.getValueAtTime(rotationKfs, localTime);
      if (typeof result.value === "number") {
        rotation = result.value;
      }
    }

    // Animate crop keyframes (from auto-reframing)
    let crop = base.crop ? { ...base.crop } : undefined;
    if (crop) {
      const cropXKfs = keyframeEngine.getKeyframesForProperty(keyframes, "crop.x");
      if (cropXKfs.length > 0) {
        const result = keyframeEngine.getValueAtTime(cropXKfs, localTime);
        if (typeof result.value === "number") {
          crop.x = result.value;
        }
      }
      const cropYKfs = keyframeEngine.getKeyframesForProperty(keyframes, "crop.y");
      if (cropYKfs.length > 0) {
        const result = keyframeEngine.getValueAtTime(cropYKfs, localTime);
        if (typeof result.value === "number") {
          crop.y = result.value;
        }
      }
      const cropWKfs = keyframeEngine.getKeyframesForProperty(keyframes, "crop.width");
      if (cropWKfs.length > 0) {
        const result = keyframeEngine.getValueAtTime(cropWKfs, localTime);
        if (typeof result.value === "number") {
          crop.width = Math.max(0.01, result.value);
        }
      }
      const cropHKfs = keyframeEngine.getKeyframesForProperty(keyframes, "crop.height");
      if (cropHKfs.length > 0) {
        const result = keyframeEngine.getValueAtTime(cropHKfs, localTime);
        if (typeof result.value === "number") {
          crop.height = Math.max(0.01, result.value);
        }
      }
    }

    return {
      position: { x: positionX, y: positionY },
      scale: { x: scaleX, y: scaleY },
      rotation,
      opacity,
      anchor: base.anchor,
      borderRadius: base.borderRadius,
      fitMode: base.fitMode,
      // The placement box survives keyframes too: every transitioned clip
      // has opacity keyframes, so dropping it here would unplace them all.
      fitBox: base.fitBox,
      crop,
      cropFillMode: base.cropFillMode,
      // Preserve 3D + style props (not keyframe-animated here) so they survive
      // the keyframe path and reach the renderer's 3D fold.
      rotate3d: base.rotate3d,
      perspective: base.perspective,
      transformStyle: base.transformStyle,
    };
  }

  private applyEmphasisAnimation(
    animation: EmphasisAnimation,
    time: number,
  ): {
    opacity: number;
    scale: number;
    scaleX: number;
    scaleY: number;
    offsetX: number;
    offsetY: number;
    rotation: number;
  } {
    const { type, speed, intensity, loop, startTime, animationDuration } =
      animation;

    const animStart = startTime ?? 0;
    if (time < animStart) {
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
    }

    if (animationDuration !== undefined && animationDuration > 0) {
      const animEnd = animStart + animationDuration;
      if (time > animEnd) {
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
    }

    const adjustedTime = time - animStart;
    const cycleTime = loop
      ? (adjustedTime * speed) % 1
      : Math.min(adjustedTime * speed, 1);
    const t = cycleTime * Math.PI * 2;

    switch (type) {
      case "pulse": {
        const pulseScale = 1 + Math.sin(t) * 0.1 * intensity;
        return {
          opacity: 1,
          scale: pulseScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "shake": {
        const shakeX = Math.sin(t * 5) * 0.02 * intensity;
        const shakeY = Math.cos(t * 5) * 0.02 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: shakeX,
          offsetY: shakeY,
          rotation: 0,
        };
      }
      case "bounce": {
        const bounceY = Math.abs(Math.sin(t)) * -0.05 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: bounceY,
          rotation: 0,
        };
      }
      case "float": {
        const floatY = Math.sin(t) * 0.03 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: floatY,
          rotation: 0,
        };
      }
      case "spin": {
        const spinRotation = cycleTime * 360 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: spinRotation,
        };
      }
      case "flash": {
        const flashOpacity = 0.5 + Math.abs(Math.sin(t)) * 0.5;
        return {
          opacity: flashOpacity,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "heartbeat": {
        const phase = cycleTime * 4;
        let heartScale = 1;
        if (phase < 1)
          heartScale = 1 + 0.15 * intensity * Math.sin(phase * Math.PI);
        else if (phase < 2)
          heartScale = 1 + 0.1 * intensity * Math.sin((phase - 1) * Math.PI);
        return {
          opacity: 1,
          scale: heartScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "swing": {
        const swingRotation = Math.sin(t) * 15 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: swingRotation,
        };
      }
      case "wobble": {
        const wobbleRotation = Math.sin(t * 3) * 5 * intensity;
        const wobbleX = Math.sin(t) * 0.02 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: wobbleX,
          offsetY: 0,
          rotation: wobbleRotation,
        };
      }
      case "jello": {
        const jelloScaleX = 1 + Math.sin(t * 2) * 0.1 * intensity;
        const jelloScaleY = 1 - Math.sin(t * 2) * 0.1 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: jelloScaleX,
          scaleY: jelloScaleY,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "rubber-band": {
        const rubberScaleX = 1 + Math.sin(t) * 0.2 * intensity;
        const rubberScaleY = 1 - Math.sin(t) * 0.1 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: rubberScaleX,
          scaleY: rubberScaleY,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "tada": {
        const tadaRotation = Math.sin(t * 4) * 10 * intensity;
        const tadaScale = 1 + Math.sin(t * 2) * 0.1 * intensity;
        return {
          opacity: 1,
          scale: tadaScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: tadaRotation,
        };
      }
      case "vibrate": {
        const vibrateX = (Math.random() - 0.5) * 0.02 * intensity;
        const vibrateY = (Math.random() - 0.5) * 0.02 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: vibrateX,
          offsetY: vibrateY,
          rotation: 0,
        };
      }
      case "flicker": {
        const flickerOpacity = Math.random() > 0.1 ? 1 : 0.3;
        return {
          opacity: flickerOpacity,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "glow": {
        const glowScale = 1 + Math.sin(t) * 0.05 * intensity;
        const glowOpacity = 0.8 + Math.sin(t) * 0.2;
        return {
          opacity: glowOpacity,
          scale: glowScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "breathe": {
        const breatheScale = 1 + Math.sin(t * 0.5) * 0.08 * intensity;
        return {
          opacity: 1,
          scale: breatheScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "wave": {
        const waveY = Math.sin(t + adjustedTime * 2) * 0.03 * intensity;
        const waveRotation = Math.sin(t) * 5 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: waveY,
          rotation: waveRotation,
        };
      }
      case "tilt": {
        const tiltRotation = Math.sin(t * 0.5) * 10 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: tiltRotation,
        };
      }
      case "zoom-pulse": {
        const zoomScale = 1 + Math.sin(t) * 0.15 * intensity;
        return {
          opacity: 1,
          scale: zoomScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "focus-zoom": {
        const focusPoint = animation.focusPoint || { x: 0.5, y: 0.5 };
        const zoomAmount = animation.zoomScale || 1.5;
        const holdDuration = animation.holdDuration || 0.3;
        const zoomInPhase = 0.3;
        const zoomOutPhase = 1 - holdDuration - zoomInPhase;

        let focusScale = 1;
        let focusOffsetX = 0;
        let focusOffsetY = 0;

        if (cycleTime < zoomInPhase) {
          const zoomProgress = cycleTime / zoomInPhase;
          const eased = 1 - Math.pow(1 - zoomProgress, 3);
          focusScale = 1 + (zoomAmount - 1) * eased * intensity;
          focusOffsetX = (0.5 - focusPoint.x) * (focusScale - 1);
          focusOffsetY = (0.5 - focusPoint.y) * (focusScale - 1);
        } else if (cycleTime < zoomInPhase + holdDuration) {
          focusScale = zoomAmount * intensity;
          focusOffsetX = (0.5 - focusPoint.x) * (focusScale - 1);
          focusOffsetY = (0.5 - focusPoint.y) * (focusScale - 1);
        } else {
          const zoomOutProgress =
            (cycleTime - zoomInPhase - holdDuration) / zoomOutPhase;
          const eased = Math.pow(zoomOutProgress, 3);
          focusScale = zoomAmount - (zoomAmount - 1) * eased * intensity;
          focusOffsetX = (0.5 - focusPoint.x) * (focusScale - 1);
          focusOffsetY = (0.5 - focusPoint.y) * (focusScale - 1);
        }

        return {
          opacity: 1,
          scale: focusScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: focusOffsetX,
          offsetY: focusOffsetY,
          rotation: 0,
        };
      }
      case "pan-left": {
        const panLeftX = -cycleTime * 0.2 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: panLeftX,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "pan-right": {
        const panRightX = cycleTime * 0.2 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: panRightX,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "pan-up": {
        const panUpY = -cycleTime * 0.2 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: panUpY,
          rotation: 0,
        };
      }
      case "pan-down": {
        const panDownY = cycleTime * 0.2 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: panDownY,
          rotation: 0,
        };
      }
      case "ken-burns": {
        const kbZoom = 1 + cycleTime * 0.3 * intensity;
        const kbX = cycleTime * 0.1 * intensity;
        const kbY = cycleTime * 0.05 * intensity;
        return {
          opacity: 1,
          scale: kbZoom,
          scaleX: 1,
          scaleY: 1,
          offsetX: kbX,
          offsetY: kbY,
          rotation: 0,
        };
      }
      case "none":
      default:
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
    }
  }

  async decodeFrame(
    mediaItem: MediaItem,
    time: number,
  ): Promise<ImageBitmap | null> {
    if (!mediaItem.blob) {
      console.warn(`No blob available for media item ${mediaItem.id}`);
      return null;
    }

    // Special handling for static images - they don't need mediabunny
    if (mediaItem.type === "image") {
      try {
        return await createImageBitmap(mediaItem.blob);
      } catch (error) {
        console.warn(`Failed to create ImageBitmap from image: ${error}`);
        return null;
      }
    }

    this.ensureInitialized();

    const { Input, ALL_FORMATS, BlobSource, VideoSampleSink } =
      this.mediabunny!;

    const input = new Input({
      source: new BlobSource(mediaItem.blob),
      formats: ALL_FORMATS,
    });

    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) {
        return null;
      }

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) {
        console.warn(`Cannot decode video track for media ${mediaItem.id}`);
        return null;
      }

      const sink = new VideoSampleSink(videoTrack);
      const sample = await sink.getSample(time);

      if (!sample) {
        return null;
      }

      // VideoSample wraps a VideoFrame - convert to ImageBitmap for rendering
      let imageBitmap: ImageBitmap;
      try {
        const hasToVideoFrame =
          typeof (sample as { toVideoFrame?: () => VideoFrame })
            .toVideoFrame === "function";
        const videoFrame = hasToVideoFrame
          ? (sample as { toVideoFrame: () => VideoFrame }).toVideoFrame()
          : sample;
        imageBitmap = await createImageBitmap(videoFrame as VideoFrame);
        if (hasToVideoFrame && videoFrame !== sample) {
          (videoFrame as VideoFrame).close();
        }
      } catch {
        const canvas = new OffscreenCanvas(
          sample.displayWidth,
          sample.displayHeight,
        );
        const ctx = canvas.getContext("2d");
        const hasDraw =
          typeof (
            sample as {
              draw?: (
                ctx: OffscreenCanvasRenderingContext2D,
                x: number,
                y: number,
              ) => void;
            }
          ).draw === "function";
        if (ctx && hasDraw) {
          (
            sample as {
              draw: (
                ctx: OffscreenCanvasRenderingContext2D,
                x: number,
                y: number,
              ) => void;
            }
          ).draw(ctx, 0, 0);
          imageBitmap = await createImageBitmap(canvas);
        } else {
          sample.close();
          return null;
        }
      }

      sample.close();
      return imageBitmap;
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  async decodeFrameToCanvas(
    mediaItem: MediaItem,
    time: number,
    targetWidth?: number,
    targetHeight?: number,
  ): Promise<OffscreenCanvas | null> {
    this.ensureInitialized();

    const { Input, ALL_FORMATS, BlobSource, CanvasSink } = this.mediabunny!;

    if (!mediaItem.blob) {
      return null;
    }

    const input = new Input({
      source: new BlobSource(mediaItem.blob),
      formats: ALL_FORMATS,
    });

    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) {
        return null;
      }

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) {
        return null;
      }

      // Configure sink with optional resize
      const sinkOptions: Record<string, unknown> = {
        poolSize: 1,
        fit: "contain" as const,
      };

      if (targetWidth) {
        sinkOptions.width = targetWidth;
      }
      if (targetHeight) {
        sinkOptions.height = targetHeight;
      }

      const sink = new CanvasSink(videoTrack, sinkOptions);
      const result = await sink.getCanvas(time);

      if (!result) {
        return null;
      }

      // Clone the canvas since CanvasSink may reuse it
      const clone = new OffscreenCanvas(
        result.canvas.width,
        result.canvas.height,
      );
      const ctx = clone.getContext("2d");
      if (ctx) {
        ctx.drawImage(result.canvas, 0, 0);
      }

      return clone;
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  private async compositeFrame(
    frame: ImageBitmap,
    transform: Transform,
    opacity: number,
  ): Promise<void> {
    if (!this.compositeCtx) return;

    const ctx = this.compositeCtx;
    const canvasWidth = this.compositeCanvas!.width;
    const canvasHeight = this.compositeCanvas!.height;

    ctx.save();
    ctx.globalAlpha = opacity;

    if (transform.crop) {
      // ── CROP PATH ──────────────────────────────────────────────────
      const sx = transform.crop.x * frame.width;
      const sy = transform.crop.y * frame.height;
      const sWidth = transform.crop.width * frame.width;
      const sHeight = transform.crop.height * frame.height;

      // Detect expanded crop (text-aware: crop AR differs from canvas AR)
      const cropAR = sWidth / sHeight;
      const canvasAR = canvasWidth / canvasHeight;
      const isExpanded = Math.abs(cropAR - canvasAR) > 0.02;

      if (isExpanded) {
        const fillMode = transform.cropFillMode ?? "blur";

        if (fillMode === "blur") {
          ctx.filter = "blur(20px)";
          ctx.drawImage(
            frame,
            sx, sy, sWidth, sHeight,
            -20, -20, canvasWidth + 40, canvasHeight + 40,
          );
          ctx.filter = "none";
        }

        // Sharp content centered, preserving crop AR
        let dw: number, dh: number, dx: number, dy: number;
        if (cropAR > canvasAR) {
          dw = canvasWidth;
          dh = canvasWidth / cropAR;
          dx = 0;
          dy = (canvasHeight - dh) / 2;
        } else {
          dh = canvasHeight;
          dw = canvasHeight * cropAR;
          dx = (canvasWidth - dw) / 2;
          dy = 0;
        }
        ctx.drawImage(frame, sx, sy, sWidth, sHeight, dx, dy, dw, dh);
      } else {
        ctx.drawImage(
          frame,
          sx, sy, sWidth, sHeight,
          0, 0, canvasWidth, canvasHeight,
        );
      }
    } else {
      // ── NON-CROP PATH ──────────────────────────────────────────────
      const centerX = canvasWidth / 2;
      const centerY = canvasHeight / 2;

      ctx.translate(
        centerX + transform.position.x,
        centerY + transform.position.y,
      );
      ctx.rotate((transform.rotation * Math.PI) / 180);
      ctx.scale(transform.scale.x, transform.scale.y);

      const drawX = -frame.width * transform.anchor.x;
      const drawY = -frame.height * transform.anchor.y;
      ctx.drawImage(frame, drawX, drawY);
    }

    ctx.restore();
  }

  async composite(
    layers: CompositeLayer[],
    width: number,
    height: number,
  ): Promise<ImageBitmap> {
    this.ensureCompositeCanvas(width, height);

    const ctx = this.compositeCtx!;
    ctx.clearRect(0, 0, width, height);

    for (const layer of layers) {
      if (!layer.visible) continue;

      ctx.save();
      ctx.globalCompositeOperation = this.getCanvasBlendMode(layer.blendMode);
      await this.compositeFrame(
        layer.image instanceof ImageBitmap
          ? layer.image
          : await createImageBitmap(layer.image),
        layer.transform,
        layer.transform.opacity,
      );

      ctx.restore();
    }

    return createImageBitmap(this.compositeCanvas!);
  }

  private getCanvasBlendMode(blendMode: BlendMode): GlobalCompositeOperation {
    const modeMap: Record<BlendMode, GlobalCompositeOperation> = {
      normal: "source-over",
      multiply: "multiply",
      screen: "screen",
      overlay: "overlay",
      darken: "darken",
      lighten: "lighten",
      "color-dodge": "color-dodge",
      "color-burn": "color-burn",
      "hard-light": "hard-light",
      "soft-light": "soft-light",
      difference: "difference",
      exclusion: "exclusion",
      hue: "hue",
      saturation: "saturation",
      color: "color",
      luminosity: "luminosity",
    };
    return modeMap[blendMode] || "source-over";
  }

  private ensureCompositeCanvas(width: number, height: number): void {
    if (
      !this.compositeCanvas ||
      this.compositeCanvas.width !== width ||
      this.compositeCanvas.height !== height
    ) {
      this.compositeCanvas = new OffscreenCanvas(width, height);
      this.compositeCtx = this.compositeCanvas.getContext("2d");
    }
  }

  private getCacheKey(mediaId: string, time: number): string {
    // Round time to nearest frame (assuming 30fps for cache key)
    const frameTime = Math.round(time * 30) / 30;
    return `${mediaId}:${frameTime.toFixed(4)}`;
  }

  private cacheFrame(key: string, image: ImageBitmap, mediaId: string): void {
    // Estimate frame size (4 bytes per pixel for RGBA)
    const sizeBytes = image.width * image.height * 4;
    this.evictIfNeeded(sizeBytes);

    this.frameCache.set(key, {
      image,
      timestamp: parseFloat(key.split(":")[1]),
      mediaId,
      width: image.width,
      height: image.height,
      sizeBytes,
      lastAccessed: Date.now(),
    });
  }

  private evictIfNeeded(newFrameSize: number): void {
    while (this.frameCache.size >= this.cacheConfig.maxFrames) {
      this.evictOldestFrame();
    }
    let totalSize = this.getTotalCacheSize();
    while (
      totalSize + newFrameSize > this.cacheConfig.maxSizeBytes &&
      this.frameCache.size > 0
    ) {
      this.evictOldestFrame();
      totalSize = this.getTotalCacheSize();
    }
  }

  private evictOldestFrame(): void {
    let oldestKey = "";
    let oldestTime = Infinity;

    for (const [key, entry] of this.frameCache.entries()) {
      if (entry.lastAccessed < oldestTime) {
        oldestTime = entry.lastAccessed;
        oldestKey = key;
      }
    }

    if (oldestKey) {
      const entry = this.frameCache.get(oldestKey);
      if (entry) {
        entry.image.close();
      }
      this.frameCache.delete(oldestKey);
    }
  }

  private getTotalCacheSize(): number {
    let total = 0;
    for (const entry of this.frameCache.values()) {
      total += entry.sizeBytes;
    }
    return total;
  }

  /**
   * Gets frame cache statistics and performance metrics.
   *
   * @returns Cache stats including hit rate, memory usage, and entry count
   */
  getCacheStats(): FrameCacheStats {
    const totalRequests = this.cacheStats.hits + this.cacheStats.misses;
    return {
      entries: this.frameCache.size,
      sizeBytes: this.getTotalCacheSize(),
      hitRate: totalRequests > 0 ? this.cacheStats.hits / totalRequests : 0,
      maxSizeBytes: this.cacheConfig.maxSizeBytes,
      hits: this.cacheStats.hits,
      misses: this.cacheStats.misses,
    };
  }

  /**
   * Clears the frame cache, freeing memory.
   * Resets cache statistics.
   */
  /**
   * Supplies the mask engine used for per-clip masking. The app owns a single
   * shared instance so the editor preview and export cut clips identically.
   */
  setMaskEngine(engine: MaskEngine | null): void {
    this.maskEngine = engine;
  }

  /**
   * Supplies the Three.js renderer for `scene3d` tracks. Registered once at
   * engine init so editor export, MCP preview renders and the headless cloud
   * worker all composite 3D through the same code as the live preview.
   */
  setScene3DFrameProvider(provider: Scene3DFrameProvider | null): void {
    this.scene3DFrameProvider = provider;
  }

  hasScene3DFrameProvider(): boolean {
    return this.scene3DFrameProvider !== null;
  }

  /** Supplies the Lottie player used for `lottie` graphics clips. */
  setLottieFrameProvider(provider: LottieFrameProvider | null): void {
    this.lottieFrameProvider = provider;
  }

  hasLottieFrameProvider(): boolean {
    return this.lottieFrameProvider !== null;
  }

  clearCache(): void {
    for (const entry of this.frameCache.values()) {
      entry.image.close();
    }
    this.frameCache.clear();
    this.cacheStats = { hits: 0, misses: 0 };

    for (const gifCache of this.gifFrameCache.values()) {
      for (const frame of gifCache.frames) {
        try { frame.close(); } catch {}
      }
    }
    this.gifFrameCache.clear();
  }

  /**
   * Preloads frames around a specific time for efficient playback.
   * Frames are cached based on preloadAhead and preloadBehind settings.
   *
   * @param mediaItem - Media to preload frames from
   * @param centerTime - Time around which to preload (in seconds)
   * @param frameRate - Frame rate for preloading (default: 30 fps)
   */
  async preloadFrames(
    mediaItem: MediaItem,
    centerTime: number,
    frameRate: number = 30,
  ): Promise<void> {
    this.ensureInitialized();

    if (!mediaItem.blob) return;

    const frameDuration = 1 / frameRate;
    const startTime = Math.max(
      0,
      centerTime - this.cacheConfig.preloadBehind * frameDuration,
    );
    const endTime = Math.min(
      mediaItem.metadata.duration,
      centerTime + this.cacheConfig.preloadAhead * frameDuration,
    );

    const { Input, ALL_FORMATS, BlobSource, VideoSampleSink } =
      this.mediabunny!;

    const input = new Input({
      source: new BlobSource(mediaItem.blob),
      formats: ALL_FORMATS,
    });

    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) return;

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) return;

      const sink = new VideoSampleSink(videoTrack);
      const timestamps: number[] = [];
      for (let t = startTime; t <= endTime; t += frameDuration) {
        const cacheKey = this.getCacheKey(mediaItem.id, t);
        if (!this.frameCache.has(cacheKey)) {
          timestamps.push(t);
        }
      }

      // Preload frames
      for await (const sample of sink.samplesAtTimestamps(timestamps)) {
        if (!sample) continue;

        // VideoSample is a VideoFrame which can be used with createImageBitmap
        const imageBitmap = await createImageBitmap(
          sample as unknown as VideoFrame,
        );
        const cacheKey = this.getCacheKey(
          mediaItem.id,
          sample.timestamp / 1_000_000,
        );
        this.cacheFrame(cacheKey, imageBitmap, mediaItem.id);

        sample.close();
      }
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  queuePreload(request: PreloadRequest): void {
    this.preloadQueue = this.preloadQueue.filter(
      (r) => r.mediaId !== request.mediaId,
    );
    this.preloadQueue.push(request);
    this.preloadQueue.sort((a, b) => b.priority - a.priority);
    this.processPreloadQueue();
  }

  private async processPreloadQueue(): Promise<void> {
    if (this.isPreloading || this.preloadQueue.length === 0) return;

    this.isPreloading = true;

    while (this.preloadQueue.length > 0) {
      const request = this.preloadQueue.shift()!;

      try {
        await this.preloadFramesRange(
          request.media,
          request.mediaId,
          request.startTime,
          request.endTime,
          request.frameRate,
        );
      } catch (error) {
        console.warn(`Preload failed for media ${request.mediaId}:`, error);
      }
    }

    this.isPreloading = false;
  }

  private async preloadFramesRange(
    media: Blob | File,
    mediaId: string,
    startTime: number,
    endTime: number,
    frameRate: number,
  ): Promise<void> {
    this.ensureInitialized();

    const { Input, ALL_FORMATS, BlobSource, VideoSampleSink } =
      this.mediabunny!;

    const input = new Input({
      source: new BlobSource(media),
      formats: ALL_FORMATS,
    });

    try {
      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) return;

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) return;

      const sink = new VideoSampleSink(videoTrack);
      const frameDuration = 1 / frameRate;
      const timestamps: number[] = [];
      for (let t = startTime; t <= endTime; t += frameDuration) {
        const cacheKey = this.getCacheKey(mediaId, t);
        if (!this.frameCache.has(cacheKey)) {
          timestamps.push(t);
        }
      }

      // Preload frames
      for await (const sample of sink.samplesAtTimestamps(timestamps)) {
        if (!sample) continue;

        // VideoSample is a VideoFrame which can be used with createImageBitmap
        const imageBitmap = await createImageBitmap(
          sample as unknown as VideoFrame,
        );
        const cacheKey = this.getCacheKey(
          mediaId,
          sample.timestamp / 1_000_000,
        );
        this.cacheFrame(cacheKey, imageBitmap, mediaId);

        sample.close();
      }
    } finally {
      input[Symbol.dispose]?.();
    }
  }

  /**
   * Gets supported video and audio codecs for encoding and decoding.
   *
   * @returns CodecSupport with lists of decodable and encodable codecs
   */
  async getSupportedCodecs(): Promise<VideoCodecSupport> {
    this.ensureInitialized();

    const { getEncodableVideoCodecs, getEncodableAudioCodecs } =
      this.mediabunny!;

    try {
      const [videoEncode, audioEncode] = await Promise.all([
        getEncodableVideoCodecs(),
        getEncodableAudioCodecs(),
      ]);

      return {
        decode: ["avc", "hevc", "vp8", "vp9", "av1"], // Common decodable codecs
        encode: [...videoEncode, ...audioEncode],
        hardware: true, // WebCodecs typically uses hardware acceleration
      };
    } catch {
      return {
        decode: [],
        encode: [],
        hardware: false,
      };
    }
  }

  /**
   * Checks if a video format MIME type is supported for playback.
   *
   * @param mimeType - MIME type to check (e.g., "video/mp4")
   * @returns true if the format is supported, false otherwise
   */
  isFormatSupported(mimeType: string): boolean {
    const supportedFormats = [
      "video/mp4",
      "video/webm",
      "video/quicktime",
      "video/x-matroska",
    ];
    return supportedFormats.includes(mimeType);
  }

  /**
   * Returns all available video filters for effects.
   *
   * @returns Array of filter definitions
   */
  getAvailableFilters(): FilterDefinition[] {
    return [
      {
        type: "brightness",
        name: "Brightness",
        category: "color",
        gpuAccelerated: true,
      },
      {
        type: "contrast",
        name: "Contrast",
        category: "color",
        gpuAccelerated: true,
      },
      {
        type: "saturation",
        name: "Saturation",
        category: "color",
        gpuAccelerated: true,
      },
      {
        type: "hue",
        name: "Hue Rotation",
        category: "color",
        gpuAccelerated: true,
      },
      { type: "blur", name: "Blur", category: "blur", gpuAccelerated: true },
      {
        type: "sharpen",
        name: "Sharpen",
        category: "blur",
        gpuAccelerated: true,
      },
      {
        type: "vignette",
        name: "Vignette",
        category: "stylize",
        gpuAccelerated: true,
      },
      {
        type: "grain",
        name: "Film Grain",
        category: "stylize",
        gpuAccelerated: true,
      },
      {
        type: "chromaKey",
        name: "Chroma Key",
        category: "keying",
        gpuAccelerated: true,
      },
    ];
  }

  /**
   * Applies a filter effect to a rendered frame.
   *
   * @param frame - ImageBitmap to filter
   * @param filter - Effect configuration to apply
   * @returns Filtered ImageBitmap
   */
  async applyFilter(frame: ImageBitmap, filter: Effect): Promise<ImageBitmap> {
    const canvas = new OffscreenCanvas(frame.width, frame.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) return frame;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    ctx.drawImage(frame, 0, 0);
    const filterString = this.buildFilterString(filter);
    if (filterString) {
      ctx.filter = filterString;
      ctx.drawImage(canvas, 0, 0);
    }

    return createImageBitmap(canvas);
  }

  private buildFilterString(filter: Effect): string {
    if (!filter.enabled) return "";

    const params = filter.params as Record<string, number>;

    switch (filter.type) {
      case "brightness":
        return `brightness(${1 + (params.value || 0)})`;
      case "contrast":
        return `contrast(${params.value || 1})`;
      case "saturation":
        return `saturate(${params.value || 1})`;
      case "hue":
        return `hue-rotate(${params.rotation || 0}deg)`;
      case "blur":
        return `blur(${params.radius || 0}px)`;
      default:
        return "";
    }
  }

  /**
   * Disposes of resources and cleans up the engine.
   * Call when the engine is no longer needed to free memory.
   */
  dispose(): void {
    this.clearCache();
    this.clearVideoElementCache();
    for (const bitmap of this.staticImageCache.values()) {
      try { bitmap.close(); } catch {}
    }
    this.staticImageCache.clear();
    this.compositeCanvas = null;
    this.compositeCtx = null;
    this.decodeCanvas = null;
    this.decodeCtx = null;
    this.preloadQueue = [];
    this.initialized = false;
    this.mediabunny = null;
    // Holds a WebGL2 context and its textures; leaking one per export eventually
    // hits the browser's context limit and every later grade fails to initialize.
    this.colorGradingEngine?.dispose();
    this.colorGradingEngine = null;
  }
}
let videoEngineInstance: VideoEngine | null = null;

/**
 * Gets or creates the singleton VideoEngine instance.
 * Does not initialize the engine - call initialize() separately.
 *
 * @returns The VideoEngine singleton instance
 */
export function getVideoEngine(): VideoEngine {
  if (!videoEngineInstance) {
    videoEngineInstance = new VideoEngine();
  }
  return videoEngineInstance;
}

/**
 * Gets the VideoEngine singleton and initializes it.
 * Use this for a single-call initialization pattern.
 *
 * @returns Promise resolving to initialized VideoEngine
 */
export async function initializeVideoEngine(): Promise<VideoEngine> {
  const engine = getVideoEngine();
  await engine.initialize();
  return engine;
}
