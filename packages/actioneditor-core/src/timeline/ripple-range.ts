/**
 * Remove a stretch of time from the whole timeline and close the gap.
 *
 * `clip/rippleDelete` removes one clip and pulls later clips on that one track
 * left, which leaves every other track where it was: taking 2.4 s out of the
 * middle of a finished video meant moving every later clip on every track by
 * hand, then re-cutting the voice, the music, the captions and the keyframes.
 *
 * This module only plans. Given the timeline and a range it says which clips
 * go, which are cut and how, which slide left, and what happens to captions,
 * markers and transitions. It touches nothing, so the editor's store action and
 * the tests read the same answer, and the store applies it as one undo step.
 *
 * Times: `start`/`end` are seconds on the timeline. Every timeline time `t`
 * moves to `mapTime(t)`: unchanged before the range, `start` inside it, and
 * `t - (end - start)` after it.
 */

import { keyframeEngine } from "../video/keyframe-engine";
import type {
  AutomationPoint,
  Clip,
  Keyframe,
  Marker,
  Subtitle,
  SubtitleWord,
  Track,
  Transition,
} from "../types/timeline";

/** Full-canvas clips authored against the one-hour sentinel cover the video rather than sit in it. */
export const RIPPLE_SENTINEL_DURATION_SEC = 3600;

const EPS = 1e-6;

