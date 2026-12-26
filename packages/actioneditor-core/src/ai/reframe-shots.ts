/**
 * Shots for a reframe: where the camera cuts, and who each shot frames.
 *
 * A reframe that takes the largest face on every frame slides across the
 * picture when the camera cuts, and swings between two people who share a
 * shot. Here each shot gets one subject and holds it, and the window cuts
 * when the shot does:
 *   - one person in the shot: the window follows that person;
 *   - the file knows who is talking (hints from the vision index): the window
 *     is on that person, and the whole picture shows when they are only a
 *     thumbnail;
 *   - two people who both fit the window: it holds both;
 *   - two people who do not fit and no word on who is talking: the whole
 *     picture shows, since either choice could leave the speaker out;
 *   - nobody: the centre.
 *
 * Pure: no canvas and no video. The engine samples the frames and the faces
 * (auto-reframe-engine.ts) and hands them over.
 */

export interface ShotBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ShotFace = ShotBox & { confidence: number };

/**
 * Who the file says is on screen at one moment, from the vision index
 * (lib/source/vision/reframe-subjects.ts). `time` is seconds from the start
 * of the analysed window and the box is in this video's pixels.
 */
export interface SubjectHint {
  time: number;
  /** The talking person's face, or null when they have none here. */
  box: ShotBox | null;
  /** The talking person is only a thumbnail here (a shared screen's corner tile). */
  whole?: boolean;
  /** Another voice takes over here: the window cuts even when the camera does not. */
  cut?: boolean;
}

/**
 * face: one person, followed. people: two people, both held. whole: the whole
 * picture with a filled background. center: nobody found, the middle.
 */
export type ShotMode = "face" | "people" | "whole" | "center";

export interface PlannedShot {
  /** First frame of the shot. */
  startFrame: number;
  /** One past its last frame. */
  endFrame: number;
  mode: ShotMode;
  /** talking: the vision index said who is talking. faces: chosen from the faces found. */
  source: "talking" | "faces";
  /** How far the window moved in on a far subject (punchInFor): 1 or absent is the full-height window. */
  punchIn?: number;
}

export interface ShotPlan {
  shots: PlannedShot[];
  /** The subject on each frame, or null where the shot has none (whole, center). */
  subjects: Array<ShotBox | null>;
}

/** A picture cut makes neighbouring samples differ by at least this share of full brightness. */
export const CUT_MIN_DIFFERENCE = 0.06;
/** ... and by this many times what the samples around it differ by, so fast motion is not a cut. */
export const CUT_OVER_NEIGHBOURS = 3;
/** How many samples each side set what "around it" is. */
const NEIGHBOUR_SAMPLES = 6;
/** A shot shorter than this joins the one before it. */
export const MIN_SHOT_SEC = 0.4;
/** A change of voice this close to a picture cut is that cut. */
export const VOICE_CUT_SNAP_SEC = 1;
/** A second person counts when they weigh this much of the first, and are seen this often. */
const SECOND_PERSON_WEIGHT = 0.4;
const SECOND_PERSON_SEEN = 0.5;
/** A face seen on fewer than this share of a shot's samples is a detector slip, when another is seen more. */
const STEADY_SEEN = 0.3;
/** ... unless it is a large one, found surely, now and then through at least half of the shot: somebody mostly turned away. */
const FRONT_SEEN = 0.1;
const FRONT_SEEN_SAMPLES = 3;
const FRONT_CONFIDENCE = 0.7;
const FRONT_SPREAD = 0.5;
/** A face with less than this share of the area of the one in front is somebody in the background. */
const BACKGROUND_AREA = 0.4;

