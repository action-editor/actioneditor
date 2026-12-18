export type AspectRatioPreset =
  | "16:9"
  | "9:16"
  | "1:1"
  | "4:5"
  | "4:3"
  | "21:9"
  | "custom";

export type PlatformPreset =
  | "youtube"
  | "tiktok"
  | "instagram-reels"
  | "instagram-feed"
  | "instagram-stories"
  | "youtube-shorts"
  | "facebook"
  | "twitter"
  | "linkedin";

export interface AspectRatioConfig {
  name: string;
  ratio: number;
  width: number;
  height: number;
  platform?: PlatformPreset;
}

/** Simple quality tier — maps to the short edge of the output. */
export type OutputQuality = "4k" | "1440p" | "1080p" | "720p" | "auto";

/**
 * Base height (short edge) for each quality tier.
 * Actual dimensions are computed as: shortEdge × ratio for landscape,
 * shortEdge / ratio for portrait.
 */
export const QUALITY_BASE_HEIGHTS: Record<Exclude<OutputQuality, "auto">, number> = {
  "4k": 2160,
  "1440p": 1440,
  "1080p": 1080,
  "720p": 720,
};

export const ASPECT_RATIO_PRESETS: Record<
  AspectRatioPreset,
  AspectRatioConfig
> = {
  "16:9": {
    name: "Landscape (16:9)",
    ratio: 16 / 9,
    width: 1920,
    height: 1080,
  },
  "9:16": { name: "Portrait (9:16)", ratio: 9 / 16, width: 1080, height: 1920 },
  "1:1": { name: "Square (1:1)", ratio: 1, width: 1080, height: 1080 },
  "4:5": { name: "Portrait (4:5)", ratio: 4 / 5, width: 1080, height: 1350 },
  "4:3": { name: "Classic (4:3)", ratio: 4 / 3, width: 1440, height: 1080 },
  "21:9": {
    name: "Cinematic (21:9)",
    ratio: 21 / 9,
    // 2520, not the 2560 of an "ultrawide" monitor: 2560x1080 is 64:27, so the
    // crop computed from `ratio` would be stretched into it.
    width: 2520,
    height: 1080,
  },
  custom: { name: "Custom", ratio: 16 / 9, width: 1920, height: 1080 },
};

export const PLATFORM_PRESETS: Record<PlatformPreset, AspectRatioConfig> = {
  youtube: {
    name: "YouTube",
    ratio: 16 / 9,
    width: 1920,
    height: 1080,
    platform: "youtube",
  },
  tiktok: {
    name: "TikTok",
    ratio: 9 / 16,
    width: 1080,
    height: 1920,
    platform: "tiktok",
  },
  "instagram-reels": {
    name: "Instagram Reels",
    ratio: 9 / 16,
    width: 1080,
    height: 1920,
    platform: "instagram-reels",
  },
  "instagram-feed": {
    name: "Instagram Feed",
    ratio: 1,
    width: 1080,
    height: 1080,
    platform: "instagram-feed",
  },
  "instagram-stories": {
    name: "Instagram Stories",
    ratio: 9 / 16,
    width: 1080,
    height: 1920,
    platform: "instagram-stories",
  },
  "youtube-shorts": {
    name: "YouTube Shorts",
    ratio: 9 / 16,
    width: 1080,
    height: 1920,
    platform: "youtube-shorts",
  },
  facebook: {
    name: "Facebook",
    ratio: 16 / 9,
    width: 1920,
    height: 1080,
    platform: "facebook",
  },
  twitter: {
    name: "Twitter/X",
    ratio: 16 / 9,
    width: 1920,
    height: 1080,
    platform: "twitter",
  },
  linkedin: {
    name: "LinkedIn",
    ratio: 16 / 9,
    width: 1920,
    height: 1080,
    platform: "linkedin",
  },
};

export interface DetectedFace {
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
}

export interface ReframeKeyframe {
  time: number;
  cropX: number;
  cropY: number;
  cropWidth: number;
  cropHeight: number;
  scale: number;
  /** True if this keyframe's crop was expanded to include detected text */
  textExpanded?: boolean;
  /** True if a text line still crosses the crop edge at the expansion cap */
  textClipped?: boolean;
}

/** How to fill gaps when crop is expanded for text-awareness */
export type ExpandedFillMode = "blur" | "black";

export interface ReframeSettings {
  targetAspectRatio: AspectRatioPreset;
  customRatio?: number;
  trackingSpeed: number;
  padding: number;
  smoothing: number;
  followSubject: boolean;
  centerBias: number;
  /** Output quality tier. Defaults to "auto". */
  outputQuality?: OutputQuality;
  /**
   * Maximum text-aware crop expansion as a fraction (0 = disabled, 0.25 = 25%).
   * When text is detected at the crop edges, the crop widens by up to this
   * amount to include the text. Defaults to 0.25.
   */
  textAwareExpansion?: number;
  /** How to fill the gaps created by an expanded crop. Defaults to "blur". */
  expandedFillMode?: ExpandedFillMode;
}

export const DEFAULT_REFRAME_SETTINGS: ReframeSettings = {
  targetAspectRatio: "9:16",
  trackingSpeed: 0.5,
  padding: 0.1,
  smoothing: 0.8,
  followSubject: true,
  centerBias: 0.3,
  outputQuality: "auto",
  textAwareExpansion: 0.25,
  expandedFillMode: "blur",
};

/**
 * A text line box from the vision index. `time` is seconds from the start of
 * the analyzed window; the box is in this video's pixels.
 */
export interface IndexedTextRegion {
  time: number;
  /** End of a text span. Unset for single-still rows. */
  endTime?: number;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  /** Set or backdrop text. From span length when known, else markPersistentText. */
  persistent?: boolean;
}

