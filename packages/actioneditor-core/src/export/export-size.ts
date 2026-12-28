/**
 * export-size.ts — one answer to "how many pixels is this export?"
 *
 * The editor, the export dialog and the MCP render tools all used to size their
 * output separately: the dialog offered a fixed preset dropdown, the toolbar
 * scaled the long edge, and the MCP still tools took `width` and `height` but
 * left the unset axis at the project size, so `width: 1000` on a 16:9 project
 * silently produced a 1000×1080 squash. Everything sizes through
 * `resolveExportDimensions` now, so 1000-wide means the same pixels wherever it
 * is asked for.
 *
 * Quality ids match the MCP `outputQuality` ladder (`scaleRatioToQuality` in
 * lib/bulk-generate/types.ts) rather than the dialog's old "2K" label, and are
 * keyed on the SHORT side so a portrait and a landscape project at "1080p"
 * both get 1080 across the narrow edge.
 */

import { recommendedVideoBitrateKbps } from "../device/encode-probe";

/** Short-side pixel target per quality id. `project` / `auto` keep the canvas. */
export const EXPORT_QUALITY_SHORT_SIDE: Record<string, number> = {
  "480p": 480,
  "720p": 720,
  "1080p": 1080,
  "1440p": 1440,
  "4k": 2160,
};

export type ExportQualityId =
  | "480p"
  | "720p"
  | "1080p"
  | "1440p"
  | "4k"
  | "project"
  | "auto";

/** Ordered for pickers: smallest first, then the pass-through. */
export const EXPORT_QUALITY_IDS: readonly ExportQualityId[] = [
  "480p",
  "720p",
  "1080p",
  "1440p",
  "4k",
  "project",
];

export interface ResolveExportDimensionsOptions {
  /** The canvas the project is authored at. Both must be > 0. */
  projectWidth: number;
  projectHeight: number;
  /** A quality id. Ignored when an explicit width or height is given. */
  quality?: string | null;
  /** Explicit pixels. One axis is enough — the other follows the ratio. */
  width?: number | null;
  height?: number | null;
  /** Round to even pixels. Required by video/GIF encoders; off for stills. */
  even?: boolean;
  /** Clamp the long edge (worker upscale tops out at 3840, for instance). */
  maxLongEdge?: number;
}

export interface ResolvedExportDimensions {
  width: number;
  height: number;
  /** How the size was decided, for UI copy and tool results. */
  source: "explicit" | "width" | "height" | "quality" | "project";
}

const DEFAULT_PROJECT_WIDTH = 1920;
const DEFAULT_PROJECT_HEIGHT = 1080;

