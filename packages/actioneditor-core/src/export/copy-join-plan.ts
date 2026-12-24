/**
 * copy-join-plan.ts — which parts of a timeline can be written without encoding.
 *
 * A normal export decodes every frame, draws it and encodes it again. Where a
 * timeline shows one source video untouched (full canvas, no effect, nothing
 * over it), the frames that come out are the frames that went in, so the
 * source's compressed packets can be copied straight into the output instead.
 * That runs at disk speed, which is what makes an hour-long export practical
 * in a browser tab.
 *
 * The plan cuts the timeline into spans:
 *   - "copy":   a run of whole GOPs from one source, moved to its timeline time;
 *   - "render": everything else, drawn and encoded to the SAME format as the
 *               copied footage so the two can sit in one video track.
 *
 * A copy span has to start on a key frame of the source and end just before
 * another (or at the end of the file), because every other frame needs the
 * frames before it. A clip trimmed between key frames therefore gets a short
 * rendered head and tail around its copied middle.
 *
 * Sound is not planned here: the export renders the timeline's mix as it
 * always does, so volume, fades, music and voiceover never stop a copy.
 *
 * Pure: no DOM, no mediabunny. The key-frame positions come in through
 * `KeyFrameLookup` (copy-join-probe.ts reads them from the file).
 */

import type { Project } from "../types/project";
import type { Clip, Track, Transform } from "../types/timeline";

export type CopyCodec = "avc" | "hevc" | "vp8" | "vp9" | "av1";

/** What a source video is made of, as far as joining by copy cares. */
export interface CopySourceFormat {
  readonly mediaId: string;
  readonly codec: CopyCodec;
  readonly codedWidth: number;
  readonly codedHeight: number;
  /** Clockwise display rotation stored on the track. */
  readonly rotation: 0 | 90 | 180 | 270;
  /**
   * Identity of the codec's setup bytes (parameter sets). Sources with the
   * same key can share one track with no change at all.
   */
  readonly configKey: string;
  /** Bytes in each NAL length prefix (AVC/HEVC), null for other codecs. */
  readonly nalLengthSize: number | null;
  /** 8-bit 4:2:0, the only kind a browser encoder can match. */
  readonly eightBit420: boolean;
  /** Frames per second, snapped to a standard rate where it is one. */
  readonly frameRate: number;
  /** Presentation time of the first video frame in the file. */
  readonly firstTimestamp: number;
  /** Presentation time at which the last video frame ends. */
  readonly endTimestamp: number;
  /** Video bitrate in bits per second, when the file says. */
  readonly bitrate: number | null;
}

/** Key-frame positions of one source, in the file's presentation time. */
export interface KeyFrameLookup {
  /** Time of the first key frame at or after `time`, or null past the last. */
  keyAtOrAfter(mediaId: string, time: number): Promise<number | null>;
  /** Time of the last key frame at or before `time`, or null before the first. */
  keyAtOrBefore(mediaId: string, time: number): Promise<number | null>;
}

export interface CopySpan {
  readonly kind: "copy";
  /** Timeline seconds. */
  readonly start: number;
  readonly end: number;
  readonly mediaId: string;
  readonly clipId: string;
  /** Source time of the key frame the copy starts on. */
  readonly sourceStart: number;
  /** Source time of the key frame the copy stops before; null = to the end. */
  readonly sourceEnd: number | null;
}

export interface RenderSpan {
  readonly kind: "render";
  readonly start: number;
  readonly end: number;
}

export type CopyJoinSpan = CopySpan | RenderSpan;