/** Overlap needed for two stills' boxes to be the same piece of text. */
const PERSISTENT_IOU = 0.75;
/** Other stills that must repeat a box before it counts as set text. */
const PERSISTENT_REPEATS = 3;

function boxIou(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  return inter / (a.width * a.height + b.width * b.height - inter);
}

/**
 * Captions and titles change box every few seconds. A box that holds still
 * across several index stills is a sign, backdrop, or watermark.
 */
export function markPersistentText(regions: IndexedTextRegion[]): IndexedTextRegion[] {
  return regions.map((r) => {
    if (r.persistent !== undefined) return r;
    const times = new Set<number>();
    for (const o of regions) {
      if (o.time === r.time || times.has(o.time)) continue;
      if (boxIou(r, o) >= PERSISTENT_IOU) times.add(o.time);
    }
    return { ...r, persistent: times.size >= PERSISTENT_REPEATS };
  });
}

export function textClippedRatio(keyframes: ReframeKeyframe[]): number {
  if (!keyframes.length) return 0;
  return keyframes.filter((k) => k.textClipped).length / keyframes.length;
}

/** Single-still rows are 2s apart; text is assumed present between bracketing stills. */
const INDEXED_TEXT_WINDOW_SEC = 2;
/** Spans are sampled at 2 fps; half a step either side of a span. */
const INDEXED_SPAN_MARGIN_SEC = 0.25;

/** Index text on screen at `time`: spans that cover it, or bracketing stills. */
export function indexedTextAt(
  regions: IndexedTextRegion[],
  time: number,
): import("./text-region-detector").TextRegion[] {
  const out: import("./text-region-detector").TextRegion[] = [];
  for (const r of regions) {
    const active = r.endTime !== undefined
      ? time >= r.time - INDEXED_SPAN_MARGIN_SEC && time <= r.endTime + INDEXED_SPAN_MARGIN_SEC
      : Math.abs(r.time - time) < INDEXED_TEXT_WINDOW_SEC;
    if (!active) continue;
    out.push({
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      confidence: r.confidence,
      frameIndex: Math.round(r.time * 30),
      persistent: r.persistent,
    });
  }
  return out;
}

/**
 * Move, then grow, one axis of a crop so text it touches is whole. Text that
 * the crop does not touch is left out. The face stays in frame. `clipped` is
 * true when even the largest allowed crop still cuts a text line.
 */
export function fitAxisToText(opts: {
  start: number;
  length: number;
  extent: number;
  text: Array<[number, number]>;
  face?: [number, number] | null;
  maxExpansion: number;
}): { start: number; length: number; clipped: boolean; changed: boolean } {
  let start = opts.start;
  let length = opts.length;
  const maxLength = Math.min(opts.extent, opts.length * (1 + Math.max(0, opts.maxExpansion)));
  let clipped = false;
  let changed = false;
  for (let pass = 0; pass < 3; pass++) {
    const end = start + length;
    const touching = opts.text.filter(([lo, hi]) => lo < end && hi > start);
    const cut = touching.some(([lo, hi]) => lo < start - 0.5 || hi > end + 0.5);
    if (!cut) break;
    let lo = Math.min(...touching.map((t) => t[0]));
    let hi = Math.max(...touching.map((t) => t[1]));
    if (opts.face) {
      lo = Math.min(lo, opts.face[0]);
      hi = Math.max(hi, opts.face[1]);
    }
    lo = Math.max(0, lo);
    hi = Math.min(opts.extent, hi);
    const need = hi - lo;
    if (need > length) {
      const grown = Math.min(need, maxLength);
      if (grown > length) {
        length = grown;
        changed = true;
      }
      if (need > length + 0.5) clipped = true;
    }
    let next = need <= length
      ? Math.min(Math.max(start, hi - length), lo)
      : (lo + hi) / 2 - length / 2;
    // Text that cannot fit never pushes the face out of frame.
    if (opts.face && need > length) {
      next = Math.min(Math.max(next, opts.face[1] - length), opts.face[0]);
    }
    const clamped = Math.max(0, Math.min(next, opts.extent - length));
    if (Math.abs(clamped - start) > 0.5) changed = true;
    start = clamped;
    if (clipped) break;
  }
  return { start, length, clipped, changed };
}

export interface ReframeResult {
  keyframes: ReframeKeyframe[];
  outputWidth: number;
  outputHeight: number;
  success: boolean;
  message?: string;
  /** Summary of detected text regions (if text-aware reframing was active) */
  textRegions?: import("./text-region-detector").TextRegion[];
  /** Where text boxes came from: the vision index, or the edge heuristic. */
  textSource?: "index" | "heuristic";
  /** Share of keyframes where a text line could not fit in the allowed crop. */
  textClippedRatio?: number;
  /** Jitter score: 0 = perfectly stable, higher = more jittery crop motion. */
  jitterScore?: number;
  /** True if the jitter score exceeds the threshold and zoomed-out fallback is recommended. */
  jittery?: boolean;
}

type ProgressCallback = (progress: number, message: string) => void;

export class AutoReframeEngine {
  private canvas: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;
  private initialized = false;
  private faceCache: Map<number, DetectedFace[]> = new Map();
  private faceDetector: import("./face-detector-provider").FaceDetectorProvider | null = null;
  private textTimelineCache: import("./text-region-detector").TextDetectionResult | null = null;
  private indexedTextCache: IndexedTextRegion[] | null = null;