function positive(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

/**
 * Round to the NEAREST even pixel rather than always rounding up, so a derived
 * axis stays as close to the true ratio as the encoder allows (1000 wide on
 * 16:9 is 562, not 564).
 */
function round(value: number, even: boolean): number {
  if (!even) return Math.max(1, Math.round(value));
  return Math.max(2, Math.round(value / 2) * 2);
}

/**
 * The pixels an export should be written at.
 *
 * Precedence is explicit pixels, then a quality tier, then the project canvas.
 * A single axis is a legitimate request — "1000 wide" — and the other axis is
 * derived from the project's aspect ratio rather than left at the canvas value.
 */
export function resolveExportDimensions(
  options: ResolveExportDimensionsOptions,
): ResolvedExportDimensions {
  const even = options.even !== false;
  const projectWidth = positive(options.projectWidth) ?? DEFAULT_PROJECT_WIDTH;
  const projectHeight =
    positive(options.projectHeight) ?? DEFAULT_PROJECT_HEIGHT;
  const aspect = projectWidth / projectHeight;

  const width = positive(options.width);
  const height = positive(options.height);

  let resolved: ResolvedExportDimensions;

  if (width && height) {
    // Both axes given: the caller has unlocked the aspect ratio deliberately.
    resolved = {
      width: round(width, even),
      height: round(height, even),
      source: "explicit",
    };
  } else if (width) {
    resolved = {
      width: round(width, even),
      height: round(width / aspect, even),
      source: "width",
    };
  } else if (height) {
    resolved = {
      width: round(height * aspect, even),
      height: round(height, even),
      source: "height",
    };
  } else {
    const shortSide = options.quality
      ? EXPORT_QUALITY_SHORT_SIDE[options.quality]
      : undefined;
    if (shortSide) {
      const factor = shortSide / Math.min(projectWidth, projectHeight);
      resolved = {
        width: round(projectWidth * factor, even),
        height: round(projectHeight * factor, even),
        source: "quality",
      };
    } else {
      resolved = {
        width: round(projectWidth, even),
        height: round(projectHeight, even),
        source: "project",
      };
    }
  }

  const maxLongEdge = positive(options.maxLongEdge);
  if (maxLongEdge) {
    const longEdge = Math.max(resolved.width, resolved.height);
    if (longEdge > maxLongEdge) {
      const factor = maxLongEdge / longEdge;
      resolved = {
        width: round(resolved.width * factor, even),
        height: round(resolved.height * factor, even),
        source: resolved.source,
      };
    }
  }

  return resolved;
}

/**
 * The other axis as the size fields should display it while one is being typed.
 * Returns null when the input is not yet a usable number, so a half-typed
 * field does not flash a nonsense partner value.
 */
export function partnerDimension(
  value: number | string | null | undefined,
  axis: "width" | "height",
  projectWidth: number,
  projectHeight: number,
  even = true,
): number | null {
  const n = positive(value);
  if (!n) return null;
  const resolved = resolveExportDimensions({
    projectWidth,
    projectHeight,
    [axis]: n,
    even,
  } as ResolveExportDimensionsOptions);
  return axis === "width" ? resolved.height : resolved.width;
}

/** Human label for a resolved size, e.g. `1000×562`. */
export function formatDimensions(width: number, height: number): string {
  return `${Math.round(width)}×${Math.round(height)}`;
}

/**
 * Codecs the encoder holds to 1080p because a 4K frame queue in VP9/AV1/HEVC
 * exhausts the tab's memory before the export finishes.
 */
export const MEMORY_INTENSIVE_CODECS: readonly string[] = ["vp9", "av1", "h265"];

/** Past this length the encoder drops to 1080p30 regardless of codec. */
export const LONG_VIDEO_SECONDS = 120;

/** The long-timeline rule, as tool results and the dialog state it. */
export const LONG_VIDEO_CAP_REASON = "videos over 2 minutes export at up to 1080p30";

/** No browser encodes ProRes: settings that name it (saved ones, a preset pack's) are written as H.264. */
export const PRORES_CAP_REASON = "ProRes is written as H.264";

function memoryCodecReason(codec: string): string {
  return `${codec.toUpperCase()} encodes at up to 1080p`;
}

/** Why a file has another codec than the one asked for, as settings name them ("h265"). */
export function codecCapReason(asked: string, written: string): string {
  const name = (codec: string) => codec.toUpperCase().replace(/^H(\d)/, "H.$1");
  return `this browser cannot encode ${name(asked)}, so the video is ${name(written)}`;
}

export interface VideoExportCaps {
  maxWidth: number;
  maxHeight: number;
  maxFrameRate: number;
  /** Why the ceiling is where it is. Empty when nothing is capped. */
  reasons: string[];
}

/**
 * The ceiling `ExportEngine.exportVideo` will actually honour.
 *
 * The engine has always silently rescaled past these, which was invisible when
 * the dialog offered a short preset list. Now that the dialog offers 4K and
 * arbitrary custom pixels — and the source upscale spends GPU minutes reaching
 * them — the picker has to know the same numbers the encoder does, so this is
 * the one place they live.
 */
export function videoExportCaps(options: {
  codec?: string | null;
  durationSec?: number | null;
}): VideoExportCaps {
  const codec = (options.codec ?? "").toLowerCase();
  const durationSec = positive(options.durationSec) ?? 0;
  const heavy = MEMORY_INTENSIVE_CODECS.includes(codec);
  const long = durationSec > LONG_VIDEO_SECONDS;

  const reasons: string[] = [];
  if (heavy) reasons.push(memoryCodecReason(codec));
  if (long) reasons.push(LONG_VIDEO_CAP_REASON);

  return {
    maxWidth: heavy || long ? 1920 : 3840,
    maxHeight: heavy || long ? 1080 : 2160,
    maxFrameRate: long ? 30 : Number.POSITIVE_INFINITY,
    reasons,
  };
}

/**
 * The encoder's pixel ceiling is a long edge and a short edge, not a landscape
 * rectangle. `maxWidth` / `maxHeight` stay landscape-shaped (3840×2160, or
 * 1920×1080 when capped) so existing callers keep a stable pair, and this
 * swaps them for a portrait frame. Treating them as absolute axes is what
 * greyed out 4K on every 9:16 project: 2160×3840 is taller than 2160.
 */
function edgeCaps(caps: VideoExportCaps): {
  maxLongEdge: number;
  maxShortEdge: number;
} {
  return {
    maxLongEdge: Math.max(caps.maxWidth, caps.maxHeight),
    maxShortEdge: Math.min(caps.maxWidth, caps.maxHeight),
  };
}

/**
 * Clamp a requested size to {@link videoExportCaps}, preserving aspect ratio
 * and orientation. `capped` is what the UI needs to explain why it changed
 * the number.
 */
export function applyVideoExportCaps(
  width: number,
  height: number,
  frameRate: number,
  caps: VideoExportCaps,
): { width: number; height: number; frameRate: number; capped: boolean } {
  let w = width;
  let h = height;
  let capped = false;

  const { maxLongEdge, maxShortEdge } = edgeCaps(caps);
  const longEdge = Math.max(w, h);
  const shortEdge = Math.min(w, h);
  if (longEdge > maxLongEdge || shortEdge > maxShortEdge) {
    const scale = Math.min(maxLongEdge / longEdge, maxShortEdge / shortEdge, 1);
    w = round(w * scale, true);
    h = round(h * scale, true);
    capped = true;
  }

  let fps = frameRate;
  if (fps > caps.maxFrameRate) {
    fps = caps.maxFrameRate;
    capped = true;
  }

  return { width: w, height: h, frameRate: fps, capped };
}

export interface VideoExportCapPlan {
  width: number;
  height: number;
  frameRate: number;
  /** True when the ceiling lowered the size or the frame rate. */
  capped: boolean;
  sizeCapped: boolean;
  frameRateCapped: boolean;
  /**
   * The rules that lowered something, one line each. A rule that covers the
   * codec or the length but changed nothing here is left out, so a 720p export
   * of a long video is not told it was capped.
   */
  reasons: string[];
}

/**
 * What an export request will really be written at, and why.
 *
 * `ExportEngine.exportVideo`, the MCP render tools and the export dialog all
 * plan through this. A "4k" render of a four-minute timeline used to report
 * 3840×2160 while the engine wrote 1920×1080, because only the engine applied
 * the ceiling and it told no one.
 */
export function planVideoExportCap(request: {
  width: number;
  height: number;
  frameRate: number;
  codec?: string | null;
  durationSec?: number | null;
}): VideoExportCapPlan {
  const caps = videoExportCaps({
    codec: request.codec,
    durationSec: request.durationSec,
  });
  const fitted = applyVideoExportCaps(
    request.width,
    request.height,
    request.frameRate,
    caps,
  );
  const sizeCapped =
    fitted.width !== request.width || fitted.height !== request.height;
  const frameRateCapped = fitted.frameRate !== request.frameRate;
  const codec = (request.codec ?? "").toLowerCase();
  const long = (positive(request.durationSec) ?? 0) > LONG_VIDEO_SECONDS;

  const reasons: string[] = [];
  if (sizeCapped && MEMORY_INTENSIVE_CODECS.includes(codec)) {
    reasons.push(memoryCodecReason(codec));
  }
  if ((sizeCapped || frameRateCapped) && long) {
    reasons.push(LONG_VIDEO_CAP_REASON);
  }

  return {
    width: fitted.width,
    height: fitted.height,
    frameRate: fitted.frameRate,
    capped: sizeCapped || frameRateCapped,
    sizeCapped,
    frameRateCapped,
    reasons,
  };
}

/**
 * Frames that cover `durationSec` at `frameRate`. Rounded up so a partial last
 * frame of real content is kept, but not for floating-point noise: 3.3 s at
 * 30 fps multiplies out to 99.00000000000001, and a plain ceil encoded a
 * 100th frame past the end of the timeline.
 */
export function exportFrameCount(durationSec: number, frameRate: number): number {
  const frames = durationSec * frameRate;
  if (!Number.isFinite(frames) || frames <= 0) return 0;
  return Math.ceil(frames - 1e-6);
}

/**
 * The top of a size's useful bitrate range (kbps): twice the rate an export of
 * that size is given by default (recommendedVideoBitrateKbps), 0.4 bits per
 * pixel per frame. 24.9 Mbps at 1080p30, above every rate a 1080p export is
 * asked for here: one-click 12, the dialog's default 15, the 1080p presets
 * 5–20, ProRes's H.264 stand-in 25 (which is never scaled).
 */
export function fullQualityBitrateKbps(size: {
  width: number;
  height: number;
  frameRate: number;
}): number {
  return 2 * recommendedVideoBitrateKbps(size.width, size.height, size.frameRate);
}

/**
 * The video bitrate for an export the ceiling made smaller. A rate chosen for
 * the pixels asked is spent on far fewer: a 4K preset's 50 Mbps kept on a
 * 1080p file is about 1.5 GB for four minutes. Above the written size's
 * {@link fullQualityBitrateKbps} it comes down with the pixels × frames
 * written, but not below that top; a rate at or under it (one-click's 12 Mbps,
 * the dialog's 15) is kept as asked, so a capped export is never given less
 * than the same request made at the written size. Never above what was asked.
 */
export function bitrateForCappedExport(
  bitrateKbps: number,
  requested: { width: number; height: number; frameRate: number },
  written: { width: number; height: number; frameRate: number },
): number {
  if (!(bitrateKbps > 0)) return bitrateKbps;
  const work = (s: { width: number; height: number; frameRate: number }) =>
    Math.max(1, s.width) * Math.max(1, s.height) * Math.max(1, s.frameRate);
  const ratio = work(written) / work(requested);
  if (!Number.isFinite(ratio) || ratio >= 1) return bitrateKbps;
  const scaled = Math.round(bitrateKbps * ratio);
  return Math.min(bitrateKbps, Math.max(scaled, fullQualityBitrateKbps(written)));
}

/**
 * The quality id a written size reads as, keyed on the short side like
 * {@link EXPORT_QUALITY_SHORT_SIDE}: 3840×2160 and 2160×3840 are "4k",
 * 1920×1080 is "1080p", and any other short side is named by its pixels.
 */
export function qualityIdForSize(width: number, height: number): string {
  const short = Math.round(Math.min(width, height));
  if (!(short > 0)) return "unknown";
  for (const [id, side] of Object.entries(EXPORT_QUALITY_SHORT_SIDE)) {
    if (side === short) return id;
  }
  return `${short}p`;
}

/** `1920×1080 · 30 fps`, or just the pixels when the rate is unknown. */
export function formatVideoSize(size: {
  width: number;
  height: number;
  frameRate?: number | null;
}): string {
  const fps = size.frameRate && size.frameRate > 0 ? size.frameRate : null;
  if (fps == null) return formatDimensions(size.width, size.height);
  const shown = Math.round(fps * 100) / 100;
  return `${formatDimensions(size.width, size.height)} · ${shown} fps`;
}

/** How far apart two frame rates are before they count as different rates. */
const FRAME_RATE_TOLERANCE = 0.02;

/**
 * Whether two frame rates are different rates rather than one rate read
 * twice: more than 2% apart. A rate measured from a file's timestamps carries
 * their rounding (a WebM counts whole milliseconds: 60 frames at 30 fps were
 * once read as 30.5), and 29.97 is 30 at the NTSC clock; neither is a change.
 * A real one — 60 to 30, 30 to 25, 25 to 24 — is 4% or more. An unknown rate
 * (missing, zero) never differs.
 */
export function frameRatesDiffer(
  a: number | null | undefined,
  b: number | null | undefined,
): boolean {
  if (!(a != null && a > 0) || !(b != null && b > 0)) return false;
  return Math.abs(a - b) / Math.max(a, b) > FRAME_RATE_TOLERANCE;
}

/**
 * One sentence for a file written smaller than it was asked for, or null when
 * it came out as asked: "Exported at 1920×1080 · 30 fps, not the
 * 3840×2160 · 60 fps you chose: videos over 2 minutes export at up to 1080p30."
 */
export function videoReducedNotice(
  requested: { width: number; height: number; frameRate?: number | null },
  written: { width: number; height: number; frameRate?: number | null },
  reasons: readonly string[] = [],
): string | null {
  const sizeChanged =
    Math.round(requested.width) !== Math.round(written.width) ||
    Math.round(requested.height) !== Math.round(written.height);
  const rateChanged = frameRatesDiffer(requested.frameRate, written.frameRate);
  if (!sizeChanged && !rateChanged) return null;
  const why = reasons.length > 0 ? `: ${reasons.join("; ")}` : "";
  return `Exported at ${formatVideoSize(written)}, not the ${formatVideoSize(requested)} you chose${why}.`;
}
