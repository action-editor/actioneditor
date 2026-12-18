/**
 * source-upscale.ts — which footage on the timeline is too small for the export
 * size, and what has to be built to fix it.
 *
 * There are two unrelated upscalers in this codebase and neither one solved the
 * common case on its own:
 *
 * - The export-time Lanczos pass (`UpscalingEngine`) runs on every *composited*
 *   frame, is never written back, and compares the export size to the CANVAS.
 *   A 480p AI clip on a 1080p canvas therefore never triggers it, and a 4K
 *   export re-does the same soft upscale every single time.
 * - The worker Real-ESRGAN job (`editor_upscale_video`) produces a real file,
 *   but it is capped at 45s and its result used to land as a *second* clip.
 *
 * The fix is to compare each video/image source's own pixels to the export size
 * and, once, persist a sharp version of just the window the timeline uses. An
 * hour-long upload cut down to a two-minute clip becomes a two-minute upscaled
 * child; the hour stays in the library as the parent. After that, changing
 * captions or text does not re-run anything, because captions were never
 * upscaled in the first place.
 *
 * This module is pure: it decides *what* needs doing. Running the jobs is the
 * caller's problem (see `services/export-source-prepare.ts`).
 */

import type { MediaItem, Project, SourceLineage } from "../types/project";
import type { Clip, Track } from "../types/timeline";

/** Seconds of slack when asking "does this child cover that window?". */
const WINDOW_EPSILON = 0.05;

/**
 * A window shorter than this is not worth a separate extract + upload + worker
 * round trip; upscale the whole (already short) file instead.
 */
const MIN_EXTRACT_SECONDS = 1;

/**
 * If the clip uses nearly the whole source there is nothing to cut away, so
 * skip the extract and hand the worker the original.
 */
const WHOLE_FILE_SLACK_SECONDS = 0.5;

/** Real-ESRGAN's per-job cap on the worker (`workers/ai-image-video/src/upscale-job.mjs`). */
export const UPSCALE_CHUNK_SECONDS = 45;
/**
 * And its frame cap (MAX_FRAMES there, and the desktop app's Local AI): 720
 * frames. A 45 s piece of 30 fps footage is 1350 frames, which both refuse, so
 * a piece is the shorter of 45 s and what fits in 720 frames at the source's
 * rate, with a little room for a cut that lands a frame long.
 */
export const UPSCALE_MAX_FRAMES = 720;

/** Seconds per upscale piece for footage at `frameRate` (30 fps when unknown). */
export function upscaleChunkSeconds(frameRate?: number): number {
  const fps = Number(frameRate) > 0 ? Number(frameRate) : 30;
  return Math.min(UPSCALE_CHUNK_SECONDS, Math.floor(((UPSCALE_MAX_FRAMES * 0.97) / fps) * 10) / 10);
}
/** The worker refuses an output whose long edge exceeds this. */
export const UPSCALE_MAX_LONG_EDGE = 3840;

/** What has to happen to get this window sharp. */
export type UpscaleAction =
  /** Cut the used window out of the parent, then upscale that. */
  | "materialize"
  /** The clip already uses (nearly) the whole parent — upscale it as is. */
  | "upscale"
  /** A sibling child already covers this window; just point the clip at it. */
  | "retarget";

export interface SourceUpscaleNeed {
  /** Stable key for this (parent, window, target) — two clips can share one. */
  readonly key: string;
  readonly action: UpscaleAction;
  /** Clips that will be re-pointed when this need is satisfied. */
  readonly clipIds: string[];
  readonly mediaType: "video" | "image";
  /** The long, low-res item the pixels come from. */
  readonly parentMediaId: string;
  readonly parentName: string;
  readonly parentWidth: number;
  readonly parentHeight: number;
  readonly parentDuration: number;
  readonly parentRevision: string;
  /** Window in PARENT media time. Images are always 0..0. */
  readonly windowStartSec: number;
  readonly windowEndSec: number;
  /** Seconds of footage the worker will actually process. */
  readonly windowDurationSec: number;
  /** Export size this need was computed against. */
  readonly targetWidth: number;
  readonly targetHeight: number;
  /** Real-ESRGAN only does 2x and 4x; this is the one that reaches the target. */
  readonly scale: 2 | 4;
  /** How many 45s worker passes this will take. */
  readonly chunks: number;
  /** Set for `retarget`: the existing child to point the clips at. */
  readonly reuseMediaId?: string;
  /** Parent's `(provider, fileId)` so the child can inherit the transcript. */
  readonly transcript?: { provider: string; fileId: string };
}