/** Mean difference of two brightness thumbnails, 0 to 1. */
export function frameDifference(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(a[i] - b[i]);
  return sum / n / 255;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Which gaps between samples hold a cut. `differences[i]` is the difference
 * between sample i and sample i + 1; the answer lists every such i.
 */
export function findCuts(differences: readonly number[]): number[] {
  const cuts: number[] = [];
  for (let i = 0; i < differences.length; i++) {
    const d = differences[i];
    if (d < CUT_MIN_DIFFERENCE) continue;
    const around: number[] = [];
    for (let j = Math.max(0, i - NEIGHBOUR_SAMPLES); j <= Math.min(differences.length - 1, i + NEIGHBOUR_SAMPLES); j++) {
      if (j !== i) around.push(differences[j]);
    }
    if (d >= CUT_OVER_NEIGHBOURS * (median(around) + 0.004)) cuts.push(i);
  }
  return cuts;
}

const area = (b: ShotBox) => b.width * b.height;
const centreX = (b: ShotBox) => b.x + b.width / 2;
const centreY = (b: ShotBox) => b.y + b.height / 2;

/**
 * Whether two boxes can be one person a moment apart: close for their size
 * and not much bigger or smaller (lib/source/vision/box-motion.ts sameSubject).
 */
export function sameSubject(a: ShotBox, b: ShotBox): boolean {
  const reach = Math.max(a.width, a.height, b.width, b.height);
  if (Math.hypot(centreX(a) - centreX(b), centreY(a) - centreY(b)) > reach) return false;
  const within = (x: number, y: number) => x > 0 && y > 0 && Math.max(x, y) / Math.min(x, y) <= 2;
  return within(a.width, b.width) && within(a.height, b.height);
}

function lerpBox(a: ShotBox, b: ShotBox, u: number): ShotBox {
  return {
    x: a.x + (b.x - a.x) * u,
    y: a.y + (b.y - a.y) * u,
    width: a.width + (b.width - a.width) * u,
    height: a.height + (b.height - a.height) * u,
  };
}

function unionBox(a: ShotBox, b: ShotBox): ShotBox {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

type TrackPoint = { frame: number; box: ShotBox };
type Track = { points: TrackPoint[]; weight: number; confidence: number[] };

/** The faces of one shot's samples joined into people, the heaviest first. */
function tracksOf(samples: ReadonlyArray<{ frame: number; faces: readonly ShotFace[] }>): Track[] {
  const tracks: Track[] = [];
  for (const sample of samples) {
    const taken = new Set<Track>();
    // Larger faces choose first, so a small false detection cannot take a person's track.
    for (const face of [...sample.faces].sort((a, b) => area(b) - area(a))) {
      let best: Track | null = null;
      let bestGap = Number.POSITIVE_INFINITY;
      for (const track of tracks) {
        if (taken.has(track)) continue;
        const last = track.points[track.points.length - 1].box;
        if (!sameSubject(last, face)) continue;
        const gap = Math.hypot(centreX(last) - centreX(face), centreY(last) - centreY(face));
        if (gap < bestGap) {
          best = track;
          bestGap = gap;
        }
      }
      const box = { x: face.x, y: face.y, width: face.width, height: face.height };
      const weight = area(face) * Math.max(0.05, face.confidence);
      if (best) {
        best.points.push({ frame: sample.frame, box });
        best.weight += weight;
        best.confidence.push(face.confidence);
        taken.add(best);
      } else {
        const made = { points: [{ frame: sample.frame, box }], weight, confidence: [face.confidence] };
        tracks.push(made);
        taken.add(made);
      }
    }
  }
  return tracks.sort((a, b) => b.weight - a.weight);
}

function medianBox(points: readonly TrackPoint[]): ShotBox {
  return {
    x: median(points.map((p) => p.box.x)),
    y: median(points.map((p) => p.box.y)),
    width: median(points.map((p) => p.box.width)),
    height: median(points.map((p) => p.box.height)),
  };
}

/**
 * The people a shot is of, the heaviest first. A small face behind the main person is found on every
 * sample while theirs is missed each time they look down or turn: it is still their shot.
 */
function peopleIn(tracks: readonly Track[], samples: number, frames: number): Track[] {
  const size = (t: Track) => area(medianBox(t.points));
  const steady = tracks.filter((t) => t.points.length >= Math.max(1, samples * STEADY_SEEN));
  const people = steady.length ? steady : tracks.slice(0, 1);
  const inFront = tracks.filter(
    (t) =>
      t.points.length >= Math.max(FRONT_SEEN_SAMPLES, samples * FRONT_SEEN) &&
      median(t.confidence) >= FRONT_CONFIDENCE &&
      t.points[t.points.length - 1].frame - t.points[0].frame >= frames * FRONT_SPREAD,
  );
  const largest = Math.max(0, ...inFront.map(size));
  const background = (t: Track) => size(t) < largest * BACKGROUND_AREA;
  if (!people.some(background)) return people;
  return tracks.filter((t) => (people.includes(t) || inFront.includes(t)) && !background(t));
}

/** A track's box on a frame: between two points it slides, past its ends it holds. */
function boxAt(points: readonly TrackPoint[], frame: number): ShotBox {
  if (frame <= points[0].frame) return points[0].box;
  for (let i = 1; i < points.length; i++) {
    if (frame > points[i].frame) continue;
    const a = points[i - 1];
    const b = points[i];
    return lerpBox(a.box, b.box, (frame - a.frame) / Math.max(1, b.frame - a.frame));
  }
  return points[points.length - 1].box;
}

export interface PlanShotsInput {
  totalFrames: number;
  frameRate: number;
  /** The frames that were looked at, in order, each with the faces found on it. */
  samples: ReadonlyArray<{ frame: number; faces: readonly ShotFace[] }>;
  /** Frames a new shot starts on (the picture cut). */
  cutFrames: readonly number[];
  /** The window of the target's shape, in source pixels. */
  cropWidth: number;
  cropHeight: number;
  /** Who is talking, when the file knows. */
  hints?: readonly SubjectHint[];
  /**
   * A brightness thumbnail per sample (same order as `samples`, null where a
   * frame could not be read), `columns` wide. With it, a shot nobody was found
   * in is checked for movement the centre window would leave out.
   */
  thumbnails?: { columns: number; frames: ReadonlyArray<Uint8Array | null> };
  /** Width of the source, for placing the window against the thumbnails. */
  sourceWidth?: number;
}

/** Movement outside the centre window, above this share of all of it, shows the whole picture. */
export const MOVEMENT_OUTSIDE_LIMIT = 0.4;
/** Movement that stands out from the picture's noise must be this share of all change to count. */
const MOVEMENT_MIN_SHARE = 0.2;

/**
 * Share of a shot's movement that falls outside a centred window, or null when
 * nothing in the shot moves more than the rest of it (a still picture, or noise
 * alike everywhere). People who were too small or side-on for the face finder
 * still move: a wide shot of two people talking has its movement at the sides.
 */
export function movementOutsideCentre(
  frames: ReadonlyArray<Uint8Array | null>,
  columns: number,
  windowShare: number,
): number | null {
  if (columns <= 0) return null;
  const energy = new Array<number>(columns).fill(0);
  let pairs = 0;
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1];
    const b = frames[i];
    if (!a || !b || a.length !== b.length) continue;
    for (let p = 0; p < a.length; p++) energy[p % columns] += Math.abs(a[p] - b[p]);
    pairs += 1;
  }
  if (pairs === 0) return null;
  const total = energy.reduce((x, y) => x + y, 0);
  const floor = median(energy);
  const excess = energy.map((e) => Math.max(0, e - floor));
  const moved = excess.reduce((x, y) => x + y, 0);
  if (total <= 0 || moved < total * MOVEMENT_MIN_SHARE) return null;
  const half = (Math.min(1, Math.max(0, windowShare)) * columns) / 2;
  const lo = columns / 2 - half;
  const hi = columns / 2 + half;
  let outside = 0;
  for (let c = 0; c < columns; c++) {
    // The part of this column outside [lo, hi).
    const inside = Math.max(0, Math.min(c + 1, hi) - Math.max(c, lo));
    outside += excess[c] * (1 - inside);
  }
  return outside / moved;
}