  /** Text active at `time` (clip seconds): index boxes first, else the heuristic. */
  private activeTextAt(
    time: number,
    expansion: number,
  ): import("./text-region-detector").TextRegion[] | undefined {
    if (expansion <= 0) return undefined;
    if (this.indexedTextCache) {
      const hits = indexedTextAt(this.indexedTextCache, time);
      return hits.length ? hits : undefined;
    }
    for (const range of this.textTimelineCache?.textTimeRanges ?? []) {
      if (time >= range.startTime && time <= range.endTime) return range.regions;
    }
    return undefined;
  }

  async initialize(onProgress?: ProgressCallback): Promise<void> {
    if (this.initialized) return;

    onProgress?.(10, "Initializing auto-reframe engine...");

    this.canvas = new OffscreenCanvas(1920, 1080);
    this.ctx = this.canvas.getContext("2d");

    // Initialize face detection provider
    onProgress?.(30, "Loading face detection model...");
    try {
      const { createFaceDetector } = await import("./face-detector-provider");
      this.faceDetector = await createFaceDetector();
      console.log(`[AutoReframeEngine] Face detector: ${this.faceDetector.name}`);
    } catch (err) {
      console.warn("[AutoReframeEngine] Face detector init failed, using fallback:", err);
      const { FallbackFaceDetectorProvider } = await import("./face-detector-provider");
      this.faceDetector = new FallbackFaceDetectorProvider();
      await this.faceDetector.initialize();
    }

    onProgress?.(100, "Auto-reframe engine ready");
    this.initialized = true;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  async analyzeClip(
    frames: ImageBitmap[],
    frameRate: number,
    settings: ReframeSettings,
    onProgress?: ProgressCallback,
  ): Promise<ReframeResult> {
    if (!this.initialized || !this.ctx) {
      return {
        keyframes: [],
        outputWidth: 1920,
        outputHeight: 1080,
        success: false,
        message: "Engine not initialized",
      };
    }

    const sourceWidth = frames[0]?.width || 1920;
    const sourceHeight = frames[0]?.height || 1080;
    const targetConfig = this.getTargetConfig(settings, sourceWidth, sourceHeight);
    const keyframes: ReframeKeyframe[] = [];

    onProgress?.(0, "Analyzing video frames...");

    let lastCropX = 0;
    let lastCropY = 0;

    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      const time = i / frameRate;
      const progress = Math.round((i / frames.length) * 100);

      onProgress?.(progress, `Analyzing frame ${i + 1}/${frames.length}`);

      const faces = await this.detectFaces(frame, i);

      const crop = this.calculateOptimalCrop(
        sourceWidth,
        sourceHeight,
        targetConfig.ratio,
        faces,
        settings,
        lastCropX,
        lastCropY,
      );

      lastCropX = crop.x;
      lastCropY = crop.y;

      keyframes.push({
        time,
        cropX: crop.x,
        cropY: crop.y,
        cropWidth: crop.width,
        cropHeight: crop.height,
        scale: 1,
      });
    }

    const smoothedKeyframes = this.smoothKeyframes(
      keyframes,
      settings.smoothing,
    );

    onProgress?.(100, "Analysis complete");

    return {
      keyframes: smoothedKeyframes,
      outputWidth: targetConfig.width,
      outputHeight: targetConfig.height,
      success: true,
    };
  }

