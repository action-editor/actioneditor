export type UpscaleQuality = "fast" | "balanced" | "quality";

export interface UpscalingSettings {
  enabled: boolean;
  quality: UpscaleQuality;
  sharpening: number;
}

export const DEFAULT_UPSCALING_SETTINGS: UpscalingSettings = {
  enabled: false,
  quality: "balanced",
  sharpening: 0.3,
};

export interface VideoExportSettings {
  format: "mp4" | "webm" | "mov";
  codec: "h264" | "h265" | "vp8" | "vp9" | "av1" | "prores";
  proresProfile?: "proxy" | "lt" | "standard" | "hq" | "4444" | "4444xq";
  width: number;
  height: number;
  frameRate: number;
  bitrate: number;
  bitrateMode: "cbr" | "vbr";
  quality: number;
  keyframeInterval: number;
  audioSettings: AudioExportSettings;
  colorDepth?: 8 | 10 | 12;
  pixelFormat?: "yuv420" | "yuv422" | "yuv444" | "rgb";
  upscaling?: UpscalingSettings;
  /**
   * Write untouched source video by copying its packets instead of encoding
   * it again (copy-join-plan.ts). Off unless asked for.
   *  - "auto":   copy when the source already is what was asked for (size,
   *              codec, and a bitrate no more than half again the request).
   *  - "source": copy whenever the timeline allows, taking the source's own
   *              size, frame rate and bitrate over the ones asked for.
   * When no copy is possible the export runs as it always has.
   */
  copyJoin?: "off" | "auto" | "source";
  /**
   * Keep the chunks a copy join encodes and take them back on the next export
   * of the same project (export-chunk-store.ts). On unless set to false.
   */
  copyJoinCache?: boolean;
}

export interface AudioExportSettings {
  format: "mp3" | "wav" | "aac" | "flac" | "ogg";
  sampleRate: 44100 | 48000 | 96000;
  bitDepth: 16 | 24 | 32;
  bitrate: number;
  channels: 1 | 2;
  /**
   * Normalise the programme to this loudness (ITU-R BS.1770, LUFS) with sample
   * peaks held under the ceiling (dBFS). Unset leaves the mix as rendered.
   */
  loudness?: { targetLufs: number; ceilingDb: number };
}

export interface ImageExportSettings {
  format: "jpg" | "png" | "webp";
  quality: number;
  width: number;
  height: number;
}

export interface SequenceExportSettings extends ImageExportSettings {
  startFrame: number;
  endFrame: number;
  namingPattern: string;
}

/**
 * Animated GIF is an *image* export in the menu, not a video codec — silent,
 * looping, and short. The legacy `"gif"` export type mapped to WebM VP9 and was
 * hidden; this one actually writes `image/gif` bytes.
 */
export interface GifExportSettings {
  width: number;
  height: number;
  frameRate: number;
  startTime: number;
  endTime: number;
  /** Loop forever (GIF `repeat: 0`) vs play once. */
  loop: boolean;
  /** Palette size, 2-256. Fewer colours is a smaller file. */
  colors: number;
  /** Floyd-Steinberg-ish dithering is not worth the cost at these sizes. */
  dither: boolean;
}

/**
 * A GIF that is minutes long is megabytes per second of playback and is never
 * what someone means by "export a GIF". The dialog and MCP both clamp here.
 */
export const MAX_GIF_DURATION_SECONDS = 15;
/** Beyond this long edge a GIF grows faster than it gets better. */
export const GIF_SIZE_WARNING_LONG_EDGE = 720;
export const GIF_FRAME_RATE_OPTIONS = [8, 12, 15, 24] as const;

export const DEFAULT_GIF_SETTINGS: GifExportSettings = {
  width: 640,
  height: 360,
  frameRate: 12,
  startTime: 0,
  endTime: 5,
  loop: true,
  colors: 256,
  dither: false,
};

/**
 * Pull a requested GIF range back inside the timeline and the 15s cap.
 *
 * Order matters: clamp the start into the timeline first, then cap the length,
 * so asking for 0-60s of a 20s timeline yields 0-15s rather than an empty range.
 */
export function clampGifExportRange(
  startTime: number,
  endTime: number,
  timelineDuration: number,
  maxDuration: number = MAX_GIF_DURATION_SECONDS,
): { startTime: number; endTime: number } {
  const duration =
    Number.isFinite(timelineDuration) && timelineDuration > 0
      ? timelineDuration
      : maxDuration;

  let start = Number.isFinite(startTime) ? Math.max(0, startTime) : 0;
  if (start >= duration) start = Math.max(0, duration - maxDuration);

  let end = Number.isFinite(endTime) ? endTime : start + maxDuration;
  if (end > duration) end = duration;
  if (end <= start) end = Math.min(duration, start + maxDuration);
  if (end - start > maxDuration) end = start + maxDuration;

  return { startTime: start, endTime: end };
}

export interface ExportProgress {
  readonly phase:
    | "preparing"
    | "rendering"
    | "encoding"
    | "muxing"
    | "complete";
  readonly progress: number;
  readonly estimatedTimeRemaining: number;
  readonly currentFrame: number;
  readonly totalFrames: number;
  readonly bytesWritten: number;
  readonly currentBitrate: number;
}

export interface ExportPreset {
  id: string;
  name: string;
  description: string;
  settings: VideoExportSettings | AudioExportSettings | ImageExportSettings;
  category: "social" | "broadcast" | "web" | "archive" | "custom";
}