/** A subject whose middle stays within this share of the window (all but its few furthest points) is held, not followed. */
const STEADY_SUBJECT_SHARE = 0.25;

function staysPut(points: readonly TrackPoint[], cropWidth: number, cropHeight: number): boolean {
  const spread = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    const lo = sorted[Math.floor((sorted.length - 1) * 0.05)];
    const hi = sorted[Math.ceil((sorted.length - 1) * 0.95)];
    return hi - lo;
  };
  const xs = points.map((p) => p.box.x + p.box.width / 2);
  const ys = points.map((p) => p.box.y + p.box.height / 2);
  return spread(xs) <= cropWidth * STEADY_SUBJECT_SHARE && spread(ys) <= cropHeight * STEADY_SUBJECT_SHARE;
}

/** One subject per shot, and where it is on every frame. */
export function planShots(input: PlanShotsInput): ShotPlan {
  const { totalFrames, frameRate } = input;
  const subjects: Array<ShotBox | null> = new Array(Math.max(0, totalFrames)).fill(null);
  if (totalFrames <= 0) return { shots: [], subjects };

  const hints = [...(input.hints ?? [])].sort((a, b) => a.time - b.time);
  const hintFrame = (h: SubjectHint) => Math.round(h.time * frameRate);
  const minFrames = Math.max(1, Math.round(MIN_SHOT_SEC * frameRate));

  const starts = new Set<number>([0]);
  const pictureCuts = input.cutFrames.map((f) => Math.round(f)).filter((f) => f > 0 && f < totalFrames);
  for (const f of pictureCuts) starts.add(f);
  // A voice changes a moment before or after the editor cut to that person:
  // near a picture cut, the picture cut is the one that counts.
  const snapFrames = Math.round(VOICE_CUT_SNAP_SEC * frameRate);
  for (const h of hints) {
    const f = hintFrame(h);
    if (!h.cut || f <= 0 || f >= totalFrames) continue;
    if (pictureCuts.some((c) => Math.abs(c - f) <= snapFrames)) continue;
    starts.add(f);
  }
  const ordered = [...starts].sort((a, b) => a - b);
  const kept: number[] = [];
  for (const f of ordered) {
    if (kept.length && f - kept[kept.length - 1] < minFrames) continue;
    kept.push(f);
  }
  // A sliver before the end joins the shot before it too.
  if (kept.length > 1 && totalFrames - kept[kept.length - 1] < minFrames) kept.pop();

  const shots: PlannedShot[] = [];
  for (let s = 0; s < kept.length; s++) {
    const startFrame = kept[s];
    const endFrame = s + 1 < kept.length ? kept[s + 1] : totalFrames;
    const inShot = input.samples.filter((x) => x.frame >= startFrame && x.frame < endFrame);
    const tracks = tracksOf(inShot);
    const said = hints.filter((h) => {
      const f = hintFrame(h);
      return f >= startFrame && f < endFrame;
    });

    let mode: ShotMode = "center";
    let source: PlannedShot["source"] = "faces";
    let points: TrackPoint[] | null = null;

    const shown = said.filter((h) => h.box);
    if (shown.length) {
      // The index named the talking face: follow the person found there, so the
      // window moves with them between the index's stills.
      source = "talking";
      mode = "face";
      // The person most of the shot's hints point at: one from just before a cut can name the last shot's speaker.
      let match: Track | null = null;
      let most = 0;
      for (const track of tracks) {
        let agreed = 0;
        for (const h of shown) {
          const at = hintFrame(h);
          const near = [...track.points].sort((a, b) => Math.abs(a.frame - at) - Math.abs(b.frame - at))[0];
          if (near && sameSubject(near.box, h.box as ShotBox)) agreed += 1;
        }
        if (agreed > most) {
          most = agreed;
          match = track;
        }
      }
      points = match ? match.points : shown.map((h) => ({ frame: hintFrame(h), box: h.box as ShotBox }));
    } else if (said.length && said.every((h) => h.whole)) {
      source = "talking";
      mode = "whole";
    } else if (tracks.length) {
      const people = peopleIn(tracks, inShot.length, endFrame - startFrame);
      const first = people[0];
      const second = people[1];
      const two =
        second &&
        second.weight >= first.weight * SECOND_PERSON_WEIGHT &&
        second.points.length >= inShot.length * SECOND_PERSON_SEEN;
      if (!two) {
        mode = "face";
        points = first.points;
      } else {
        const both = unionBox(medianBox(first.points), medianBox(second.points));
        if (both.width <= input.cropWidth * 0.9 && both.height <= input.cropHeight) {
          mode = "people";
          points = [{ frame: startFrame, box: both }];
        } else {
          mode = "whole";
        }
      }
    }

    // Nobody found: before settling on the centre, see whether what moves is
    // out at the sides, where the centre window would leave it out.
    if (mode === "center" && input.thumbnails && input.sourceWidth) {
      const frames: Array<Uint8Array | null> = [];
      input.samples.forEach((x, k) => {
        if (x.frame >= startFrame && x.frame < endFrame) frames.push(input.thumbnails?.frames[k] ?? null);
      });
      const outside = movementOutsideCentre(frames, input.thumbnails.columns, input.cropWidth / input.sourceWidth);
      if (outside != null && outside > MOVEMENT_OUTSIDE_LIMIT) mode = "whole";
    }

    // A subject that stays in one place gets a window that stays still: a
    // seated person's head moves a little all the time, and a window that
    // follows every bit of it reads as a shaky camera.
    if (points && points.length > 1 && staysPut(points, input.cropWidth, input.cropHeight)) {
      points = [{ frame: startFrame, box: medianBox(points) }];
    }

    if (points?.length) {
      const sorted = [...points].sort((a, b) => a.frame - b.frame);
      for (let f = startFrame; f < endFrame; f++) subjects[f] = boxAt(sorted, f);
    }
    shots.push({ startFrame, endFrame, mode, source });
  }
  return { shots, subjects };
}