export interface CopyJoinPlan {
  readonly ok: true;
  readonly spans: CopyJoinSpan[];
  readonly duration: number;
  readonly copySeconds: number;
  readonly renderSeconds: number;
  /** The format every span is written in. */
  readonly codec: CopyCodec;
  readonly width: number;
  readonly height: number;
  readonly rotation: 0 | 90 | 180 | 270;
  readonly frameRate: number;
  /** Bits per second to give rendered spans so they sit level with the copies. */
  readonly bitrate: number | null;
  /**
   * True when spans come from more than one encoder setup, so each key frame
   * carries its own parameter sets (what `ffmpeg -f concat -c copy` writes).
   */
  readonly mixedConfigs: boolean;
  /** Source whose setup the output track is declared with. */
  readonly leadMediaId: string;
  /**
   * Seconds of the drawn part already saved from an earlier export, which
   * this one will take back instead of drawing. Filled in by the export
   * engine, which is the side that can look in the chunk store.
   */
  readonly savedRenderSeconds?: number;
  /** Seconds of sound that will be copied from the source rather than mixed. */
  readonly audioCopySeconds?: number;
}

export interface CopyJoinRefusal {
  readonly ok: false;
  /** One plain sentence, for the dialog and for logs. */
  readonly reason: string;
  /** Per-clip notes on what stopped a copy, for the dialog's "why" list. */
  readonly clipNotes: CopyClipNote[];
}

export interface CopyClipNote {
  readonly clipId: string;
  readonly mediaId: string;
  readonly reason: string;
}

export interface CopyJoinPlanOptions {
  /** Length of the export in seconds. */
  readonly duration: number;
  /**
   * The size the export was asked for. A copy keeps the source's own pixels,
   * so when this is set and differs from the source the plan is refused.
   */
  readonly width?: number;
  readonly height?: number;
  /** Container the export writes: decides which codecs can be copied into it. */
  readonly container?: "mp4" | "mov" | "webm";
  /** Share of the timeline that must be copied for the plan to be worth it. */
  readonly minCopyFraction?: number;
  /** Shortest copy worth a join. */
  readonly minCopySeconds?: number;
  /** Whether rendered spans are possible at all (an encoder for the codec exists). */
  readonly canRender?: (codec: CopyCodec, width: number, height: number) => boolean;
}

const EPSILON = 1e-4;

interface Interval {
  start: number;
  end: number;
}

function subtract(base: Interval[], cut: Interval): Interval[] {
  const out: Interval[] = [];
  for (const piece of base) {
    if (cut.end <= piece.start || cut.start >= piece.end) {
      out.push(piece);
      continue;
    }
    if (cut.start > piece.start) out.push({ start: piece.start, end: cut.start });
    if (cut.end < piece.end) out.push({ start: cut.end, end: piece.end });
  }
  return out;
}

function near(a: number, b: number, tolerance = 1e-3): boolean {
  return Math.abs(a - b) <= tolerance;
}

/** Why this transform changes the picture, or null when it leaves it alone. */
function transformReason(transform: Transform | undefined): string | null {
  if (!transform) return null;
  const { position, scale, rotation, opacity } = transform;
  if (position && (!near(position.x, 0, 0.01) || !near(position.y, 0, 0.01))) return "it is moved";
  if (scale && (!near(scale.x, 1) || !near(scale.y, 1))) return "it is resized";
  if (rotation && !near(rotation, 0)) return "it is rotated";
  if (opacity !== undefined && !near(opacity, 1)) return "it is see-through";
  if (transform.borderRadius) return "it has rounded corners";
  if (transform.crop) {
    const c = transform.crop;
    if (!(near(c.x, 0) && near(c.y, 0) && near(c.width, 1) && near(c.height, 1))) return "it is cropped";
  }
  if (transform.fitBox) {
    const b = transform.fitBox;
    if (!(near(b.x, 0) && near(b.y, 0) && near(b.w, 1) && near(b.h, 1))) return "it sits in a box";
  }
  const r3 = transform.rotate3d;
  if (r3 && (!near(r3.x, 0) || !near(r3.y, 0) || !near(r3.z, 0))) return "it is tilted";
  return null;
}

function mentions(value: unknown, id: string): boolean {
  if (value === undefined || value === null) return false;
  try {
    return JSON.stringify(value).includes(id);
  } catch {
    return true;
  }
}