  /**
   * Analyze a clip directly from a <video> element.
   * Seeks through the video, grabs frames via createImageBitmap, detects faces,
   * and produces reframe keyframes.
   *
   * Frame sampling: only detects faces every `sampleInterval` frames and
   * interpolates between detections to reduce analysis time by 60-80%.
   */
  async analyzeClipFromVideo(
    video: HTMLVideoElement,
    settings: ReframeSettings,
    onProgress?: ProgressCallback,
    options?: {
      /** Sample every N frames (default: 5) */
      sampleInterval?: number;
      /** Start time in seconds (default: 0) */
      startTime?: number;
      /** End time in seconds (default: video.duration) */
      endTime?: number;
      /** Audio buffer for speaker tracking (optional) */
      audioBuffer?: AudioBuffer;
      /**
       * Text boxes from the vision index, times relative to `startTime`. When
       * set (even empty) the edge heuristic is skipped.
       */
      textRegions?: IndexedTextRegion[];
    },
  ): Promise<ReframeResult> {
    if (!this.initialized) {
      return {
        keyframes: [],
        outputWidth: 1920,
        outputHeight: 1080,
        success: false,
        message: "Engine not initialized",
      };
    }

    // Clear caches from any previous analysis to prevent cross-segment pollution
    this.faceCache.clear();
    this.textTimelineCache = null;
    this.indexedTextCache = options?.textRegions
      ? markPersistentText(options.textRegions)
      : null;
    const indexedText = this.indexedTextCache;

    const frameRate = 30;
    const sampleInterval = options?.sampleInterval ?? 5;
    const startTime = options?.startTime ?? 0;
    const endTime = options?.endTime ?? video.duration;
    const duration = endTime - startTime;
    const totalFrames = Math.ceil(duration * frameRate);
    const sourceWidth = video.videoWidth || 1920;
    const sourceHeight = video.videoHeight || 1080;
    const targetConfig = this.getTargetConfig(settings, sourceWidth, sourceHeight);

    onProgress?.(0, "Extracting video frames...");

    // Phase 1: Extract frames + detect faces + detect text (sampled)
    const faceTimeline: DetectedFace[][] = [];
    const sampledFaces: Map<number, DetectedFace[]> = new Map();

    // Text-aware reframing
    const textExpansion = settings.textAwareExpansion ?? 0.25;
    let textDetector: import("./text-region-detector").TextRegionDetector | null = null;
    if (textExpansion > 0 && !indexedText) {
      try {
        const { TextRegionDetector } = await import("./text-region-detector");
        textDetector = new TextRegionDetector();
      } catch (err) {
        console.warn("[AutoReframeEngine] Text detection unavailable, skipping:", err);
      }
    }
    const sampledTextRegions: Map<number, import("./text-region-detector").TextRegion[]> = new Map();

    for (let i = 0; i < totalFrames; i += sampleInterval) {
      const time = startTime + i / frameRate;
      const progress = Math.round((i / totalFrames) * 60);
      onProgress?.(progress, `Detecting faces: frame ${i + 1}/${totalFrames}`);

      // Seek and grab frame
      video.currentTime = time;
      await new Promise<void>((resolve) => {
        const handler = () => { video.removeEventListener("seeked", handler); resolve(); };
        video.addEventListener("seeked", handler);
        // Fallback timeout
        setTimeout(resolve, 500);
      });

      try {
        const bitmap = await createImageBitmap(video);
        const faces = await this.detectFaces(bitmap, i);
        sampledFaces.set(i, faces);
        // Text detection on the same sampled frames (no extra seeking)
        if (textDetector) {
          const textRegions = textDetector.detectTextRegions(bitmap, i);
          if (textRegions.length > 0) {
            sampledTextRegions.set(i, textRegions);
          }
        }
        bitmap.close();
      } catch {
        sampledFaces.set(i, []);
      }
    }

    // Interpolate faces for non-sampled frames
    for (let i = 0; i < totalFrames; i++) {
      if (sampledFaces.has(i)) {
        faceTimeline.push(sampledFaces.get(i)!);
      } else {
        // Find nearest sampled frames
        const prevSample = Math.floor(i / sampleInterval) * sampleInterval;
        const nextSample = Math.min(prevSample + sampleInterval, totalFrames - 1);
        const prevFaces = sampledFaces.get(prevSample) ?? [];
        const nextFaces = sampledFaces.get(nextSample) ?? prevFaces;

        // Linear interpolation between sampled face positions
        const t = (i - prevSample) / Math.max(1, nextSample - prevSample);
        const interpolated = this.interpolateFaces(prevFaces, nextFaces, t);
        faceTimeline.push(interpolated);
      }
    }

    onProgress?.(60, "Building speaker timeline...");

    // Phase 2: Speaker tracking (if audio is available)
    let speakerPanTimeline: number[] | undefined;
    if (options?.audioBuffer && settings.followSubject) {
      try {
        const { analyzeSpeechEnergy, correlateSpeakersWithFaces, buildSpeakerPanTimeline } =
          await import("./speaker-tracking");
        const speechEnergy = await analyzeSpeechEnergy(options.audioBuffer, frameRate);
        const speakerSegments = correlateSpeakersWithFaces(
          speechEnergy, faceTimeline, frameRate,
        );
        speakerPanTimeline = buildSpeakerPanTimeline(speakerSegments, totalFrames, frameRate);
      } catch (err) {
        console.warn("[AutoReframeEngine] Speaker tracking failed:", err);
      }
    }

    onProgress?.(65, "Analyzing text regions...");

    // Phase 2b: Build text timeline
    let textTimeline: import("./text-region-detector").TextDetectionResult | null = null;
    if (textDetector && sampledTextRegions.size > 0) {
      textTimeline = textDetector.buildTextTimeline(
        sampledTextRegions, frameRate, sampleInterval,
      );
      console.log(
        `[AutoReframeEngine] Detected ${textTimeline.textTimeRanges.length} text time range(s) ` +
        `(${textTimeline.regions.length} total regions)`,
      );
    }
    this.textTimelineCache = textTimeline;

    onProgress?.(70, "Computing crop keyframes...");

    // Phase 3: Compute crop keyframes
    const keyframes: ReframeKeyframe[] = [];
    const textByFrame: Array<import("./text-region-detector").TextRegion[] | undefined> = [];
    let lastCropX = 0;
    let lastCropY = 0;

    for (let i = 0; i < totalFrames; i++) {
      const time = i / frameRate;
      let faces = faceTimeline[i] || [];

      // If we have speaker pan data, prioritize the active speaker's face
      if (speakerPanTimeline && speakerPanTimeline[i] >= 0 && faces.length > 1) {
        const activeSpeaker = speakerPanTimeline[i];
        if (activeSpeaker < faces.length) {
          // Put the active speaker first so calculateOptimalCrop prioritizes it
          const reordered = [faces[activeSpeaker], ...faces.filter((_, idx) => idx !== activeSpeaker)];
          // Boost active speaker's confidence
          reordered[0] = { ...reordered[0], confidence: Math.max(reordered[0].confidence, 0.95) };
          faces = reordered;
        }
      }

      const activeTextRegions = this.activeTextAt(time, textExpansion);
      textByFrame.push(activeTextRegions);

      const crop = this.calculateOptimalCrop(
        sourceWidth, sourceHeight, targetConfig.ratio,
        faces, settings, lastCropX, lastCropY,
        activeTextRegions,
      );

      lastCropX = crop.x;
      lastCropY = crop.y;

      keyframes.push({
        time,
        cropX: crop.x,
        cropY: crop.y,
        cropWidth: crop.width,
        cropHeight: crop.height,
        scale: 1,
        textExpanded: crop.textExpanded,
        textClipped: crop.textClipped,
      });

      if (i % 30 === 0) {
        const progress = 70 + Math.round((i / totalFrames) * 25);
        onProgress?.(progress, `Computing crop: ${Math.round((i / totalFrames) * 100)}%`);
      }
    }

    const smoothedKeyframes = this.refitTextAfterSmoothing(
      this.smoothKeyframes(keyframes, settings.smoothing),
      textByFrame, sourceWidth, sourceHeight,
    );

    // Measure jitter to determine if face-tracking crop is too choppy
    const jitterScore = this.measureJitter(smoothedKeyframes);
    const jittery = jitterScore >= 0.8;
    if (jittery) {
      console.log(
        `[AutoReframeEngine] High jitter detected (score: ${jitterScore.toFixed(2)}) — ` +
        `zoomed-out fallback recommended`,
      );
    }

    onProgress?.(100, "Analysis complete");

    return {
      keyframes: smoothedKeyframes,
      outputWidth: targetConfig.width,
      outputHeight: targetConfig.height,
      success: true,
      textRegions: textTimeline?.regions,
      textSource: indexedText ? "index" : textTimeline ? "heuristic" : undefined,
      textClippedRatio: textClippedRatio(smoothedKeyframes),
      jitterScore,
      jittery,
    };
  }