/** A sliver of another shot at a clip's start or end, from the picture cuts. */
export interface EdgeSlivers {
  /** The clip opens on a sliver of another shot: the frame the first real shot starts on. */
  leadFrame: number | null;
  /** The clip ends on a sliver of another shot: the frame that sliver starts on. */
  tailFrame: number | null;
}

/**
 * A clip is cut by its words, so it can start a few frames before the camera
 * cuts to the speaker, or run a few frames past the cut away from them. Those
 * frames show somebody else for a blink. A picture cut closer than
 * MIN_SHOT_SEC to either end marks one; two or more cuts that close together
 * are quick cutting, not a sliver, and are left alone.
 */
export function edgeSlivers(cutFrames: readonly number[], totalFrames: number, frameRate: number): EdgeSlivers {
  const minFrames = Math.max(1, Math.round(MIN_SHOT_SEC * frameRate));
  const none: EdgeSlivers = { leadFrame: null, tailFrame: null };
  if (totalFrames < minFrames * 4) return none;
  const cuts = cutFrames.map((f) => Math.round(f)).filter((f) => f > 0 && f < totalFrames);
  const lead = cuts.filter((f) => f < minFrames);
  const tail = cuts.filter((f) => totalFrames - f < minFrames);
  return {
    leadFrame: lead.length === 1 ? lead[0] : null,
    tailFrame: tail.length === 1 ? tail[0] : null,
  };
}

