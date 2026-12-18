import { assetUrl } from "../utils/asset-origin";
import type { ExportProgress } from "../export/types";
type FFmpegInstance = {
  load(options?: {
    coreURL?: string;
    wasmURL?: string;
    workerURL?: string;
  }): Promise<void>;
  writeFile(name: string, data: Uint8Array | string): Promise<void>;
  readFile(name: string): Promise<Uint8Array>;
  deleteFile(name: string): Promise<void>;
  listDir(path: string): Promise<{ name: string; isDir: boolean }[]>;
  exec(args: string[]): Promise<number>;
  on(
    event: string,
    callback: (data: { progress: number; time?: number }) => void,
  ): void;
  off(
    event: string,
    callback?: (data: { progress: number; time?: number }) => void,
  ): void;
  terminate(): void;
};

export interface ProxySettings {
  scale: number;
  preset: "ultrafast" | "fast" | "medium";
  crf: number;
  audioBitrate: number;
  maxWidth?: number;
  maxHeight?: number;
  /** Video bitrate for the WebAssembly proxy (VP8). */
  videoBitrate?: string;
}

export const PROXY_PRESETS: Record<"low" | "medium" | "high", ProxySettings> = {
  low: {
    scale: 0.25,
    preset: "ultrafast",
    crf: 32,
    audioBitrate: 96,
    maxWidth: 960,
    maxHeight: 540,
    videoBitrate: "1M",
  },
  medium: {
    scale: 0.5,
    preset: "fast",
    crf: 28,
    audioBitrate: 128,
    maxWidth: 1280,
    maxHeight: 720,
    videoBitrate: "2500k",
  },
  high: {
    scale: 0.75,
    preset: "medium",
    crf: 23,
    audioBitrate: 192,
    maxWidth: 1920,
    maxHeight: 1080,
    videoBitrate: "5M",
  },
};

export const PROXY_THRESHOLDS = {
  /** Minimum pixel count to trigger proxy (4K = 3840 * 2160) */
  minPixelCount: 3840 * 2160,
  minDuration: 600,
  minFileSize: 500 * 1024 * 1024,
};

export interface TranscodeOptions {
  format?: "webm" | "mp4";
  /**
   * "h264" is made only by the computer's own FFmpeg (the desktop app): the
   * WebAssembly FFmpeg has no H.264 encoder (see H264_UNAVAILABLE).
   * "libvpx-vp9" crashes ffmpeg.wasm 0.12 (memory access out of bounds) past
   * about a second of video, in every build including the npm one; "libvpx"
   * (VP8) is what the WebAssembly paths use.
   */
  videoCodec?: "libvpx" | "libvpx-vp9" | "h264";
  audioCodec?: "libopus" | "aac";
  videoBitrate?: string;
  audioBitrate?: string;
  enableRowMt?: boolean;
}

const DEFAULT_TRANSCODE_OPTIONS: Required<TranscodeOptions> = {
  format: "webm",
  videoCodec: "libvpx",
  audioCodec: "libopus",
  videoBitrate: "2M",
  audioBitrate: "128k",
  enableRowMt: true,
};

/**
 * Conversions a program on the computer does in place of the WebAssembly
 * FFmpeg below (the desktop app). Each call answers null when it cannot do
 * the work, and the WebAssembly path then runs as it always has.
 */
export type NativeMediaOperation =
  | "compatible-mp4"
  | "proxy-low"
  | "proxy-medium"
  | "proxy-high"
  | "frame-jpg"
  | "frame-png";

export interface NativeMediaConverter {
  convert(
    operation: NativeMediaOperation,
    file: Blob,
    params?: Record<string, string>,
  ): Promise<Blob | null>;
  join(segments: Blob[], format: "mp4" | "webm"): Promise<Blob | null>;
}

let nativeConverter: NativeMediaConverter | null = null;

/** Hand over (or with null, take away) the computer's own converter. */
export function setNativeMediaConverter(
  converter: NativeMediaConverter | null,
): void {
  nativeConverter = converter;
}