  /**
   * Run face detection once, then compute crop keyframes for multiple target ratios.
   * Returns a Map from each ratio to its ReframeResult.
   */
  async analyzeForMultipleRatios(
    video: HTMLVideoElement,
    ratios: AspectRatioPreset[],
    settings: ReframeSettings,
    onProgress?: ProgressCallback,
    options?: {
      sampleInterval?: number;
      startTime?: number;
      endTime?: number;
      audioBuffer?: AudioBuffer;
      textRegions?: IndexedTextRegion[];
    },
  ): Promise<Map<AspectRatioPreset, ReframeResult>> {
    const results = new Map<AspectRatioPreset, ReframeResult>();

    if (!this.initialized) {
      for (const ratio of ratios) {
        results.set(ratio, {
          keyframes: [], outputWidth: 1920, outputHeight: 1080,
          success: false, message: "Engine not initialized",
        });
      }
      return results;
    }

    // Run analysis for the first ratio (does the heavy face detection)
    const primarySettings = { ...settings, targetAspectRatio: ratios[0] };
    onProgress?.(0, `Analyzing for ${ratios.length} aspect ratios...`);

    const primaryResult = await this.analyzeClipFromVideo(
      video, primarySettings,
      (p, msg) => onProgress?.(Math.round(p * 0.6), msg),
      options,
    );
    results.set(ratios[0], primaryResult);

    // For subsequent ratios, reuse the cached face data and just recompute crops
    const frameRate = 30;
    const startTime = options?.startTime ?? 0;
    const endTime = options?.endTime ?? video.duration;
    const totalFrames = Math.ceil((endTime - startTime) * frameRate);
    const sourceWidth = video.videoWidth || 1920;
    const sourceHeight = video.videoHeight || 1080;

    for (let ri = 1; ri < ratios.length; ri++) {
      const ratio = ratios[ri];
      const ratioSettings = { ...settings, targetAspectRatio: ratio };
      const targetConfig = this.getTargetConfig(ratioSettings, sourceWidth, sourceHeight);

      const progressBase = 60 + Math.round((ri / ratios.length) * 35);
      onProgress?.(progressBase, `Computing crop for ${ratio}...`);

      const keyframes: ReframeKeyframe[] = [];
      const textByFrame: Array<import("./text-region-detector").TextRegion[] | undefined> = [];
      let lastCropX = 0;
      let lastCropY = 0;

      for (let i = 0; i < totalFrames; i++) {
        const time = i / frameRate;
        const faces = this.faceCache.get(i) ?? [];

        // Reuse the primary pass's text (index boxes or heuristic timeline)
        const activeTextRegions = this.activeTextAt(
          time, ratioSettings.textAwareExpansion ?? 0.25,
        );
        textByFrame.push(activeTextRegions);

        const crop = this.calculateOptimalCrop(
          sourceWidth, sourceHeight, targetConfig.ratio,
          faces, ratioSettings, lastCropX, lastCropY,
          activeTextRegions,
        );

        lastCropX = crop.x;
        lastCropY = crop.y;

        keyframes.push({
          time, cropX: crop.x, cropY: crop.y,
          cropWidth: crop.width, cropHeight: crop.height, scale: 1,
          textExpanded: crop.textExpanded,
          textClipped: crop.textClipped,
        });
      }

      const smoothedKfs = this.refitTextAfterSmoothing(
        this.smoothKeyframes(keyframes, settings.smoothing),
        textByFrame, sourceWidth, sourceHeight,
      );
      const jScore = this.measureJitter(smoothedKfs);
      results.set(ratio, {
        keyframes: smoothedKfs,
        outputWidth: targetConfig.width,
        outputHeight: targetConfig.height,
        success: true,
        textSource: primaryResult.textSource,
        textClippedRatio: textClippedRatio(smoothedKfs),
        jitterScore: jScore,
        jittery: jScore >= 0.8,
      });
    }

    onProgress?.(100, `Analysis complete for ${ratios.length} ratios`);
    return results;
  }

  async reframeFrame(
    frame: ImageBitmap,
    keyframe: ReframeKeyframe,
    outputWidth: number,
    outputHeight: number,
  ): Promise<ImageBitmap> {
    if (!this.ctx || !this.canvas) {
      return frame;
    }

    this.canvas.width = outputWidth;
    this.canvas.height = outputHeight;

    this.ctx.drawImage(
      frame,
      keyframe.cropX,
      keyframe.cropY,
      keyframe.cropWidth,
      keyframe.cropHeight,
      0,
      0,
      outputWidth,
      outputHeight,
    );

    return createImageBitmap(this.canvas);
  }