export interface SourceUpscaleSkip {
  readonly clipIds: string[];
  readonly mediaId: string;
  readonly name: string;
  readonly reason:
    /** Source pixels already meet or beat the export size. */
    | "already-sharp"
    /** A child covering this window at this size is already on the clip. */
    | "already-prepared"
    /** Width/height are 0 — probe the blob before deciding. */
    | "unknown-size"
    /** Even 4x Real-ESRGAN would blow past the worker's 3840 long-edge cap. */
    | "exceeds-worker-limit";
  readonly width: number;
  readonly height: number;
}

export interface SourceUpscaleScan {
  readonly needs: SourceUpscaleNeed[];
  readonly skipped: SourceUpscaleSkip[];
  readonly targetWidth: number;
  readonly targetHeight: number;
  /** Total worker passes across every need, for progress copy. */
  readonly totalChunks: number;
}

/**
 * Identity of a media item's bytes.
 *
 * Used to invalidate children when the parent is re-uploaded or replaced. It
 * deliberately ignores everything editable — a caption change must not look
 * like new footage.
 */
export function mediaRevision(item: Pick<MediaItem, "metadata" | "originalUrl" | "blob">): string {
  const size = item.metadata?.fileSize || item.blob?.size || 0;
  const duration = Math.round((item.metadata?.duration || 0) * 1000);
  return `${size}:${duration}:${item.originalUrl ?? ""}`;
}

function longEdge(width: number, height: number): number {
  return Math.max(width || 0, height || 0);
}

/**
 * The worker refused because the real file is already too big to scale up.
 *
 * The scan only has library metadata, which can be stale or record a display
 * size (a 2400×2400 logo stored as 1080). The worker probes the actual pixels,
 * and when it says "already too large" the source is sharp enough: skip it
 * rather than abort the whole export.
 */
export function isAlreadyLargeRefusal(message: string): boolean {
  return /already too large to upscale/i.test(message);
}

/** The 2x-or-4x step that reaches the target, or null if neither fits. */
export function pickUpscaleScale(
  sourceWidth: number,
  sourceHeight: number,
  targetLongEdge: number,
): 2 | 4 | null {
  const source = longEdge(sourceWidth, sourceHeight);
  if (source <= 0) return null;
  for (const scale of [2, 4] as const) {
    if (source * scale > UPSCALE_MAX_LONG_EDGE) break;
    if (source * scale >= targetLongEdge) return scale;
  }
  // Nothing reaches the target: take the biggest step the worker allows, so a
  // 480p source still gets closer to 4K instead of being skipped entirely.
  if (source * 4 <= UPSCALE_MAX_LONG_EDGE) return 4;
  if (source * 2 <= UPSCALE_MAX_LONG_EDGE) return 2;
  return null;
}

/** Does `child` already cover `[start, end]` of `parent` at `targetLongEdge`? */
export function lineageCovers(
  lineage: SourceLineage | undefined,
  parentMediaId: string,
  parentRevision: string,
  startSec: number,
  endSec: number,
  targetLongEdge: number,
): boolean {
  if (!lineage) return false;
  if (lineage.parentMediaId !== parentMediaId) return false;
  // A replaced parent makes every child stale, however well the window lines up.
  if (lineage.parentRevision !== parentRevision) return false;
  if (!lineage.upscaledTo) return false;
  if (longEdge(lineage.upscaledTo.width, lineage.upscaledTo.height) < targetLongEdge) {
    return false;
  }
  return (
    lineage.windowStartSec <= startSec + WINDOW_EPSILON &&
    lineage.windowEndSec >= endSec - WINDOW_EPSILON
  );
}

/**
 * The parent item and the window (in parent time) a clip actually uses.
 *
 * A clip may sit on the long original, in which case its `inPoint`/`outPoint`
 * already are parent time; or on a short child, in which case they are offsets
 * inside that child's window and have to be shifted back.
 *
 * Deliberately reads `inPoint`/`outPoint` rather than `duration`: `duration` is
 * timeline length after `speed`, and baking a speed change into the upscaled
 * file would make the clip un-retimeable.
 */
export function resolveClipSource(
  clip: Clip,
  media: MediaItem,
  library: readonly MediaItem[],
): {
  parent: MediaItem;
  windowStartSec: number;
  windowEndSec: number;
  onChild: boolean;
} {
  const lineage = media.sourceLineage;
  const parent = lineage
    ? library.find((m) => m.id === lineage.parentMediaId)
    : undefined;

  if (lineage && parent) {
    return {
      parent,
      windowStartSec: lineage.windowStartSec + Math.max(0, clip.inPoint ?? 0),
      windowEndSec: lineage.windowStartSec + Math.max(0, clip.outPoint ?? 0),
      onChild: true,
    };
  }

  return {
    parent: media,
    windowStartSec: Math.max(0, clip.inPoint ?? 0),
    windowEndSec: Math.max(0, clip.outPoint ?? 0),
    onChild: false,
  };
}