async function tryNative(
  run: (converter: NativeMediaConverter) => Promise<Blob | null>,
): Promise<Blob | null> {
  if (!nativeConverter) return null;
  try {
    const out = await run(nativeConverter);
    return out && out.size > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * VP8 at a bitrate, tuned for speed: the WebAssembly encoder runs on one core
 * or few. VP8, not VP9: libvpx-vp9 crashes ffmpeg.wasm past about a second of
 * video (TranscodeOptions.videoCodec).
 */
function vp8Fast(bitrate: string): string[] {
  return ["-c:v", "libvpx", "-b:v", bitrate, "-deadline", "realtime", "-cpu-used", "8", "-pix_fmt", "yuv420p"];
}

/** The preset whose numbers these settings are, or null for settings of the caller's own. */
export function proxyPresetNameFor(
  settings: ProxySettings,
): "low" | "medium" | "high" | null {
  for (const name of ["low", "medium", "high"] as const) {
    const preset = PROXY_PRESETS[name];
    if (
      preset.scale === settings.scale &&
      preset.preset === settings.preset &&
      preset.crf === settings.crf &&
      preset.audioBitrate === settings.audioBitrate &&
      preset.maxWidth === settings.maxWidth &&
      preset.maxHeight === settings.maxHeight
    ) {
      return name;
    }
  }
  return null;
}

/**
 * The WebAssembly FFmpeg is built without an H.264 encoder. H.264 in a browser
 * comes from the browser's own encoder (WebCodecs, through MediaBunny), whose
 * patent licence the browser maker holds; a copy compiled into our wasm would
 * carry none. When neither that nor the desktop app's FFmpeg can make it, the
 * caller gets this error, or a WebM from the methods that offer one.
 */
export const H264_UNAVAILABLE =
  "This browser cannot make H.264 (MP4) video. Use Chrome, Edge or Safari, or the desktop app.";

function reportDone(onProgress?: (progress: ExportProgress) => void): void {
  onProgress?.({
    phase: "complete",
    progress: 1,
    currentFrame: 0,
    totalFrames: 0,
    estimatedTimeRemaining: 0,
    bytesWritten: 0,
    currentBitrate: 0,
  });
}

export class FFmpegFallback {
  private ffmpeg: FFmpegInstance | null = null;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private progressCallback:
    | ((data: { progress: number; time?: number }) => void)
    | null = null;

  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.loading) return this.loading;

    this.loading = this.doLoad();
    await this.loading;
  }

  private async doLoad(): Promise<void> {
    try {
      const { FFmpeg } = await import("@ffmpeg/ffmpeg");
      const { toBlobURL } = await import("@ffmpeg/util");

      this.ffmpeg = new FFmpeg() as unknown as FFmpegInstance;

      const useMultiThread = typeof crossOriginIsolated !== "undefined" && crossOriginIsolated;
      // Self-hosted (scripts/sync-extension-assets.mjs) so it doesn't depend on
      // unpkg at runtime — that datacenter fetch breaks on the headless worker.
      // Root-relative resolves against the app origin in-page and in-worker.
      // (With an asset origin set, against that. Every file is fetched into a
      // blob below, so another origin only has to allow the fetch.)
      const baseURL = assetUrl(useMultiThread
        ? "/lib/ffmpeg-core/mt"
        : "/lib/ffmpeg-core/st");

      if (useMultiThread) {
        const [coreURL, wasmURL, workerURL] = await Promise.all([
          toBlobURL(`${baseURL}/ffmpeg-core.js`, "text/javascript"),
          toBlobURL(`${baseURL}/ffmpeg-core.wasm`, "application/wasm"),
          toBlobURL(`${baseURL}/ffmpeg-core.worker.js`, "text/javascript"),
        ]);

        await this.ffmpeg.load({
          coreURL,
          wasmURL,
          workerURL,
        });
      } else {
        const [coreURL, wasmURL] = await Promise.all([
          toBlobURL(`${baseURL}/ffmpeg-core.js`, "text/javascript"),
          toBlobURL(`${baseURL}/ffmpeg-core.wasm`, "application/wasm"),
        ]);

        await this.ffmpeg.load({
          coreURL,
          wasmURL,
        });
      }

      this.loaded = true;
    } catch (error) {
      this.loading = null;
      console.error("[FFmpeg] Load error:", error);

      throw new Error(
        `Failed to load FFmpeg.wasm: ${
          error instanceof Error ? error.message : "Unknown error"
        }`,
      );
    }
  }

  isLoaded(): boolean {
    return this.loaded && this.ffmpeg !== null;
  }

  private ensureLoaded(): void {
    if (!this.ffmpeg || !this.loaded) {
      throw new Error("FFmpeg not loaded. Call load() first.");
    }
  }

  private async fileToUint8Array(file: File | Blob): Promise<Uint8Array> {
    const arrayBuffer = await file.arrayBuffer();
    return new Uint8Array(arrayBuffer);
  }

  private async cleanupFiles(filenames: string[]): Promise<void> {
    if (!this.ffmpeg) return;

    for (const filename of filenames) {
      try {
        await this.ffmpeg.deleteFile(filename);
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  private setupProgressTracking(
    onProgress?: (progress: ExportProgress) => void,
    totalDuration?: number,
  ): void {
    if (!this.ffmpeg || !onProgress) return;
    if (this.progressCallback) {
      this.ffmpeg.off("progress", this.progressCallback);
    }

    this.progressCallback = ({ progress, time }) => {
      let estimatedTimeRemaining = 0;
      if (totalDuration && time && progress > 0) {
        const elapsedTime = time / 1000000;
        const rate = elapsedTime / progress;
        estimatedTimeRemaining = (1 - progress) * rate;
      }

      onProgress({
        phase: progress < 1 ? "encoding" : "complete",
        progress: Math.min(progress, 1),
        currentFrame: 0,
        totalFrames: 0,
        estimatedTimeRemaining,
        bytesWritten: 0,
        currentBitrate: 0,
      });
    };

    this.ffmpeg.on("progress", this.progressCallback);
  }

  private removeProgressTracking(): void {
    if (!this.ffmpeg || !this.progressCallback) return;
    this.ffmpeg.off("progress", this.progressCallback);
    this.progressCallback = null;
  }

  async transcodeToCompatible(
    file: File | Blob,
    onProgress?: (progress: ExportProgress) => void,
    options: TranscodeOptions = {},
  ): Promise<Blob> {
    // The computer's own FFmpeg makes an H.264 MP4, so it takes the call
    // unless the caller asked for WebM or a codec by name.
    const wantsMp4 =
      options.format !== "webm" &&
      (options.videoCodec === undefined || options.videoCodec === "h264") &&
      (options.audioCodec === undefined || options.audioCodec === "aac");
    if (wantsMp4) {
      const native = await tryNative((c) => c.convert("compatible-mp4", file));
      if (native) {
        reportDone(onProgress);
        return native;
      }
    }
    const opts = { ...DEFAULT_TRANSCODE_OPTIONS, ...options };
    if (opts.videoCodec === "h264") throw new Error(H264_UNAVAILABLE);
    await this.load();
    this.ensureLoaded();

    const inputFilename = "input";
    const outputFilename = `output.${opts.format}`;

    try {
      const inputData = await this.fileToUint8Array(file);
      await this.ffmpeg!.writeFile(inputFilename, inputData);
      this.setupProgressTracking(onProgress);
      const audio = ["-c:a", opts.audioCodec, "-b:a", opts.audioBitrate];
      const video = ["-c:v", opts.videoCodec, "-b:v", opts.videoBitrate];
      // Row-based multi-threading is a VP9 option
      if (opts.videoCodec === "libvpx-vp9" && opts.enableRowMt) video.push("-row-mt", "1");
      await this.ffmpeg!.exec(["-i", inputFilename, ...video, ...audio, outputFilename]);

      const data = await this.ffmpeg!.readFile(outputFilename);
      const mimeType = opts.format === "webm" ? "video/webm" : "video/mp4";

      return new Blob([data.buffer as ArrayBuffer], { type: mimeType });
    } finally {
      this.removeProgressTracking();
      await this.cleanupFiles([inputFilename, outputFilename]);
    }
  }

  /** An H.264 MP4 from the desktop app's FFmpeg; elsewhere H264_UNAVAILABLE. */
  async transcodeToMp4(
    file: File | Blob,
    onProgress?: (progress: ExportProgress) => void,
  ): Promise<Blob> {
    return this.transcodeToCompatible(file, onProgress, {
      format: "mp4",
      videoCodec: "h264",
      audioCodec: "aac",
      videoBitrate: "5M",
      audioBitrate: "192k",
    });
  }

  async extractAudioAsWav(file: File | Blob): Promise<Blob> {
    await this.load();
    this.ensureLoaded();

    const inputFilename = "input";
    const outputFilename = "output.wav";

    try {
      const inputData = await this.fileToUint8Array(file);
      await this.ffmpeg!.writeFile(inputFilename, inputData);

      await this.ffmpeg!.exec([
        "-i",
        inputFilename,
        "-vn", // No video
        "-acodec",
        "pcm_f32le", // 32-bit float PCM
        "-ar",
        "48000", // 48kHz sample rate
        "-ac",
        "2", // Stereo
        outputFilename,
      ]);

      const data = await this.ffmpeg!.readFile(outputFilename);
      return new Blob([data.buffer as ArrayBuffer], { type: "audio/wav" });
    } finally {
      await this.cleanupFiles([inputFilename, outputFilename]);
    }
  }

  async generateProxy(
    file: File | Blob,
    settings: Partial<ProxySettings> = {},
    onProgress?: (progress: ExportProgress) => void,
  ): Promise<Blob> {
    const opts: ProxySettings = { ...PROXY_PRESETS.medium, ...settings };
    const presetName = proxyPresetNameFor(opts);
    if (presetName) {
      const native = await tryNative((c) =>
        c.convert(`proxy-${presetName}`, file),
      );
      if (native) {
        reportDone(onProgress);
        return native;
      }
    }
    // The WebAssembly working copy is VP8 in WebM: that FFmpeg has no H.264
    // encoder (H264_UNAVAILABLE).
    await this.load();
    this.ensureLoaded();
    const inputFilename = "input";
    const outputFilename = "proxy.webm";

    try {
      const inputData = await this.fileToUint8Array(file);
      await this.ffmpeg!.writeFile(inputFilename, inputData);
      this.setupProgressTracking(onProgress);
      let scaleFilter: string;
      if (opts.maxWidth && opts.maxHeight) {
        // Scale to fit within max dimensions while maintaining aspect ratio
        scaleFilter = `scale='min(${opts.maxWidth},iw*${opts.scale})':'min(${opts.maxHeight},ih*${opts.scale})':force_original_aspect_ratio=decrease`;
      } else {
        scaleFilter = `scale=iw*${opts.scale}:ih*${opts.scale}`;
      }
      scaleFilter += ",pad=ceil(iw/2)*2:ceil(ih/2)*2";

      const code = await this.ffmpeg!.exec([
        "-y",
        "-i",
        inputFilename,
        "-vf",
        scaleFilter,
        ...vp8Fast(opts.videoBitrate ?? "2500k"),
        "-c:a",
        "libopus",
        "-b:a",
        `${opts.audioBitrate}k`,
        outputFilename,
      ]);
      if (code !== 0) throw new Error(`FFmpeg could not make the working copy (exit ${code})`);

      const data = await this.ffmpeg!.readFile(outputFilename);
      return new Blob([data.buffer as ArrayBuffer], { type: "video/webm" });
    } finally {
      this.removeProgressTracking();
      await this.cleanupFiles([inputFilename, outputFilename]);
    }
  }

  /**
   * The [start, start + duration) window of a file as a short VP8 WebM that
   * starts at 0. The fallback for MediaBunnyEngine.trimToMp4 when the browser
   * cannot encode H.264 itself: this FFmpeg has no H.264 encoder either
   * (H264_UNAVAILABLE), so the cut is WebM.
   */
  async trimToWebm(
    file: File | Blob,
    start: number,
    duration: number,
    includeAudio = true,
  ): Promise<Blob> {
    await this.load();
    this.ensureLoaded();
    const inputFilename = "input";
    const outputFilename = "trim.webm";
    try {
      await this.ffmpeg!.writeFile(inputFilename, await this.fileToUint8Array(file));
      const audio = includeAudio ? ["-c:a", "libopus", "-b:a", "128k"] : ["-an"];
      const code = await this.ffmpeg!.exec([
        "-y", "-ss", String(start), "-i", inputFilename, "-t", String(duration),
        ...vp8Fast("4M"), ...audio, outputFilename,
      ]);
      if (code !== 0) throw new Error(`FFmpeg could not cut the clip (exit ${code})`);
      const data = await this.ffmpeg!.readFile(outputFilename);
      return new Blob([data.buffer as ArrayBuffer], { type: "video/webm" });
    } finally {
      await this.cleanupFiles([inputFilename, outputFilename]);
    }
  }

  async generateProxyWithPreset(
    file: File | Blob,
    preset: "low" | "medium" | "high",
    onProgress?: (progress: ExportProgress) => void,
  ): Promise<Blob> {
    return this.generateProxy(file, PROXY_PRESETS[preset], onProgress);
  }

  async getMetadata(file: File | Blob): Promise<{
    duration: number;
    width: number;
    height: number;
    hasVideo: boolean;
    hasAudio: boolean;
  }> {
    await this.load();
    this.ensureLoaded();

    const inputFilename = "input";

    try {
      const inputData = await this.fileToUint8Array(file);
      await this.ffmpeg!.writeFile(inputFilename, inputData);

      // FFmpeg.wasm doesn't expose ffprobe, so metadata extraction
      // is limited. Use MediaBunny for comprehensive metadata.
      try {
        await this.ffmpeg!.exec(["-i", inputFilename, "-f", "null", "-"]);
      } catch {
        // FFmpeg outputs info to stderr during probe
      }
      return {
        duration: 0,
        width: 0,
        height: 0,
        hasVideo: true,
        hasAudio: true,
      };
    } finally {
      await this.cleanupFiles([inputFilename]);
    }
  }

  shouldUseProxy(metadata: {
    width: number;
    height: number;
    duration: number;
    fileSize?: number;
  }): boolean {
    const pixelCount = metadata.width * metadata.height;
    if (pixelCount >= PROXY_THRESHOLDS.minPixelCount) {
      return true;
    }
    if (metadata.duration >= PROXY_THRESHOLDS.minDuration) {
      return true;
    }
    if (
      metadata.fileSize !== undefined &&
      metadata.fileSize >= PROXY_THRESHOLDS.minFileSize
    ) {
      return true;
    }

    return false;
  }

  getRecommendedProxyPreset(metadata: {
    width: number;
    height: number;
  }): "low" | "medium" | "high" {
    const pixelCount = metadata.width * metadata.height;

    // 8K or higher -> low quality proxy
    if (pixelCount >= 7680 * 4320) {
      return "low";
    }

    // 4K -> medium quality proxy
    if (pixelCount >= 3840 * 2160) {
      return "medium";
    }

    // Lower resolutions -> high quality proxy
    return "high";
  }

  async convertAudio(
    file: File | Blob,
    format: "mp3" | "wav" | "aac" | "ogg",
    options: {
      bitrate?: string;
      sampleRate?: number;
      channels?: number;
    } = {},
  ): Promise<Blob> {
    await this.load();
    this.ensureLoaded();

    const inputFilename = "input";
    const outputFilename = `output.${format}`;

    try {
      const inputData = await this.fileToUint8Array(file);
      await this.ffmpeg!.writeFile(inputFilename, inputData);

      const args = ["-i", inputFilename, "-vn"]; // No video
      switch (format) {
        case "mp3":
          args.push("-c:a", "libmp3lame");
          break;
        case "wav":
          args.push("-c:a", "pcm_s16le");
          break;
        case "aac":
          args.push("-c:a", "aac");
          break;
        case "ogg":
          args.push("-c:a", "libvorbis");
          break;
      }
      if (options.bitrate) {
        args.push("-b:a", options.bitrate);
      }
      if (options.sampleRate) {
        args.push("-ar", options.sampleRate.toString());
      }
      if (options.channels) {
        args.push("-ac", options.channels.toString());
      }

      args.push(outputFilename);

      await this.ffmpeg!.exec(args);

      const data = await this.ffmpeg!.readFile(outputFilename);
      const mimeTypes: Record<string, string> = {
        mp3: "audio/mpeg",
        wav: "audio/wav",
        aac: "audio/aac",
        ogg: "audio/ogg",
      };

      return new Blob([data.buffer as ArrayBuffer], {
        type: mimeTypes[format],
      });
    } finally {
      await this.cleanupFiles([inputFilename, outputFilename]);
    }
  }

  async extractFrame(
    file: File | Blob,
    timestamp: number,
    format: "jpg" | "png" = "jpg",
  ): Promise<Blob> {
    if (Number.isFinite(timestamp)) {
      const native = await tryNative((c) =>
        c.convert(format === "png" ? "frame-png" : "frame-jpg", file, {
          t: Math.max(0, timestamp).toFixed(3),
        }),
      );
      if (native) return native;
    }
    await this.load();
    this.ensureLoaded();

    const inputFilename = "input";
    const outputFilename = `frame.${format}`;

    try {
      const inputData = await this.fileToUint8Array(file);
      await this.ffmpeg!.writeFile(inputFilename, inputData);

      await this.ffmpeg!.exec([
        "-ss",
        timestamp.toString(),
        "-i",
        inputFilename,
        "-vframes",
        "1",
        "-q:v",
        "2", // High quality
        outputFilename,
      ]);

      const data = await this.ffmpeg!.readFile(outputFilename);
      const mimeType = format === "png" ? "image/png" : "image/jpeg";

      return new Blob([data.buffer as ArrayBuffer], { type: mimeType });
    } finally {
      await this.cleanupFiles([inputFilename, outputFilename]);
    }
  }

  async concatenateSegments(
    segments: Blob[],
    format: string = "mp4",
  ): Promise<Blob> {
    const native = await tryNative((c) =>
      c.join(segments, format === "webm" ? "webm" : "mp4"),
    );
    if (native) return native;
    await this.load();
    this.ensureLoaded();

    const filenames: string[] = [];
    const ext = format === "webm" ? "webm" : "mp4";

    for (let i = 0; i < segments.length; i++) {
      const name = `seg_${String(i).padStart(4, "0")}.${ext}`;
      const data = new Uint8Array(await segments[i].arrayBuffer());
      await this.ffmpeg!.writeFile(name, data);
      filenames.push(name);
    }

    let concatList = "";
    for (const name of filenames) {
      concatList += `file '${name}'\n`;
    }
    await this.ffmpeg!.writeFile("concat_list.txt", concatList);

    const outputName = `output.${ext}`;
    await this.ffmpeg!.exec([
      "-f", "concat", "-safe", "0",
      "-i", "concat_list.txt",
      "-c", "copy",
      outputName,
    ]);

    const outputData = await this.ffmpeg!.readFile(outputName);
    const mimeType = format === "webm" ? "video/webm" : "video/mp4";
    const blob = new Blob([outputData.buffer as ArrayBuffer], { type: mimeType });

    await this.cleanupFiles([
      ...filenames,
      "concat_list.txt",
      outputName,
    ]);

    return blob;
  }

  terminate(): void {
    if (this.ffmpeg) {
      this.removeProgressTracking();
      this.ffmpeg.terminate();
      this.ffmpeg = null;
      this.loaded = false;
      this.loading = null;
    }
  }
}
let ffmpegInstance: FFmpegFallback | null = null;

export function getFFmpegFallback(): FFmpegFallback {
  if (!ffmpegInstance) {
    ffmpegInstance = new FFmpegFallback();
  }
  return ffmpegInstance;
}

export function shouldUseProxy(metadata: {
  width: number;
  height: number;
  duration: number;
  fileSize?: number;
}): boolean {
  return getFFmpegFallback().shouldUseProxy(metadata);
}

export function getRecommendedProxyPreset(metadata: {
  width: number;
  height: number;
}): "low" | "medium" | "high" {
  return getFFmpegFallback().getRecommendedProxyPreset(metadata);
}