/** Round away float noise so 12.300000000000001 does not reach the saved template. */
function tidy(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export interface CutKeyframeOptions {
  /** Drop the `kf-entry-*` keyframes: the piece no longer starts where the clip did. */
  dropEntry?: boolean;
  /** Drop the `kf-exit-*` keyframes: the piece no longer ends where the clip did. */
  dropExit?: boolean;
  /**
   * The clip plays footage, so its animation belongs to the frames under it: a
   * key moved to the cut takes the value the animation had on the frame the cut
   * lands on, and what is left of the clip moves exactly as it did there.
   * Without it (a still, a title) the key keeps its own value and the
   * animation closes over the gap.
   */
  exact?: boolean;
}

const isEntry = (kf: Keyframe) => kf.id.startsWith("kf-entry-");
const isExit = (kf: Keyframe) => kf.id.startsWith("kf-exit-");

/** What a property's keys (entry and exit animation aside) give at `time`, read as the renderer reads them. */
function keyedValueAt(keyframes: readonly Keyframe[], property: string, time: number): unknown {
  const keys = keyframes.filter((kf) => kf.property === property && !isEntry(kf) && !isExit(kf));
  return keyframeEngine.getValueAtTime(keys, time).value;
}

/**
 * Keyframes of a clip after the clip-local span `cutFrom..cutTo` is removed
 * from it. Times are seconds from the clip's own start.
 *
 * Entry keyframes stay on the clip's start and exit keyframes stay on its end,
 * which is what they mean: a fade-out left at its old time would sit past the
 * end of a shortened clip and never play. Every other keyframe keeps its place
 * on the footage; those inside the removed span collapse to the cut, one per
 * property, so the value on either side of the cut is still keyed (see
 * {@link CutKeyframeOptions.exact} for which value).
 */
export function cutKeyframes(
  keyframes: readonly Keyframe[],
  oldDuration: number,
  cutFrom: number,
  cutTo: number,
  options: CutKeyframeOptions = {},
): Keyframe[] {
  const from = Math.max(0, Math.min(cutFrom, oldDuration));
  const to = Math.max(from, Math.min(cutTo, oldDuration));
  const removed = to - from;
  if (removed <= EPS && !options.dropEntry && !options.dropExit) {
    return keyframes.map((kf) => ({ ...kf }));
  }
  const newDuration = oldDuration - removed;
  // A cut that reaches the clip's end keeps the key nearest the cut, the first
  // one inside, and the cut lands on the frame at `from`; any other cut keeps
  // the last one, the value the footage after the cut starts from, at `to`.
  const keepFirstInside = to >= oldDuration - EPS && from > EPS;
  const landsAt = keepFirstInside ? from : to;

  const out: Keyframe[] = [];
  const collapsed = new Map<string, Keyframe>();
  for (const kf of keyframes) {
    if (isEntry(kf)) {
      if (!options.dropEntry) out.push({ ...kf });
      continue;
    }
    if (isExit(kf)) {
      if (!options.dropExit) {
        out.push({ ...kf, time: tidy(Math.max(0, newDuration + (kf.time - oldDuration))) });
      }
      continue;
    }
    if (kf.time < from - EPS) {
      out.push({ ...kf });
    } else if (kf.time > to + EPS) {
      out.push({ ...kf, time: tidy(kf.time - removed) });
    } else {
      const held = collapsed.get(kf.property);
      const wins = !held || (keepFirstInside ? kf.time < held.time : kf.time >= held.time);
      if (wins) collapsed.set(kf.property, kf);
    }
  }
  for (const kf of collapsed.values()) {
    out.push({
      ...kf,
      time: tidy(from),
      ...(options.exact ? { value: keyedValueAt(keyframes, kf.property, landsAt) } : {}),
    });
  }
  return out.sort((a, b) => a.time - b.time);
}

/**
 * Keyframes of a clip whose head lost `headCut` seconds and which now runs
 * `newDuration`: a trim from either edge, or both.
 */
export function rebaseEdgeKeyframes(
  keyframes: readonly Keyframe[],
  oldDuration: number,
  newDuration: number,
  headCut = 0,
): Keyframe[] {
  const head = Math.max(0, Math.min(headCut, oldDuration));
  const afterHead = cutKeyframes(keyframes, oldDuration, 0, head);
  const remaining = oldDuration - head;
  if (newDuration >= remaining - EPS) return afterHead;
  return cutKeyframes(afterHead, remaining, Math.max(0, newDuration), remaining);
}

/** Keyframes keyed in timeline seconds (3D scenes and objects) after the range is removed. */
export function cutTimelineKeyframes(
  keyframes: readonly Keyframe[],
  start: number,
  end: number,
): Keyframe[] {
  const delta = end - start;
  const out: Keyframe[] = [];
  const collapsed = new Map<string, Keyframe>();
  for (const kf of keyframes) {
    if (kf.time < start - EPS) out.push({ ...kf });
    else if (kf.time > end + EPS) out.push({ ...kf, time: tidy(kf.time - delta) });
    else {
      const held = collapsed.get(kf.property);
      if (!held || kf.time >= held.time) collapsed.set(kf.property, kf);
    }
  }
  for (const kf of collapsed.values()) out.push({ ...kf, time: tidy(start) });
  return out.sort((a, b) => a.time - b.time);
}

/** Straight lines between points, held flat past the ends: how volume and pan automation play. */
function automationValueAt(points: readonly AutomationPoint[], time: number): number {
  if (time <= points[0].time) return points[0].value;
  const last = points[points.length - 1];
  if (time >= last.time) return last.value;
  for (let i = 0; i < points.length - 1; i++) {
    const p = points[i];
    const q = points[i + 1];
    if (time >= p.time && time < q.time) {
      return p.value + ((time - p.time) / (q.time - p.time)) * (q.value - p.value);
    }
  }
  return last.value;
}

/**
 * Volume or pan points (seconds from the clip's start) for the part of a clip
 * from `keepFrom` to `keepTo`, measured from the part's own start. A point on
 * each edge holds the level the sound had there, so a duck under a voice that
 * the cut runs through carries on from where it was rather than jumping.
 */
export function cutAutomation(
  points: readonly AutomationPoint[],
  keepFrom: number,
  keepTo: number,
): AutomationPoint[] {
  if (points.length === 0) return [];
  const sorted = [...points].sort((a, b) => a.time - b.time);
  const keyedAt = (t: number) => sorted.some((p) => Math.abs(p.time - t) <= EPS);
  const out: AutomationPoint[] = [];
  if (sorted[0].time < keepFrom - EPS && !keyedAt(keepFrom)) {
    out.push({ time: 0, value: tidy(automationValueAt(sorted, keepFrom)) });
  }
  for (const p of sorted) {
    if (p.time >= keepFrom - EPS && p.time <= keepTo + EPS) {
      out.push({ ...p, time: tidy(Math.max(0, p.time - keepFrom)) });
    }
  }
  if (sorted[sorted.length - 1].time > keepTo + EPS && !keyedAt(keepTo)) {
    out.push({ time: tidy(keepTo - keepFrom), value: tidy(automationValueAt(sorted, keepTo)) });
  }
  return out;
}

/** A clip's volume and pan automation for the part of it from `keepFrom` to `keepTo`. */
function automationFor(clip: Clip, keepFrom: number, keepTo: number): Partial<Pick<Clip, "automation">> {
  const automation = clip.automation;
  if (!automation || (!automation.volume?.length && !automation.pan?.length)) return {};
  return {
    automation: {
      ...automation,
      ...(automation.volume ? { volume: cutAutomation(automation.volume, keepFrom, keepTo) } : {}),
      ...(automation.pan ? { pan: cutAutomation(automation.pan, keepFrom, keepTo) } : {}),
    },
  };
}

/** The sound fades a piece of a clip keeps, each no longer than the piece. */
function fadeFor(
  clip: Clip,
  duration: number,
  keepIn: boolean,
  keepOut: boolean,
): Partial<Pick<Clip, "fade">> {
  if (!clip.fade) return {};
  return {
    fade: {
      fadeIn: keepIn ? Math.min(clip.fade.fadeIn, duration) : 0,
      fadeOut: keepOut ? Math.min(clip.fade.fadeOut, duration) : 0,
    },
  };
}

/**
 * A clip an engine owns (text, shape, SVG, sticker, Lottie, 3D scene, 3D
 * object, adjustment layer, particle effect), reduced to what a ripple needs.
 */
export interface RippleEngineClip {
  readonly id: string;
  readonly trackId: string;
  readonly kind: string;
  readonly startTime: number;
  readonly duration: number;
  readonly keyframes?: readonly Keyframe[];
  /** `clip`: seconds from the clip's start (the default). `timeline`: timeline seconds. */
  readonly keyframeTimes?: "clip" | "timeline";
}

export interface RippleRangeInput {
  readonly tracks: readonly Track[];
  readonly subtitles?: readonly Subtitle[];
  readonly markers?: readonly Marker[];
  readonly engineClips?: readonly RippleEngineClip[];
  readonly start: number;
  readonly end: number;
  /** Only these tracks. Default: every track except the background. */
  readonly trackIds?: readonly string[];
  /**
   * Whether a clip plays source footage (video, audio), so that a clip lying
   * across the whole range becomes a head and a tail. A clip with no source
   * time (an image) only gets shorter. Default: clips on video and audio tracks.
   */
  readonly hasSourceTime?: (clip: Clip, track: Track) => boolean;
  /** Playback rate and direction. Default: the clip's own `speed`/`reversed`. */
  readonly speedOf?: (clip: Clip) => { speed: number; reversed: boolean };
  /** Id for the tail piece of a clip cut in two. */
  readonly newClipId: (sourceClipId: string) => string;
}

export interface RippleEngineUpdate {
  readonly id: string;
  readonly kind: string;
  readonly trackId: string;
  readonly startTime: number;
  readonly duration: number;
  /** Present only when the keyframes changed. */
  readonly keyframes?: Keyframe[];
}

export interface RippleRangePlan {
  readonly ok: true;
  readonly start: number;
  readonly end: number;
  readonly delta: number;
  /** The new contents of every track that changes. */
  readonly tracks: Array<{ trackId: string; clips: Clip[]; transitions: Transition[] }>;
  /** Clips that lay wholly inside the range. */
  readonly removed: string[];
  /** Clips that lost part of themselves; `newClipId` is the tail of one cut in two. */
  readonly cut: Array<{ clipId: string; newClipId?: string }>;
  /** Clips that only moved left. */
  readonly shifted: string[];
  readonly engineRemoved: Array<{ id: string; kind: string; trackId: string }>;
  readonly engineUpdated: RippleEngineUpdate[];
  /** The new caption list, or null when captions are untouched. */
  readonly subtitles: Subtitle[] | null;
  readonly captions: { removed: number; trimmed: number; shifted: number };
  /** The new marker list, or null when markers are untouched. */
  readonly markers: Marker[] | null;
  readonly markerCounts: { removed: number; shifted: number };
  /** Transitions that joined a clip the range removed. */
  readonly transitionsRemoved: string[];
  /** Where a timeline time lands after the cut. */
  readonly mapTime: (time: number) => number;
}

export interface RippleRangeRefusal {
  readonly ok: false;
  readonly error: string;
  readonly lockedTracks?: string[];
}

function defaultSpeed(clip: Clip): { speed: number; reversed: boolean } {
  const speed =
    typeof clip.speed === "number" && Number.isFinite(clip.speed) && clip.speed > 0
      ? clip.speed
      : 1;
  return { speed, reversed: clip.reversed === true };
}

/** The clip with `headCut` timeline seconds taken off its front and `tailCut` off its back. */
function trimSource(
  clip: Clip,
  headCut: number,
  tailCut: number,
  sourceTimed: boolean,
  rate: { speed: number; reversed: boolean },
): Pick<Clip, "inPoint" | "outPoint" | "duration"> {
  const duration = tidy(clip.duration - headCut - tailCut);
  if (!sourceTimed) {
    // An image has no source time. Where in/out simply mirror the length (as the
    // background clip's do) keep them mirroring it; otherwise leave them alone.
    const mirrors = Math.abs(clip.outPoint - clip.inPoint - clip.duration) < 1e-3;
    return {
      inPoint: clip.inPoint,
      outPoint: mirrors ? tidy(clip.inPoint + duration) : clip.outPoint,
      duration,
    };
  }
  const head = headCut * rate.speed;
  const tail = tailCut * rate.speed;
  // A reversed clip plays its source from the out point backwards, so the
  // seconds cut from its front on the timeline come off the END of the source.
  return rate.reversed
    ? { inPoint: tidy(clip.inPoint + tail), outPoint: tidy(clip.outPoint - head), duration }
    : { inPoint: tidy(clip.inPoint + head), outPoint: tidy(clip.outPoint - tail), duration };
}

export function planRippleRange(input: RippleRangeInput): RippleRangePlan | RippleRangeRefusal {
  const start = Math.max(0, input.start);
  const end = input.end;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start <= EPS) {
    return { ok: false, error: "The range to remove needs an end later than its start." };
  }
  const delta = tidy(end - start);
  const mapTime = (t: number) => (t <= start ? t : t >= end ? tidy(t - delta) : start);

  const only = input.trackIds ? new Set(input.trackIds) : null;
  if (only) {
    const known = new Set(input.tracks.map((t) => t.id));
    const unknown = [...only].filter((id) => !known.has(id));
    if (unknown.length > 0) {
      return { ok: false, error: `No such track: ${unknown.join(", ")}.` };
    }
  }
  const selected = (track: Track) => (only ? only.has(track.id) : track.type !== "background");
  const engineClips = input.engineClips ?? [];
  const subtitlesIn = input.subtitles ?? [];
  const captionTracks = input.tracks.filter((t) => t.type === "captions");
  const subtitleTrackId = (s: Subtitle) => s.trackId ?? captionTracks[0]?.id;
  const subtitleSelected = (s: Subtitle) => {
    if (!only) return true;
    const id = subtitleTrackId(s);
    return id !== undefined && only.has(id);
  };

  // A locked track cannot be edited, and leaving it behind while everything
  // else moves left would put it out of step with the rest for good.
  const locked: string[] = [];
  for (const track of input.tracks) {
    if (!selected(track) || !track.locked) continue;
    const touched =
      track.clips.some(
        (c) => c.duration < RIPPLE_SENTINEL_DURATION_SEC && c.startTime + c.duration > start + EPS,
      ) ||
      engineClips.some(
        (c) =>
          c.trackId === track.id &&
          c.duration < RIPPLE_SENTINEL_DURATION_SEC &&
          c.startTime + c.duration > start + EPS,
      ) ||
      (track.type === "captions" &&
        subtitlesIn.some((s) => subtitleTrackId(s) === track.id && s.endTime > start + EPS));
    if (touched) locked.push(track.name || track.id);
  }
  if (locked.length > 0) {
    return {
      ok: false,
      lockedTracks: locked,
      error: `Locked track${locked.length === 1 ? "" : "s"} ${locked
        .map((n) => `"${n}"`)
        .join(", ")} ${locked.length === 1 ? "has" : "have"} content after ${tidy(start)} s, which would fall out of step with everything else. Unlock ${
        locked.length === 1 ? "it" : "them"
      }, or pass trackIds that leave ${locked.length === 1 ? "it" : "them"} out.`,
    };
  }

  const hasSourceTime =
    input.hasSourceTime ?? ((_clip: Clip, track: Track) => track.type === "video" || track.type === "audio");
  const speedOf = input.speedOf ?? defaultSpeed;

  const removed: string[] = [];
  const cut: Array<{ clipId: string; newClipId?: string }> = [];
  const shifted: string[] = [];
  const transitionsRemoved: string[] = [];
  const tracks: RippleRangePlan["tracks"] = [];

  for (const track of input.tracks) {
    if (!selected(track)) continue;
    let changed = false;
    const clips: Clip[] = [];
    // Clips gone from the track, and where a clip cut in two now ends: its
    // tail piece carries the original end, and any transition on it.
    const gone = new Set<string>();
    const endOwner = new Map<string, string>();
    for (const clip of track.clips) {
      const a = clip.startTime;
      const b = clip.startTime + clip.duration;
      if (clip.duration >= RIPPLE_SENTINEL_DURATION_SEC || b <= start + EPS) {
        clips.push(clip);
        continue;
      }
      changed = true;
      if (a >= end - EPS) {
        shifted.push(clip.id);
        clips.push({ ...clip, startTime: tidy(a - delta) });
        continue;
      }
      // Whether anything of the clip is left before the range, and after it. The
      // tolerance is the same one every test above uses, so a clip that starts
      // a hair before the range is not left with a zero-length head.
      const keepsHead = a < start - EPS;
      const keepsTail = b > end + EPS;
      if (!keepsHead && !keepsTail) {
        removed.push(clip.id);
        gone.add(clip.id);
        continue;
      }
      const sourceTimed = hasSourceTime(clip, track);
      const rate = speedOf(clip);
      const keyframes = clip.keyframes ?? [];
      // Where the range starts and ends, in seconds from the clip's own start.
      const from = start - a;
      const to = end - a;

      if (keepsHead && keepsTail && !sourceTimed) {
        // An image or other still: the same clip, shorter by the range.
        cut.push({ clipId: clip.id });
        clips.push({
          ...clip,
          ...trimSource(clip, 0, delta, false, rate),
          keyframes: cutKeyframes(keyframes, clip.duration, from, to),
        });
        continue;
      }
      if (keepsHead && keepsTail) {
        // Footage: a head up to the range and a tail from its end, each cut on
        // the frame the range starts or ends on.
        const newClipId = input.newClipId(clip.id);
        cut.push({ clipId: clip.id, newClipId });
        endOwner.set(clip.id, newClipId);
        const head = trimSource(clip, 0, b - start, true, rate);
        const tail = trimSource(clip, to, 0, true, rate);
        clips.push(
          {
            ...clip,
            ...head,
            keyframes: cutKeyframes(keyframes, clip.duration, from, clip.duration, {
              dropExit: true,
              exact: true,
            }),
            ...automationFor(clip, 0, from),
            ...fadeFor(clip, head.duration, true, false),
          },
          {
            ...clip,
            id: newClipId,
            startTime: tidy(start),
            ...tail,
            keyframes: cutKeyframes(keyframes, clip.duration, 0, to, {
              dropEntry: true,
              exact: true,
            }),
            ...automationFor(clip, to, clip.duration),
            ...fadeFor(clip, tail.duration, false, true),
          },
        );
        continue;
      }

      cut.push({ clipId: clip.id });
      if (keepsHead) {
        // The range takes the clip's end.
        const kept = trimSource(clip, 0, b - start, sourceTimed, rate);
        clips.push({
          ...clip,
          ...kept,
          keyframes: cutKeyframes(keyframes, clip.duration, from, clip.duration, {
            exact: sourceTimed,
          }),
          ...(sourceTimed ? automationFor(clip, 0, from) : {}),
          ...fadeFor(clip, kept.duration, true, true),
        });
      } else {
        // The range takes the clip's start; what is left begins where the range did.
        const kept = trimSource(clip, to, 0, sourceTimed, rate);
        clips.push({
          ...clip,
          startTime: tidy(start),
          ...kept,
          keyframes: cutKeyframes(keyframes, clip.duration, 0, to, { exact: sourceTimed }),
          ...(sourceTimed ? automationFor(clip, to, clip.duration) : {}),
          ...fadeFor(clip, kept.duration, true, true),
        });
      }
    }

    // A transition sits on the cut between its two clips, and that cut survives
    // whenever both clips do: they still meet, at the same place or at the
    // range's start. It goes only with a clip it joins. The tail piece of a clip
    // cut in two carries that clip's end, and so the transition there; one that
    // is now longer than a shortened clip is held to it, as the transition
    // engine itself would.
    const lengths = new Map(clips.map((c) => [c.id, c.duration]));
    const transitionsIn = track.transitions ?? [];
    let transitionsChanged = false;
    const transitions: Transition[] = [];
    for (const t of transitionsIn) {
      if (gone.has(t.clipAId) || gone.has(t.clipBId)) {
        transitionsRemoved.push(t.id);
        transitionsChanged = true;
        continue;
      }
      const clipAId = endOwner.get(t.clipAId) ?? t.clipAId;
      const room = Math.min(
        lengths.get(clipAId) ?? t.duration,
        lengths.get(t.clipBId) ?? t.duration,
      );
      if (clipAId === t.clipAId && t.duration <= room + EPS) {
        transitions.push(t);
        continue;
      }
      transitionsChanged = true;
      transitions.push({ ...t, clipAId, duration: tidy(Math.min(t.duration, room)) });
    }
    if (changed || transitionsChanged) {
      tracks.push({ trackId: track.id, clips, transitions });
    }
  }

  const selectedTrackIds = new Set(input.tracks.filter(selected).map((t) => t.id));
  const engineRemoved: RippleRangePlan["engineRemoved"] = [];
  const engineUpdated: RippleEngineUpdate[] = [];
  for (const clip of engineClips) {
    if (!selectedTrackIds.has(clip.trackId)) continue;
    if (clip.duration >= RIPPLE_SENTINEL_DURATION_SEC) continue;
    const a = clip.startTime;
    const b = clip.startTime + clip.duration;
    const timelineKeys = clip.keyframeTimes === "timeline";
    const keyframes = clip.keyframes ?? [];
    if (b <= start + EPS) {
      // The clip itself stays, but keys held in timeline seconds can sit past its end.
      if (timelineKeys && keyframes.some((kf) => kf.time > start + EPS)) {
        engineUpdated.push({
          id: clip.id,
          kind: clip.kind,
          trackId: clip.trackId,
          startTime: clip.startTime,
          duration: clip.duration,
          keyframes: cutTimelineKeyframes(keyframes, start, end),
        });
      }
      continue;
    }
    if (a >= start - EPS && b <= end + EPS) {
      engineRemoved.push({ id: clip.id, kind: clip.kind, trackId: clip.trackId });
      removed.push(clip.id);
      continue;
    }
    const newStart = mapTime(a);
    const newDuration = tidy(mapTime(b) - newStart);
    let nextKeyframes: Keyframe[] | undefined;
    if (keyframes.length > 0) {
      if (timelineKeys) {
        nextKeyframes = cutTimelineKeyframes(keyframes, start, end);
      } else if (newDuration < clip.duration - EPS) {
        const from = Math.max(0, start - a);
        const to = Math.min(clip.duration, end - a);
        nextKeyframes = cutKeyframes(keyframes, clip.duration, from, to);
      }
    }
    if (newDuration < clip.duration - EPS) cut.push({ clipId: clip.id });
    else shifted.push(clip.id);
    engineUpdated.push({
      id: clip.id,
      kind: clip.kind,
      trackId: clip.trackId,
      startTime: newStart,
      duration: newDuration,
      ...(nextKeyframes ? { keyframes: nextKeyframes } : {}),
    });
  }

  // Captions, with their word timings.
  const captions = { removed: 0, trimmed: 0, shifted: 0 };
  let subtitlesChanged = false;
  const subtitles: Subtitle[] = [];
  for (const sub of subtitlesIn) {
    if (!subtitleSelected(sub) || sub.endTime <= start + EPS) {
      subtitles.push(sub);
      continue;
    }
    subtitlesChanged = true;
    const newStart = mapTime(sub.startTime);
    const newEnd = mapTime(sub.endTime);
    if (newEnd - newStart <= EPS) {
      captions.removed += 1;
      continue;
    }
    let words: SubtitleWord[] | undefined;
    let text = sub.text;
    if (sub.words && sub.words.length > 0) {
      words = [];
      for (const word of sub.words) {
        const ws = Math.max(newStart, mapTime(word.startTime));
        const we = Math.min(newEnd, mapTime(word.endTime));
        if (we - ws > EPS) words.push({ ...word, startTime: ws, endTime: we });
      }
      // The words that were spoken inside the removed stretch are gone from the
      // audio, so they leave the caption's text too.
      if (words.length !== sub.words.length) {
        if (words.length === 0) {
          captions.removed += 1;
          continue;
        }
        text = words.map((w) => w.text).join(" ");
      }
    }
    const lengthChanged = Math.abs(newEnd - newStart - (sub.endTime - sub.startTime)) > EPS;
    if (lengthChanged) captions.trimmed += 1;
    else captions.shifted += 1;
    subtitles.push({
      ...sub,
      text,
      startTime: newStart,
      endTime: newEnd,
      ...(words ? { words } : {}),
    });
  }

  // Markers describe the timeline as a whole, so they follow only when the
  // whole timeline is cut.
  const markerCounts = { removed: 0, shifted: 0 };
  let markers: Marker[] | null = null;
  if (!only && input.markers && input.markers.some((m) => m.time > start + EPS)) {
    markers = [];
    for (const marker of input.markers) {
      if (marker.time <= start + EPS) markers.push(marker);
      else if (marker.time < end - EPS) markerCounts.removed += 1;
      else {
        markerCounts.shifted += 1;
        markers.push({ ...marker, time: tidy(marker.time - delta) });
      }
    }
  }

  return {
    ok: true,
    start,
    end,
    delta,
    tracks,
    removed,
    cut,
    shifted,
    engineRemoved,
    engineUpdated,
    subtitles: subtitlesChanged ? subtitles : null,
    captions,
    markers,
    markerCounts,
    transitionsRemoved,
    mapTime,
  };
}