  private getTargetConfig(
    settings: ReframeSettings,
    sourceWidth?: number,
    sourceHeight?: number,
  ): AspectRatioConfig {
    // Get base config for the ratio
    let config: AspectRatioConfig;
    if (settings.targetAspectRatio === "custom" && settings.customRatio) {
      const ratio = settings.customRatio;
      if (ratio >= 1) {
        config = {
          name: "Custom",
          ratio,
          width: 1920,
          height: Math.round(1920 / ratio),
        };
      } else {
        config = {
          name: "Custom",
          ratio,
          width: Math.round(1080 * ratio),
          height: 1080,
        };
      }
    } else {
      config = { ...ASPECT_RATIO_PRESETS[settings.targetAspectRatio] };
    }

    // Resolve quality tier
    let quality = settings.outputQuality ?? "auto";
    if (quality === "auto") {
      quality = resolveAutoQuality(sourceWidth, sourceHeight);
    }

    // Apply quality tier scaling
    if (quality !== "1080p") {
      const baseHeight = QUALITY_BASE_HEIGHTS[quality];
      // Scale so the short edge matches the quality tier
      if (config.ratio >= 1) {
        // Landscape / square: height is the short edge
        config.height = baseHeight;
        config.width = Math.round(baseHeight * config.ratio);
      } else {
        // Portrait: width is the short edge
        config.width = baseHeight;
        config.height = Math.round(baseHeight / config.ratio);
      }
    }

    return config;
  }

  private async detectFaces(
    frame: ImageBitmap,
    frameIndex: number,
  ): Promise<DetectedFace[]> {
    if (this.faceCache.has(frameIndex)) {
      return this.faceCache.get(frameIndex)!;
    }

    let faces: DetectedFace[];
    if (this.faceDetector) {
      faces = await this.faceDetector.detect(frame);
    } else {
      // Fallback: center guess
      faces = [{
        x: frame.width * 0.3, y: frame.height * 0.2,
        width: frame.width * 0.4, height: frame.height * 0.5,
        confidence: 0.2,
      }];
    }

    this.faceCache.set(frameIndex, faces);
    return faces;
  }

  /**
   * Interpolate face positions between two sampled frames.
   */
  private interpolateFaces(
    prevFaces: DetectedFace[],
    nextFaces: DetectedFace[],
    t: number,
  ): DetectedFace[] {
    if (prevFaces.length === 0) return nextFaces;
    if (nextFaces.length === 0) return prevFaces;

    const maxFaces = Math.max(prevFaces.length, nextFaces.length);
    const result: DetectedFace[] = [];

    for (let i = 0; i < maxFaces; i++) {
      const prev = prevFaces[Math.min(i, prevFaces.length - 1)];
      const next = nextFaces[Math.min(i, nextFaces.length - 1)];

      result.push({
        x: prev.x + (next.x - prev.x) * t,
        y: prev.y + (next.y - prev.y) * t,
        width: prev.width + (next.width - prev.width) * t,
        height: prev.height + (next.height - prev.height) * t,
        confidence: prev.confidence + (next.confidence - prev.confidence) * t,
      });
    }

    return result;
  }

  private calculateOptimalCrop(
    sourceWidth: number,
    sourceHeight: number,
    targetRatio: number,
    faces: DetectedFace[],
    settings: ReframeSettings,
    lastCropX: number,
    lastCropY: number,
    textRegions?: import("./text-region-detector").TextRegion[],
  ): {
    x: number;
    y: number;
    width: number;
    height: number;
    textExpanded?: boolean;
    textClipped?: boolean;
  } {
    const sourceRatio = sourceWidth / sourceHeight;

    let cropWidth: number;
    let cropHeight: number;

    if (sourceRatio > targetRatio) {
      cropHeight = sourceHeight;
      cropWidth = cropHeight * targetRatio;
    } else {
      cropWidth = sourceWidth;
      cropHeight = cropWidth / targetRatio;
    }

    let targetX = (sourceWidth - cropWidth) / 2;
    let targetY = (sourceHeight - cropHeight) / 2;

    if (settings.followSubject && faces.length > 0) {
      const mainFace = faces.reduce((a, b) =>
        a.width * a.height * a.confidence > b.width * b.height * b.confidence
          ? a
          : b,
      );

      const faceCenterX = mainFace.x + mainFace.width / 2;
      const faceCenterY = mainFace.y + mainFace.height / 2;

      const paddingOffset = settings.padding * Math.min(cropWidth, cropHeight);

      targetX = faceCenterX - cropWidth / 2 + paddingOffset * 0;
      targetY = faceCenterY - cropHeight * 0.35;

      targetX =
        targetX * (1 - settings.centerBias) +
        ((sourceWidth - cropWidth) / 2) * settings.centerBias;
      targetY =
        targetY * (1 - settings.centerBias) +
        ((sourceHeight - cropHeight) / 2) * settings.centerBias;
    }

    targetX = Math.max(0, Math.min(targetX, sourceWidth - cropWidth));
    targetY = Math.max(0, Math.min(targetY, sourceHeight - cropHeight));

    if (lastCropX !== 0 || lastCropY !== 0) {
      const smoothFactor = settings.trackingSpeed;
      targetX = lastCropX + (targetX - lastCropX) * smoothFactor;
      targetY = lastCropY + (targetY - lastCropY) * smoothFactor;
    }

    // ── Text-aware fit ────────────────────────────────────────────────
    const maxExpansion = settings.textAwareExpansion ?? 0.25;
    if (maxExpansion > 0 && textRegions && textRegions.length > 0) {
      const mainFace = settings.followSubject && faces.length > 0
        ? faces.reduce((a, b) =>
          a.width * a.height * a.confidence > b.width * b.height * b.confidence ? a : b)
        : null;
      const fitted = this.fitText(
        { x: targetX, y: targetY, width: cropWidth, height: cropHeight },
        sourceWidth, sourceHeight, textRegions, mainFace, maxExpansion,
      );
      return {
        x: Math.round(fitted.x),
        y: Math.round(fitted.y),
        width: Math.round(fitted.width),
        height: Math.round(fitted.height),
        textExpanded: fitted.width > cropWidth + 0.5 || fitted.height > cropHeight + 0.5,
        textClipped: fitted.clipped,
      };
    }

    return {
      x: Math.round(targetX),
      y: Math.round(targetY),
      width: Math.round(cropWidth),
      height: Math.round(cropHeight),
    };
  }