function isUpscalableTrack(track: Track): boolean {
  // Text, captions, shapes, SVG, 3D and audio have no source pixels to sharpen.
  // `background` is a still like `image`, so it counts.
  return (
    track.type === "video" ||
    track.type === "image" ||
    track.type === "background"
  );
}

/**
 * Everything on the timeline that would be soft at `targetWidth x targetHeight`,
 * grouped so two clips wanting the same window of the same parent produce one
 * job rather than two files.
 */
export function findSourcesNeedingUpscale(
  project: Project,
  targetWidth: number,
  targetHeight: number,
): SourceUpscaleScan {
  const targetLongEdge = longEdge(targetWidth, targetHeight);
  const library = project.mediaLibrary.items;
  const needs = new Map<string, SourceUpscaleNeed & { clipIds: string[] }>();
  const skipped: SourceUpscaleSkip[] = [];

  const addSkip = (skip: SourceUpscaleSkip) => {
    const existing = skipped.find(
      (s) => s.mediaId === skip.mediaId && s.reason === skip.reason,
    );
    if (existing) {
      existing.clipIds.push(...skip.clipIds);
      return;
    }
    skipped.push({ ...skip, clipIds: [...skip.clipIds] });
  };

  for (const track of project.timeline.tracks) {
    if (!isUpscalableTrack(track)) continue;

    for (const clip of track.clips) {
      const media = library.find((m) => m.id === clip.mediaId);
      if (!media) continue;
      if (media.type !== "video" && media.type !== "image") continue;

      const { parent, windowStartSec, windowEndSec } = resolveClipSource(
        clip,
        media,
        library,
      );

      // A clip already sitting on a big enough child is done, whatever the
      // parent's size is.
      const currentLongEdge = longEdge(
        media.metadata.width,
        media.metadata.height,
      );
      if (currentLongEdge >= targetLongEdge && currentLongEdge > 0) {
        addSkip({
          clipIds: [clip.id],
          mediaId: media.id,
          name: media.name,
          reason: media.sourceLineage ? "already-prepared" : "already-sharp",
          width: media.metadata.width,
          height: media.metadata.height,
        });
        continue;
      }

      const parentWidth = parent.metadata.width;
      const parentHeight = parent.metadata.height;
      if (!parentWidth || !parentHeight) {
        // 0x0 is "we never probed this", not "it's fine". Saying otherwise is
        // how a placeholder-sized source sneaks into a 4K export untouched.
        addSkip({
          clipIds: [clip.id],
          mediaId: parent.id,
          name: parent.name,
          reason: "unknown-size",
          width: parentWidth,
          height: parentHeight,
        });
        continue;
      }

      if (longEdge(parentWidth, parentHeight) >= targetLongEdge) {
        addSkip({
          clipIds: [clip.id],
          mediaId: parent.id,
          name: parent.name,
          reason: "already-sharp",
          width: parentWidth,
          height: parentHeight,
        });
        continue;
      }

      const parentRevision = mediaRevision(parent);
      const isImage = media.type === "image";
      const start = isImage ? 0 : windowStartSec;
      const end = isImage ? 0 : Math.max(windowStartSec, windowEndSec);

      // Someone may already have built exactly this window for another clip.
      const reuse = library.find(
        (m) =>
          m.id !== parent.id &&
          lineageCovers(
            m.sourceLineage,
            parent.id,
            parentRevision,
            start,
            end,
            targetLongEdge,
          ),
      );

      if (reuse && reuse.id === media.id) {
        addSkip({
          clipIds: [clip.id],
          mediaId: media.id,
          name: media.name,
          reason: "already-prepared",
          width: media.metadata.width,
          height: media.metadata.height,
        });
        continue;
      }

      const scale = pickUpscaleScale(parentWidth, parentHeight, targetLongEdge);
      if (!scale) {
        addSkip({
          clipIds: [clip.id],
          mediaId: parent.id,
          name: parent.name,
          reason: "exceeds-worker-limit",
          width: parentWidth,
          height: parentHeight,
        });
        continue;
      }

      const parentDuration = parent.metadata.duration || 0;
      const windowDurationSec = isImage ? 0 : Math.max(0, end - start);
      // An unknown duration (0, as on media rehydrated from a saved template)
      // says nothing about the file's length — it may be a three-minute source
      // past the worker's 45s cap — so cut the window the clip uses.
      const usesWholeFile =
        isImage ||
        (parentDuration > 0 &&
          ((start <= WHOLE_FILE_SLACK_SECONDS &&
            end >= parentDuration - WHOLE_FILE_SLACK_SECONDS) ||
            windowDurationSec < MIN_EXTRACT_SECONDS));

      const action: UpscaleAction = reuse
        ? "retarget"
        : usesWholeFile
          ? "upscale"
          : "materialize";

      const effectiveDuration = usesWholeFile
        ? isImage
          ? 0
          : parentDuration
        : windowDurationSec;

      const key = `${parent.id}:${start.toFixed(3)}:${end.toFixed(3)}:${targetLongEdge}`;
      const existing = needs.get(key);
      if (existing) {
        existing.clipIds.push(clip.id);
        continue;
      }

      needs.set(key, {
        key,
        action,
        clipIds: [clip.id],
        mediaType: media.type,
        parentMediaId: parent.id,
        parentName: parent.name,
        parentWidth,
        parentHeight,
        parentDuration,
        parentRevision,
        windowStartSec: start,
        windowEndSec: usesWholeFile && !isImage ? parentDuration : end,
        windowDurationSec: effectiveDuration,
        targetWidth,
        targetHeight,
        scale,
        chunks: Math.max(
          1,
          Math.ceil(effectiveDuration / upscaleChunkSeconds(parent.metadata.frameRate)),
        ),
        ...(reuse ? { reuseMediaId: reuse.id } : {}),
        ...(parentTranscript(parent) ? { transcript: parentTranscript(parent)! } : {}),
      });
    }
  }

  const list = [...needs.values()];
  return {
    needs: list,
    skipped,
    targetWidth,
    targetHeight,
    totalChunks: list.reduce((sum, n) => sum + n.chunks, 0),
  };
}