export interface ExportError {
  code: ExportErrorCode;
  message: string;
  phase: ExportProgress["phase"];
  frameNumber?: number;
  recoverable: boolean;
}

export type ExportErrorCode =
  | "ENCODER_INIT_FAILED"
  | "FRAME_ENCODE_FAILED"
  | "AUDIO_ENCODE_FAILED"
  | "MUXER_ERROR"
  | "DISK_FULL"
  | "CANCELLED"
  | "TIMEOUT"
  | "MEMORY_EXCEEDED"
  | "UNSUPPORTED_CODEC"
  | "INVALID_SETTINGS"
  /** A clip's kind is not registered here; nothing is encoded. */
  | "MISSING_CLIP_KIND";

export interface ExportResult {
  success: boolean;
  blob?: Blob;
  error?: ExportError;
  stats?: ExportStats;
  /** Video exports: what was written, which can be less than what was asked. */
  output?: ExportOutputInfo;
}

/**
 * The video `exportVideo` wrote, as opposed to the one it was asked for. The
 * encoder ceiling (export-size.ts `planVideoExportCap`) and the ProRes remap
 * change the request on the way in, and before this nothing reported it: a
 * "4k" render of a four-minute timeline came back labelled 3840×2160 while the
 * file was 1920×1080.
 */
export interface ExportOutputInfo {
  width: number;
  height: number;
  frameRate: number;
  /** Frames encoded. */
  totalFrames: number;
  /** The video track's length: totalFrames / frameRate. */
  durationSec: number;
  codec: VideoExportSettings["codec"];
  format: VideoExportSettings["format"];
  /** Video bitrate the encoder was given, kbps (scaled down with a capped size). */
  bitrateKbps: number;
  /** True when anything here differs from `requested`. */
  capped: boolean;
  /** One line per rule that changed the request, e.g. "videos over 2 minutes export at up to 1080p30". */
  capReasons: string[];
  /** Set when source video was copied rather than encoded: seconds of each. */
  copyJoin?: {
    copiedSec: number;
    renderedSec: number;
    joins: number;
    /** Of renderedSec, the seconds taken from chunks an earlier export saved. */
    reusedSec?: number;
    /** Set when the sound was written as copied and mixed packets: seconds of each. */
    audio?: { copiedSec: number; mixedSec: number; reusedSec: number };
  };
  requested: {
    width: number;
    height: number;
    frameRate: number;
    codec: VideoExportSettings["codec"];
    format: VideoExportSettings["format"];
    bitrateKbps: number;
  };
}

export interface ExportStats {
  duration: number;
  framesRendered: number;
  averageSpeed: number;
  fileSize: number;
  averageBitrate: number;
  /** Frames rendered again because their first GPU readback failed (pipelined export). */
  readbackRetries?: number;
  /** The first few of those failures: frame, try, seconds into the export, error. */
  readbackRetryLog?: string[];
}

export const DEFAULT_VIDEO_SETTINGS: VideoExportSettings = {
  format: "mp4",
  codec: "h264",
  width: 1920,
  height: 1080,
  frameRate: 30,
  bitrate: 5000, // 5 Mbps - good quality for 1080p web video
  bitrateMode: "cbr",
  quality: 80,
  keyframeInterval: 60, // 2 seconds at 30fps
  audioSettings: {
    format: "aac",
    sampleRate: 48000,
    bitDepth: 16,
    bitrate: 192,
    channels: 2,
  },
};

export const DEFAULT_AUDIO_SETTINGS: AudioExportSettings = {
  format: "mp3",
  sampleRate: 48000,
  bitDepth: 16,
  bitrate: 320,
  channels: 2,
};

export const DEFAULT_IMAGE_SETTINGS: ImageExportSettings = {
  format: "jpg",
  quality: 90,
  width: 1920,
  height: 1080,
};

export const VIDEO_QUALITY_PRESETS = {
  "4k-high": {
    width: 3840,
    height: 2160,
    bitrate: 80000,
    frameRate: 30,
    quality: 95,
  },
  "4k": {
    width: 3840,
    height: 2160,
    bitrate: 50000,
    frameRate: 30,
    quality: 90,
  },
  "4k-60": {
    width: 3840,
    height: 2160,
    bitrate: 65000,
    frameRate: 60,
    quality: 90,
  },
  "1080p-high": {
    width: 1920,
    height: 1080,
    bitrate: 25000,
    frameRate: 30,
    quality: 95,
  },
  "1080p": {
    width: 1920,
    height: 1080,
    bitrate: 15000,
    frameRate: 30,
    quality: 85,
  },
  "1080p-60": {
    width: 1920,
    height: 1080,
    bitrate: 24000,
    frameRate: 60,
    quality: 90,
  },
  "720p": {
    width: 1280,
    height: 720,
    bitrate: 8000,
    frameRate: 30,
    quality: 80,
  },
  "480p": {
    width: 854,
    height: 480,
    bitrate: 4000,
    frameRate: 30,
    quality: 75,
  },
} as const;

export const PRORES_BITRATES = {
  proxy: { "1080p": 45000, "4k": 180000 },
  lt: { "1080p": 100000, "4k": 400000 },
  standard: { "1080p": 150000, "4k": 600000 },
  hq: { "1080p": 220000, "4k": 880000 },
  "4444": { "1080p": 330000, "4k": 1320000 },
  "4444xq": { "1080p": 500000, "4k": 2000000 },
} as const;

export const CODEC_MAP = {
  h264: "avc",
  h265: "hevc",
  vp8: "vp8",
  vp9: "vp9",
  av1: "av1",
  prores: "prores",
} as const;