  /**
   * Fit all text when it fits. Otherwise fit overlay text only: set text that
   * cannot fit is not worth a wider crop. `clipped` means overlay text is cut.
   */
  private fitText(
    crop: { x: number; y: number; width: number; height: number },
    sourceW: number,
    sourceH: number,
    textRegions: import("./text-region-detector").TextRegion[],
    face: DetectedFace | null,
    maxExpansion: number,
  ): { x: number; y: number; width: number; height: number; clipped: boolean } {
    const all = this.fitCropToText(crop, sourceW, sourceH, textRegions, face, maxExpansion);
    if (!all.clipped) return all;
    const overlay = textRegions.filter((r) => !r.persistent);
    if (overlay.length === textRegions.length) return all;
    if (!overlay.length) return { ...crop, clipped: false };
    return this.fitCropToText(crop, sourceW, sourceH, overlay, face, maxExpansion);
  }

  /**
   * Pan, then widen or heighten the crop, so every text line it touches is
   * whole. Growing one axis keeps the other, so the renderer letterboxes
   * (blur or black fill) instead of zooming in.
   */
  private fitCropToText(
    crop: { x: number; y: number; width: number; height: number },
    sourceW: number,
    sourceH: number,
    textRegions: import("./text-region-detector").TextRegion[],
    face: DetectedFace | null,
    maxExpansion: number,
  ): { x: number; y: number; width: number; height: number; clipped: boolean } {
    const overlapsY = (r: { y: number; height: number }) =>
      r.y < crop.y + crop.height && r.y + r.height > crop.y;
    const fx = fitAxisToText({
      start: crop.x,
      length: crop.width,
      extent: sourceW,
      text: textRegions.filter(overlapsY).map((r) => [r.x, r.x + r.width] as [number, number]),
      face: face ? [face.x, face.x + face.width] : null,
      maxExpansion,
    });
    const overlapsX = (r: { x: number; width: number }) =>
      r.x < fx.start + fx.length && r.x + r.width > fx.start;
    const fy = fitAxisToText({
      start: crop.y,
      length: crop.height,
      extent: sourceH,
      text: textRegions.filter(overlapsX).map((r) => [r.y, r.y + r.height] as [number, number]),
      face: face ? [face.y, face.y + face.height] : null,
      maxExpansion,
    });
    return {
      x: fx.start,
      y: fy.start,
      width: fx.length,
      height: fy.length,
      clipped: fx.clipped || fy.clipped,
    };
  }

  /**
   * Smoothing averages crop positions and can slide a fitted crop back over a
   * text line. Pan those keyframes back (no further growth) after smoothing.
   */
  private refitTextAfterSmoothing(
    keyframes: ReframeKeyframe[],
    textByFrame: Array<import("./text-region-detector").TextRegion[] | undefined>,
    sourceW: number,
    sourceH: number,
  ): ReframeKeyframe[] {
    return keyframes.map((kf, i) => {
      const regions = textByFrame[i];
      if (!regions?.length) return kf;
      const fitted = this.fitText(
        { x: kf.cropX, y: kf.cropY, width: kf.cropWidth, height: kf.cropHeight },
        sourceW, sourceH, regions, null, 0,
      );
      return {
        ...kf,
        cropX: Math.round(fitted.x),
        cropY: Math.round(fitted.y),
        textClipped: Boolean(kf.textClipped || fitted.clipped),
      };
    });
  }

  private smoothKeyframes(
    keyframes: ReframeKeyframe[],
    smoothing: number,
  ): ReframeKeyframe[] {
    if (keyframes.length < 3 || smoothing === 0) return keyframes;

    const smoothed: ReframeKeyframe[] = [];
    const windowSize = Math.max(3, Math.round(smoothing * 10));

    for (let i = 0; i < keyframes.length; i++) {
      const start = Math.max(0, i - Math.floor(windowSize / 2));
      const end = Math.min(keyframes.length, i + Math.ceil(windowSize / 2));

      let sumX = 0,
        sumY = 0;
      let count = 0;

      for (let j = start; j < end; j++) {
        sumX += keyframes[j].cropX;
        sumY += keyframes[j].cropY;
        count++;
      }

      smoothed.push({
        ...keyframes[i],
        cropX: Math.round(sumX / count),
        cropY: Math.round(sumY / count),
      });
    }

    return smoothed;
  }

  getKeyframeAtTime(
    keyframes: ReframeKeyframe[],
    time: number,
  ): ReframeKeyframe {
    if (keyframes.length === 0) {
      return {
        time: 0,
        cropX: 0,
        cropY: 0,
        cropWidth: 1920,
        cropHeight: 1080,
        scale: 1,
      };
    }

    if (time <= keyframes[0].time) return keyframes[0];
    if (time >= keyframes[keyframes.length - 1].time)
      return keyframes[keyframes.length - 1];

    for (let i = 0; i < keyframes.length - 1; i++) {
      if (time >= keyframes[i].time && time < keyframes[i + 1].time) {
        const t =
          (time - keyframes[i].time) /
          (keyframes[i + 1].time - keyframes[i].time);
        return this.interpolateKeyframes(keyframes[i], keyframes[i + 1], t);
      }
    }

    return keyframes[keyframes.length - 1];
  }