/**
 * The parent's transcript key, when it has one.
 *
 * A `MediaItem` has no `provider`/`fileId` of its own today, so the best we can
 * do is inherit it from a lineage record the parent already carries (a parent
 * that is itself a derivative) — otherwise the app resolves the transcript from
 * `parentMediaId` at lookup time.
 */
function parentTranscript(
  parent: MediaItem,
): { provider: string; fileId: string } | undefined {
  return parent.sourceLineage?.transcript
    ? { ...parent.sourceLineage.transcript }
    : undefined;
}

/**
 * Would this trim reach outside the window its upscaled child holds?
 *
 * `trimClip` clamps to the *current* file duration, so once a clip sits on a
 * two-minute child the user can no longer drag into the rest of the hour. The
 * caller checks this and rematerializes a wider window from the parent instead
 * of silently clamping.
 */
export function trimEscapesLineage(
  lineage: SourceLineage | undefined,
  requestedInPoint: number,
  requestedOutPoint: number,
): boolean {
  if (!lineage) return false;
  const windowLength = lineage.windowEndSec - lineage.windowStartSec;
  return (
    requestedInPoint < -WINDOW_EPSILON ||
    requestedOutPoint > windowLength + WINDOW_EPSILON
  );
}

/**
 * The window (in parent time) a trim that escapes its child would need.
 * Clamped to the parent, which is the real limit — not the child's length.
 */
export function parentWindowForTrim(
  lineage: SourceLineage,
  requestedInPoint: number,
  requestedOutPoint: number,
  parentDuration: number,
): { windowStartSec: number; windowEndSec: number } {
  const start = Math.max(0, lineage.windowStartSec + requestedInPoint);
  const rawEnd = lineage.windowStartSec + requestedOutPoint;
  const end =
    parentDuration > 0 ? Math.min(parentDuration, rawEnd) : rawEnd;
  return {
    windowStartSec: Math.min(start, Math.max(0, end)),
    windowEndSec: Math.max(start, end),
  };
}

/**
 * The upscale need that satisfies a trim which ran off the end of its child.
 *
 * `findSourcesNeedingUpscale` answers "what does this export need"; this
 * answers "what does this one drag need", and both produce the same
 * `SourceUpscaleNeed` so a single runner serves them. The new window is cut at
 * the child's existing sharpness — the user is reaching for more footage, not
 * asking to change the export size.
 *
 * Returns null when there is nothing to rebuild: no lineage, a missing parent,
 * a trim that stays inside the window, or a parent too small for the worker.
 */