/** Why this clip's picture is not its source's picture, or null. */
function clipReason(project: Project, track: Track, clip: Clip): string | null {
  const speed = clip.speed ?? 1;
  if (!near(speed, 1)) return "its speed is changed";
  if (clip.reversed) return "it plays backwards";
  if (clip.holdPicture) return "its picture is held at an end";
  if (clip.effects?.some((e) => e.enabled !== false)) return "it has an effect";
  if (clip.keyframes?.length) return "it is animated";
  if (clip.emphasisAnimation) return "it is animated";
  if (clip.blendMode && clip.blendMode !== "normal") return "it is blended";
  if (clip.blendOpacity !== undefined && !near(clip.blendOpacity, 1)) return "it is see-through";
  const moved = transformReason(clip.transform);
  if (moved) return moved;
  if (project.masks?.some((m) => m.clipId === clip.id)) return "it has a mask";
  if (project.particles?.some((p) => p.clipId === clip.id)) return "it has particles";
  if (project.speed?.some((s) => mentions(s, clip.id))) return "its speed is changed";
  if (project.backgroundRemoval && clip.id in project.backgroundRemoval) return "its background is removed";
  if (project.colorGrading && clip.id in project.colorGrading) return "it is colour graded";
  if (mentions(project.motionTracking, clip.id)) return "it is motion tracked";
  if (mentions((project as { motion?: unknown }).motion, clip.id)) return "it has motion graphics";
  void track;
  return null;
}

/** Everything drawn on the canvas other than `self`, as time ranges. */
function pictureBlockers(project: Project, self: Clip): Interval[] {
  const out: Interval[] = [];
  const tracks = project.timeline.tracks;
  const hidden = new Set(tracks.filter((t) => t.hidden).map((t) => t.id));
  for (const track of tracks) {
    // Sound is mixed separately, and the backdrop sits behind a full-canvas video.
    if (track.type === "audio" || track.type === "background" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.id === self.id) continue;
      out.push({ start: clip.startTime, end: clip.startTime + clip.duration });
    }
    // A transition blends two clips for its length on each side of their cut.
    for (const transition of track.transitions ?? []) {
      if (transition.clipAId !== self.id && transition.clipBId !== self.id) continue;
      const b = track.clips.find((c) => c.id === transition.clipBId);
      const a = track.clips.find((c) => c.id === transition.clipAId);
      const cut = b ? b.startTime : a ? a.startTime + a.duration : null;
      if (cut === null) continue;
      const d = Math.max(0, transition.duration || 0);
      out.push({ start: cut - d, end: cut + d });
    }
  }
  const timed = [
    project.textClips,
    project.shapeClips,
    project.svgClips,
    project.stickerClips,
    project.lottieClips,
    project.pluginClips,
    project.sceneClips,
    project.object3dClips,
    project.adjustmentLayers,
  ] as ReadonlyArray<ReadonlyArray<{ trackId?: string; startTime: number; duration: number }> | undefined>;
  for (const list of timed) {
    for (const item of list ?? []) {
      if (item.trackId && hidden.has(item.trackId)) continue;
      if (!Number.isFinite(item.startTime) || !Number.isFinite(item.duration)) {
        out.push({ start: 0, end: Number.POSITIVE_INFINITY });
        continue;
      }
      out.push({ start: item.startTime, end: item.startTime + item.duration });
    }
  }
  const captionTracks = tracks.filter((t) => t.type === "captions");
  const captionsHidden = captionTracks.length > 0 && captionTracks.every((t) => t.hidden);
  if (!captionsHidden) {
    for (const cue of project.timeline.subtitles ?? []) {
      out.push({ start: cue.startTime, end: cue.endTime });
    }
  }
  return out;
}

function displaySize(format: CopySourceFormat): { width: number; height: number } {
  return format.rotation === 90 || format.rotation === 270
    ? { width: format.codedHeight, height: format.codedWidth }
    : { width: format.codedWidth, height: format.codedHeight };
}

function groupKey(format: CopySourceFormat): string {
  return `${format.codec}|${format.codedWidth}x${format.codedHeight}|${format.rotation}`;
}