  private interpolateKeyframes(
    a: ReframeKeyframe,
    b: ReframeKeyframe,
    t: number,
  ): ReframeKeyframe {
    const ease = t * t * (3 - 2 * t);
    return {
      time: a.time + (b.time - a.time) * t,
      cropX: Math.round(a.cropX + (b.cropX - a.cropX) * ease),
      cropY: Math.round(a.cropY + (b.cropY - a.cropY) * ease),
      cropWidth: Math.round(a.cropWidth + (b.cropWidth - a.cropWidth) * ease),
      cropHeight: Math.round(
        a.cropHeight + (b.cropHeight - a.cropHeight) * ease,
      ),
      scale: a.scale + (b.scale - a.scale) * ease,
    };
  }

  /**
   * Measure jitter in a set of keyframes by computing the coefficient of
   * variation (stddev / mean) of the frame-to-frame crop velocity.
   *
   * A low score (< 0.5) means the crop moves smoothly. A high score (> 0.8)
   * means the crop is jerking back and forth — typical of multi-speaker
   * content where face detection alternates between distant subjects.
   *
   * @returns Jitter score (0 = perfectly stable, higher = more jittery)
   */
  measureJitter(keyframes: ReframeKeyframe[]): number {
    if (keyframes.length < 3) return 0;

    const velocities: number[] = [];
    for (let i = 1; i < keyframes.length; i++) {
      const dt = keyframes[i].time - keyframes[i - 1].time;
      if (dt <= 0) continue;
      const dx = keyframes[i].cropX - keyframes[i - 1].cropX;
      const dy = keyframes[i].cropY - keyframes[i - 1].cropY;
      velocities.push(Math.sqrt(dx * dx + dy * dy) / dt);
    }

    if (velocities.length < 2) return 0;

    const mean = velocities.reduce((a, b) => a + b, 0) / velocities.length;
    if (mean < 0.5) return 0; // Essentially no movement — not jittery

    const variance =
      velocities.reduce((sum, v) => sum + (v - mean) ** 2, 0) /
      velocities.length;
    const stddev = Math.sqrt(variance);

    // Coefficient of variation: stddev / mean
    // Also factor in direction reversals (sign changes in dx) which indicate
    // back-and-forth jerking
    let reversals = 0;
    for (let i = 2; i < keyframes.length; i++) {
      const prevDx = keyframes[i - 1].cropX - keyframes[i - 2].cropX;
      const currDx = keyframes[i].cropX - keyframes[i - 1].cropX;
      if ((prevDx > 0 && currDx < 0) || (prevDx < 0 && currDx > 0)) {
        reversals++;
      }
    }
    const reversalRate = reversals / (keyframes.length - 2);

    // Combine CV and reversal rate. Reversals are weighted heavily because
    // rapid back-and-forth is the most visually jarring motion.
    const cv = stddev / mean;
    return cv * 0.4 + reversalRate * 3.0;
  }

  clearCache(): void {
    this.faceCache.clear();
    this.textTimelineCache = null;
    this.indexedTextCache = null;
  }

  dispose(): void {
    this.canvas = null;
    this.ctx = null;
    this.faceCache.clear();
    this.textTimelineCache = null;
    this.indexedTextCache = null;
    if (this.faceDetector) {
      this.faceDetector.dispose();
      this.faceDetector = null;
    }
    this.initialized = false;
  }
}

let autoReframeEngineInstance: AutoReframeEngine | null = null;

export function getAutoReframeEngine(): AutoReframeEngine | null {
  return autoReframeEngineInstance;
}

export function initializeAutoReframeEngine(): AutoReframeEngine {
  if (!autoReframeEngineInstance) {
    autoReframeEngineInstance = new AutoReframeEngine();
  }
  return autoReframeEngineInstance;
}

export function disposeAutoReframeEngine(): void {
  if (autoReframeEngineInstance) {
    autoReframeEngineInstance.dispose();
    autoReframeEngineInstance = null;
  }
}

/**
 * Resolve "auto" quality to the best matching tier based on source resolution.
 * Picks the highest quality tier whose base height doesn't exceed the source's
 * short edge. This ensures we never upscale beyond the source material.
 *
 * Examples:
 *  - 3840×2160 → "4k"   (short edge 2160 ≥ 2160)
 *  - 1920×1080 → "1080p" (short edge 1080 ≥ 1080)
 *  - 1280×720  → "720p"  (short edge 720 ≥ 720)
 *  - 2560×1440 → "1440p" (short edge 1440 ≥ 1440)
 *  - 1600×900  → "720p"  (short edge 900 < 1080, falls to 720)
 */
export function resolveAutoQuality(
  sourceWidth?: number,
  sourceHeight?: number,
): Exclude<OutputQuality, "auto"> {
  if (!sourceWidth || !sourceHeight) return "1080p";

  // Short edge = the smaller dimension of the source
  const shortEdge = Math.min(sourceWidth, sourceHeight);

  // Walk tiers from highest to lowest, pick the first that fits
  const tiers: Array<Exclude<OutputQuality, "auto">> = ["4k", "1440p", "1080p", "720p"];
  for (const tier of tiers) {
    if (shortEdge >= QUALITY_BASE_HEIGHTS[tier]) {
      return tier;
    }
  }

  // Source is smaller than 720p — use 720p anyway (lowest tier)
  return "720p";
}