/** A face shorter than this share of the window's height is far away. */
export const FAR_FACE_SHARE = 0.14;
/**
 * The most the window moves in on a far face. The picture is enlarged by this
 * much on top of the reframe's own enlargement, so it stays modest.
 */
export const MAX_PUNCH_IN = 1.35;
/** A window that moved in keeps its subject's centre this far from its sides, as a share of its width. */
export const PUNCH_IN_SIDE_MARGIN = 1 / 3;

/**
 * How far to move the window in on one person: 1 leaves the full-height
 * window. A speaker in a wide shot is a small figure in a tall frame; a
 * smaller window makes them bigger, up to MAX_PUNCH_IN.
 */
export function punchInFor(faceHeight: number, cropHeight: number): number {
  if (!(faceHeight > 0) || !(cropHeight > 0)) return 1;
  const share = faceHeight / cropHeight;
  if (share >= FAR_FACE_SHARE) return 1;
  return Math.min(MAX_PUNCH_IN, FAR_FACE_SHARE / share);
}

/** The shot a frame is in. */
export function shotAt(shots: readonly PlannedShot[], frame: number): PlannedShot | null {
  for (const shot of shots) if (frame >= shot.startFrame && frame < shot.endFrame) return shot;
  return shots[shots.length - 1] ?? null;
}

/** What a plan came to, for the job's result. */
export interface ShotSummary {
  shots: number;
  /** Shots by what they frame. */
  face: number;
  people: number;
  whole: number;
  center: number;
  /** Shots framed on whoever the vision index said was talking. */
  talking: number;
  /** Shots whose window moved in on a far subject. */
  closer?: number;
  /** Share of the clip's frames that show the whole picture. */
  wholeShare: number;
}

export function summarizeShots(shots: readonly PlannedShot[]): ShotSummary {
  const out: ShotSummary = { shots: shots.length, face: 0, people: 0, whole: 0, center: 0, talking: 0, wholeShare: 0 };
  let frames = 0;
  let wholeFrames = 0;
  for (const shot of shots) {
    out[shot.mode] += 1;
    if (shot.source === "talking") out.talking += 1;
    if ((shot.punchIn ?? 1) > 1) out.closer = (out.closer ?? 0) + 1;
    const length = shot.endFrame - shot.startFrame;
    frames += length;
    if (shot.mode === "whole") wholeFrames += length;
  }
  out.wholeShare = frames > 0 ? wholeFrames / frames : 0;
  return out;
}