const CONTAINER_CODECS: Record<string, CopyCodec[]> = {
  mp4: ["avc", "hevc", "vp9", "av1"],
  mov: ["avc", "hevc"],
  webm: ["vp8", "vp9", "av1"],
};

interface Candidate {
  clip: Clip;
  format: CopySourceFormat;
  ranges: Interval[];
}

/**
 * Plan a copy join for `project`, or say why there is none.
 *
 * `formats` holds one entry per video media item that could be read; an item
 * missing from it (no local file, split into parts, unreadable) is rendered.
 */
export async function planCopyJoin(
  project: Project,
  formats: ReadonlyMap<string, CopySourceFormat>,
  keys: KeyFrameLookup,
  options: CopyJoinPlanOptions,
): Promise<CopyJoinPlan | CopyJoinRefusal> {
  const duration = options.duration;
  const notes: CopyClipNote[] = [];
  const refuse = (reason: string): CopyJoinRefusal => ({ ok: false, reason, clipNotes: notes });
  if (!(duration > 0)) return refuse("The timeline is empty.");

  const canvas = project.settings;
  const allowed = CONTAINER_CODECS[options.container ?? "mp4"] ?? CONTAINER_CODECS.mp4;
  const minCopySeconds = options.minCopySeconds ?? 2;
  const candidates: Candidate[] = [];

  for (const track of project.timeline.tracks) {
    if (track.type !== "video" || track.hidden) continue;
    for (const clip of track.clips) {
      const note = (reason: string) => notes.push({ clipId: clip.id, mediaId: clip.mediaId, reason });
      const item = project.mediaLibrary.items.find((m) => m.id === clip.mediaId);
      if (!item || item.type !== "video") continue;
      const format = formats.get(clip.mediaId);
      if (!format) {
        note("its file is not on this device in one piece");
        continue;
      }
      if (item.alphaPacking) {
        note("it carries transparency");
        continue;
      }
      if (!allowed.includes(format.codec)) {
        note(`its ${format.codec.toUpperCase()} video cannot go in this file type`);
        continue;
      }
      const shown = displaySize(format);
      if (shown.width * canvas.height !== shown.height * canvas.width) {
        note("its shape differs from the canvas");
        continue;
      }
      if (
        clip.transform?.fitMode === "none" &&
        (shown.width !== canvas.width || shown.height !== canvas.height)
      ) {
        note("it is not fitted to the canvas");
        continue;
      }
      if (
        options.width &&
        options.height &&
        (shown.width !== options.width || shown.height !== options.height)
      ) {
        note(`it is ${shown.width}×${shown.height}, not the ${options.width}×${options.height} asked for`);
        continue;
      }
      const reason = clipReason(project, track, clip);
      if (reason) {
        note(reason);
        continue;
      }
      let ranges: Interval[] = [
        { start: Math.max(0, clip.startTime), end: Math.min(duration, clip.startTime + clip.duration) },
      ];
      for (const blocker of pictureBlockers(project, clip)) {
        ranges = subtract(ranges, blocker);
        if (ranges.length === 0) break;
      }
      ranges = ranges.filter((r) => r.end - r.start >= minCopySeconds);
      if (ranges.length === 0) {
        note("something else is drawn over it the whole time");
        continue;
      }
      candidates.push({ clip, format, ranges });
    }
  }

  if (candidates.length === 0) {
    return refuse("No clip is shown untouched at full size, so every frame has to be drawn.");
  }

  // One output track holds one format: take the format that covers the most time.
  const groups = new Map<string, { seconds: number; members: Candidate[] }>();
  for (const candidate of candidates) {
    const key = groupKey(candidate.format);
    const group = groups.get(key) ?? { seconds: 0, members: [] };
    group.seconds += candidate.ranges.reduce((sum, r) => sum + (r.end - r.start), 0);
    group.members.push(candidate);
    groups.set(key, group);
  }
  const ordered = [...groups.values()].sort((a, b) => b.seconds - a.seconds);

  let lastReason = "";
  for (const group of ordered) {
    const built = await buildPlan(group.members, keys, duration, minCopySeconds);
    if (!built) {
      lastReason = "The clips are trimmed between key frames too tightly to copy any whole stretch.";
      continue;
    }
    const lead = group.members
      .map((m) => m.format)
      .find((f) => f.mediaId === built.leadMediaId) as CopySourceFormat;
    const configs = new Set(
      built.spans
        .filter((s): s is CopySpan => s.kind === "copy")
        .map((s) => formats.get(s.mediaId)?.configKey ?? s.mediaId),
    );
    const hasRender = built.spans.some((s) => s.kind === "render");
    const mixed = configs.size > 1 || hasRender;
    if (mixed) {
      // Mixing encoder setups in one track is done by repeating the parameter
      // sets on each key frame, which only AVC players take reliably.
      if (lead.codec !== "avc") {
        lastReason = `${lead.codec.toUpperCase()} videos can only be joined by copy when they come from the same encoder settings and nothing needs drawing.`;
        continue;
      }
      const used = group.members.filter((m) => built.spans.some((s) => s.kind === "copy" && s.mediaId === m.format.mediaId));
      if (used.some((m) => m.format.nalLengthSize !== 4)) {
        lastReason = "One of the videos uses an unusual packet layout that cannot be mixed with others.";
        continue;
      }
    }
    if (hasRender) {
      if (lead.rotation !== 0) {
        lastReason = "The video is stored rotated, and drawn parts cannot be matched to that yet.";
        continue;
      }
      if (!lead.eightBit420) {
        lastReason = "The video is not 8-bit 4:2:0, which drawn parts cannot match.";
        continue;
      }
      if (options.canRender && !options.canRender(lead.codec, lead.codedWidth, lead.codedHeight)) {
        lastReason = "This browser cannot encode the parts that need drawing in the video's own format.";
        continue;
      }
    }
    const fraction = built.copySeconds / duration;
    if (fraction < (options.minCopyFraction ?? 0.5)) {
      lastReason = `Only ${Math.round(fraction * 100)}% of the timeline is untouched video, too little to gain from copying.`;
      continue;
    }
    const shown = displaySize(lead);
    return {
      ok: true,
      spans: built.spans,
      duration,
      copySeconds: built.copySeconds,
      renderSeconds: duration - built.copySeconds,
      codec: lead.codec,
      width: shown.width,
      height: shown.height,
      rotation: lead.rotation,
      frameRate: lead.frameRate,
      bitrate: lead.bitrate,
      mixedConfigs: mixed,
      leadMediaId: built.leadMediaId,
    };
  }
  return refuse(lastReason || "Nothing could be copied.");
}