export function buildExtendTrimNeed(
  clip: Clip,
  media: MediaItem,
  library: readonly MediaItem[],
  requestedInPoint: number,
  requestedOutPoint: number,
): SourceUpscaleNeed | null {
  const lineage = media.sourceLineage;
  if (!lineage) return null;
  if (!trimEscapesLineage(lineage, requestedInPoint, requestedOutPoint)) {
    return null;
  }

  const parent = library.find((m) => m.id === lineage.parentMediaId);
  if (!parent) return null;

  const parentWidth = parent.metadata?.width || 0;
  const parentHeight = parent.metadata?.height || 0;
  const parentDuration = parent.metadata?.duration || 0;

  const { windowStartSec, windowEndSec } = parentWindowForTrim(
    lineage,
    requestedInPoint,
    requestedOutPoint,
    parentDuration,
  );
  const windowDurationSec = Math.max(0, windowEndSec - windowStartSec);
  if (windowDurationSec <= 0) return null;

  // Rebuild at the sharpness the child already has, not at a fresh export size.
  const targetWidth = lineage.upscaledTo?.width || media.metadata?.width || 0;
  const targetHeight = lineage.upscaledTo?.height || media.metadata?.height || 0;
  const scale = pickUpscaleScale(
    parentWidth,
    parentHeight,
    longEdge(targetWidth, targetHeight),
  );
  if (!scale) return null;

  const transcript = parentTranscript(parent);
  return {
    key: `extend:${parent.id}:${windowStartSec.toFixed(3)}:${windowEndSec.toFixed(3)}:${longEdge(targetWidth, targetHeight)}`,
    action: "materialize",
    clipIds: [clip.id],
    mediaType: media.type === "image" ? "image" : "video",
    parentMediaId: parent.id,
    parentName: parent.name,
    parentWidth,
    parentHeight,
    parentDuration,
    parentRevision: mediaRevision(parent),
    windowStartSec,
    windowEndSec,
    windowDurationSec,
    targetWidth,
    targetHeight,
    scale,
    chunks: Math.max(1, Math.ceil(windowDurationSec / upscaleChunkSeconds(parent.metadata?.frameRate))),
    ...(transcript ? { transcript } : {}),
  };
}

/**
 * Map a time on the parent (a transcript cue, a clip-idea boundary) onto the
 * short child a clip now sits on. Returns null when the cue is outside the
 * window, so a caller does not place a caption that belongs to another minute.
 */
export function parentTimeToChildTime(
  lineage: SourceLineage,
  parentTimeSec: number,
): number | null {
  if (
    parentTimeSec < lineage.windowStartSec - WINDOW_EPSILON ||
    parentTimeSec > lineage.windowEndSec + WINDOW_EPSILON
  ) {
    return null;
  }
  return Math.max(0, parentTimeSec - lineage.windowStartSec);
}

/** Inverse of `parentTimeToChildTime`. */
export function childTimeToParentTime(
  lineage: SourceLineage,
  childTimeSec: number,
): number {
  return lineage.windowStartSec + Math.max(0, childTimeSec);
}

/**
 * Split a window into worker-sized passes. The worker refuses anything over 45s
 * or 720 frames, and the plan is explicitly to chunk-and-concat rather than
 * raise that cap.
 */
export function planUpscaleChunks(
  windowStartSec: number,
  windowEndSec: number,
  chunkSeconds: number = UPSCALE_CHUNK_SECONDS,
): Array<{ startSec: number; endSec: number }> {
  const total = Math.max(0, windowEndSec - windowStartSec);
  if (total <= chunkSeconds) {
    return [{ startSec: windowStartSec, endSec: windowEndSec }];
  }
  const chunks: Array<{ startSec: number; endSec: number }> = [];
  for (let t = windowStartSec; t < windowEndSec - 1e-6; t += chunkSeconds) {
    chunks.push({
      startSec: t,
      endSec: Math.min(windowEndSec, t + chunkSeconds),
    });
  }
  return chunks;
}

/** Default name for a prepared child, e.g. `interview.mp4 (4K 0:12–1:14)`. */
export function derivedMediaName(
  parentName: string,
  targetWidth: number,
  targetHeight: number,
  windowStartSec: number,
  windowEndSec: number,
): string {
  const label =
    longEdge(targetWidth, targetHeight) >= 3840
      ? "4K"
      : `${Math.min(targetWidth, targetHeight)}p`;
  const clock = (s: number) => {
    const total = Math.max(0, Math.round(s));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  };
  if (windowEndSec <= windowStartSec) return `${parentName} (${label})`;
  return `${parentName} (${label} ${clock(windowStartSec)}–${clock(windowEndSec)})`;
}