async function buildPlan(
  members: Candidate[],
  keys: KeyFrameLookup,
  duration: number,
  minCopySeconds: number,
): Promise<{ spans: CopyJoinSpan[]; copySeconds: number; leadMediaId: string } | null> {
  const copies: CopySpan[] = [];
  for (const { clip, format, ranges } of members) {
    const half = 0.5 / Math.max(1, format.frameRate);
    // Source time shown at timeline time t (speed is 1 for every candidate).
    const toSource = (t: number) => clip.inPoint + (t - clip.startTime);
    const toTimeline = (s: number) => clip.startTime + (s - clip.inPoint);
    for (const range of ranges) {
      // A clip trimmed to the file's first frame asks for a time just before
      // that frame's timestamp; half a frame of slack takes the first key frame.
      const firstKey = await keys.keyAtOrAfter(format.mediaId, toSource(range.start) - half);
      if (firstKey === null) continue;
      let start = toTimeline(firstKey);
      if (start - range.start < half) start = range.start;

      const sourceEndWanted = toSource(range.end);
      let sourceEnd: number | null;
      let end: number;
      if (sourceEndWanted >= format.endTimestamp - half) {
        // Runs to the end of the file: no later key frame is needed. A clip
        // that outlasts its file is drawn past that point (a held last frame).
        sourceEnd = null;
        end = Math.min(range.end, toTimeline(format.endTimestamp));
      } else {
        const lastKey = await keys.keyAtOrBefore(format.mediaId, sourceEndWanted + half);
        if (lastKey === null || lastKey <= firstKey + EPSILON) continue;
        sourceEnd = lastKey;
        end = toTimeline(lastKey);
        if (range.end - end < half) end = range.end;
      }
      if (end - start < minCopySeconds) continue;
      copies.push({
        kind: "copy",
        start,
        end,
        mediaId: format.mediaId,
        clipId: clip.id,
        sourceStart: firstKey,
        sourceEnd,
      });
    }
  }
  if (copies.length === 0) return null;
  copies.sort((a, b) => a.start - b.start);

  const spans: CopyJoinSpan[] = [];
  const frame = 1 / Math.max(1, members[0].format.frameRate);
  let cursor = 0;
  let copySeconds = 0;
  for (const copy of copies) {
    if (copy.start < cursor - EPSILON) continue; // overlapping picture: keep the earlier one
    if (copy.start - cursor >= frame / 2) {
      spans.push({ kind: "render", start: cursor, end: copy.start });
    }
    spans.push(copy);
    copySeconds += copy.end - copy.start;
    cursor = copy.end;
  }
  if (duration - cursor >= frame / 2) {
    spans.push({ kind: "render", start: cursor, end: duration });
  }

  // The source that supplies the most copied time names the output's setup.
  const perMedia = new Map<string, number>();
  for (const span of spans) {
    if (span.kind !== "copy") continue;
    perMedia.set(span.mediaId, (perMedia.get(span.mediaId) ?? 0) + (span.end - span.start));
  }
  const leadMediaId = [...perMedia.entries()].sort((a, b) => b[1] - a[1])[0][0];
  return { spans, copySeconds, leadMediaId };
}

/** A stretch of a render span that is drawn, encoded and saved as one piece. */
export interface RenderChunk {
  /** Timeline seconds of its first frame. */
  readonly start: number;
  readonly end: number;
  readonly frames: number;
}

export const RENDER_CHUNK_SECONDS = 10;

/**
 * From this length on (ten minutes) a fast export is tried without being
 * asked for: the dialog turns it on, the render tools try "auto".
 */
export const FAST_EXPORT_LONG_SECONDS = 600;

/**
 * Cut a render span into chunks at fixed points of the timeline (every ten
 * seconds), moved onto the span's own frame times. Fixed points rather than
 * "every ten seconds from the span's start", so trimming the start of a span
 * changes its first chunk and leaves the rest as they were.
 */
export function chunkRenderSpan(
  span: RenderSpan,
  frameRate: number,
  chunkSeconds = RENDER_CHUNK_SECONDS,
): RenderChunk[] {
  const total = Math.max(1, Math.round((span.end - span.start) * frameRate));
  const shortest = Math.max(1, Math.round(frameRate));
  const cuts: number[] = [0];
  for (let g = Math.floor(span.start / chunkSeconds) + 1; g * chunkSeconds < span.end; g++) {
    const at = Math.round((g * chunkSeconds - span.start) * frameRate);
    // No chunk shorter than a second: a sliver joins its neighbour.
    if (at - cuts[cuts.length - 1] >= shortest && total - at >= shortest) cuts.push(at);
  }
  cuts.push(total);
  const chunks: RenderChunk[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    chunks.push({
      start: span.start + cuts[i] / frameRate,
      end: span.start + cuts[i + 1] / frameRate,
      frames: cuts[i + 1] - cuts[i],
    });
  }
  return chunks;
}

/** "52 of 60 minutes copied, 8 drawn" for dialogs and tool results. */
export function describeCopyJoinPlan(plan: CopyJoinPlan): string {
  const minutes = (s: number) => (s >= 90 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`);
  const drawn = plan.renderSeconds >= 0.5 ? `, ${minutes(plan.renderSeconds)} drawn and encoded` : "";
  return `${minutes(plan.copySeconds)} copied without re-encoding${drawn}`;
}
