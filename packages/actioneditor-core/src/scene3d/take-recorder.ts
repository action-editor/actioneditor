/**
 * take-recorder.ts — turning a live performance into timeline data.
 *
 * You drive a character around a scene, this samples where they were, and what
 * comes out the other side is ordinary keyframes and actions on their clip.
 * That conversion is the whole point: the performance is captured live, with
 * all the frame-rate and input jitter that implies, but what gets stored is
 * data the renderer already evaluates as a pure function of time. So a take
 * scrubs, re-times, and exports exactly like something hand-animated, and the
 * non-determinism stops at the moment recording ends.
 *
 * The other half of the job is throwing most of it away. Sampling at 30 Hz for
 * a minute is 1,800 points per axis, which is unreadable in a timeline and
 * slow to evaluate. Playback error, not sample count, is what matters, so the
 * curve is simplified until dropping another point would visibly move the
 * character.
 */

import type { Keyframe } from "../types/timeline";
import type { Vector3D } from "../types/composition";
import { GAIT_SPEED, type ObjectAction } from "./types";

/** One moment of a performance, in timeline seconds and metres. */
export interface TakeSample {
  readonly t: number;
  readonly position: Vector3D;
  /** Facing, degrees about Y. */
  readonly rotationY: number;
  /**
   * Which locomotion cycle the body should be playing. Left out, it is
   * inferred from how fast the sampled position is moving.
   */
  readonly gait?: string;
}

export interface TakeOptions {
  /** Playback error allowed on position, metres. Default 2 cm. */
  readonly positionTolerance?: number;
  /** Playback error allowed on facing, degrees. Default 1.5°. */
  readonly rotationTolerance?: number;
  /**
   * Gait runs shorter than this are absorbed into their neighbour. Without it
   * a moment of hesitation mid-walk becomes a one-frame idle that reads as a
   * stutter in the legs.
   */
  readonly minActionSeconds?: number;
  /** Prefix for generated ids, so a re-record can replace its own output. */
  readonly idPrefix?: string;
}

export interface Take {
  readonly keyframes: Keyframe[];
  readonly actions: ObjectAction[];
  readonly sampleCount: number;
  readonly duration: number;
}

const DEFAULTS = {
  positionTolerance: 0.02,
  rotationTolerance: 1.5,
  minActionSeconds: 0.25,
};

/** Speed below which a character is standing still rather than walking. */
const IDLE_SPEED = 0.15;

interface Point {
  readonly t: number;
  readonly v: number;
}

/**
 * Ramer–Douglas–Peucker over a time series, measuring error the way playback
 * will: the vertical gap between a dropped sample and the straight line the
 * animation engine would draw through the ones either side of it.
 *
 * Iterative rather than recursive because a long take is deep enough to blow
 * the stack on a pathological curve.
 */
function simplify(points: readonly Point[], tolerance: number): Point[] {
  if (points.length <= 2) return [...points];

  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const span = stack.pop();
    if (!span) break;
    const [first, last] = span;
    if (last <= first + 1) continue;

    const start = points[first];
    const end = points[last];
    const spanTime = end.t - start.t;
    const slope = spanTime === 0 ? 0 : (end.v - start.v) / spanTime;

    let worst = 0;
    let worstIndex = -1;
    for (let i = first + 1; i < last; i++) {
      const point = points[i];
      const predicted = start.v + slope * (point.t - start.t);
      const error = Math.abs(point.v - predicted);
      if (error > worst) {
        worst = error;
        worstIndex = i;
      }
    }

    if (worstIndex >= 0 && worst > tolerance) {
      keep[worstIndex] = 1;
      stack.push([first, worstIndex], [worstIndex, last]);
    }
  }

  return points.filter((_, i) => keep[i] === 1);
}

/**
 * Removes the 360° jumps a facing angle makes when it crosses the wrap point,
 * so a character turning past south does not get a keyframe pair telling them
 * to spin all the way back around the other way.
 */
function unwrapDegrees(values: readonly number[]): number[] {
  const out: number[] = [];
  let offset = 0;
  for (let i = 0; i < values.length; i++) {
    if (i > 0) {
      const delta = values[i] - values[i - 1];
      if (delta > 180) offset -= 360;
      else if (delta < -180) offset += 360;
    }
    out.push(values[i] + offset);
  }
  return out;
}

/** Ground speed at each sample, from the samples either side of it. */
function speedsOf(samples: readonly TakeSample[]): number[] {
  return samples.map((sample, i) => {
    const previous = samples[Math.max(0, i - 1)];
    const next = samples[Math.min(samples.length - 1, i + 1)];
    const span = next.t - previous.t;
    if (span <= 0) return 0;
    const dx = next.position.x - previous.position.x;
    const dz = next.position.z - previous.position.z;
    return Math.hypot(dx, dz) / span;
  });
}

/** The locomotion cycle whose natural speed is closest to what was performed. */
export function gaitForSpeed(speed: number): string {
  if (speed < IDLE_SPEED) return "idle";
  let best = "walk";
  let bestError = Number.POSITIVE_INFINITY;
  for (const [name, natural] of Object.entries(GAIT_SPEED)) {
    const error = Math.abs(speed - natural);
    if (error < bestError) {
      bestError = error;
      best = name;
    }
  }
  return best;
}

interface Run {
  gait: string;
  start: number;
  end: number;
}

/** Consecutive samples sharing a gait, with the flickers smoothed out. */
function runsOf(
  samples: readonly TakeSample[],
  gaits: readonly string[],
  minSeconds: number,
): Run[] {
  const runs: Run[] = [];
  for (let i = 0; i < samples.length; i++) {
    const gait = gaits[i];
    const last = runs[runs.length - 1];
    if (last && last.gait === gait) last.end = samples[i].t;
    else runs.push({ gait, start: samples[i].t, end: samples[i].t });
  }

  // Absorb anything too short to read as a deliberate change, then merge the
  // neighbours it was separating in case they were the same cycle all along.
  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs.length === 1) break;
    if (runs[i].end - runs[i].start >= minSeconds) continue;
    const previous = runs[i - 1];
    const next = runs[i + 1];
    if (previous) previous.end = runs[i].end;
    else if (next) next.start = runs[i].start;
    runs.splice(i, 1);
  }
  for (let i = runs.length - 1; i > 0; i--) {
    if (runs[i].gait !== runs[i - 1].gait) continue;
    runs[i - 1].end = runs[i].end;
    runs.splice(i, 1);
  }

  return runs;
}

/** A corner of a route, with an optional time to be there by. */
export interface Waypoint {
  readonly x: number;
  readonly z: number;
  readonly y?: number;
  /** Timeline seconds. Derived from the gait's speed when left out. */
  readonly t?: number;
}

export interface PathOptions {
  /** Timeline second the route starts. Ignored if the first point has a `t`. */
  readonly startTime?: number;
  /** Cycle used to derive timings and drive the legs. Default `walk`. */
  readonly gait?: string;
  /** Turn to face the direction of travel. Default true. */
  readonly faceTravel?: boolean;
  /** Facing used when not travelling, or when `faceTravel` is off. */
  readonly rotationY?: number;
  readonly sampleHz?: number;
}

/**
 * Fills a route out into the same kind of dense sample stream a live
 * performance produces, so an agent-supplied path and a recorded one go
 * through identical treatment — the same gait inference, the same
 * simplification, the same keyframes at the end.
 */
export function sampleAlongPath(
  waypoints: readonly Waypoint[],
  options: PathOptions = {},
): TakeSample[] {
  if (waypoints.length === 0) return [];

  const gait = options.gait ?? "walk";
  const speed = GAIT_SPEED[gait] ?? GAIT_SPEED.walk;
  const sampleHz = Math.max(1, options.sampleHz ?? 30);
  const faceTravel = options.faceTravel !== false;

  // Give every corner a time, so a caller can pin the ones that matter (a line
  // of dialogue, a door opening) and let the gait pace the rest.
  const times: number[] = [];
  let cursor = waypoints[0].t ?? options.startTime ?? 0;
  times.push(cursor);
  for (let i = 1; i < waypoints.length; i++) {
    const previous = waypoints[i - 1];
    const current = waypoints[i];
    if (typeof current.t === "number") {
      cursor = Math.max(current.t, times[i - 1]);
    } else {
      const distance = Math.hypot(
        current.x - previous.x,
        (current.y ?? 0) - (previous.y ?? 0),
        current.z - previous.z,
      );
      cursor = times[i - 1] + (speed > 0 ? distance / speed : 0);
    }
    times.push(cursor);
  }

  if (waypoints.length === 1) {
    return [
      {
        t: times[0],
        position: { x: waypoints[0].x, y: waypoints[0].y ?? 0, z: waypoints[0].z },
        rotationY: options.rotationY ?? 0,
        gait: "idle",
      },
    ];
  }

  const samples: TakeSample[] = [];
  const step = 1 / sampleHz;
  const end = times[times.length - 1];
  let leg = 0;

  for (let t = times[0]; t <= end + 1e-9; t += step) {
    while (leg < waypoints.length - 2 && t > times[leg + 1]) leg++;
    const from = waypoints[leg];
    const to = waypoints[leg + 1];
    const span = times[leg + 1] - times[leg];
    const progress = span > 0 ? Math.min(1, Math.max(0, (t - times[leg]) / span)) : 1;

    const x = from.x + (to.x - from.x) * progress;
    const z = from.z + (to.z - from.z) * progress;
    const y = (from.y ?? 0) + ((to.y ?? 0) - (from.y ?? 0)) * progress;

    const dx = to.x - from.x;
    const dz = to.z - from.z;
    const moving = Math.hypot(dx, dz) > 1e-6 && span > 0;
    const heading = moving
      ? (Math.atan2(dx, dz) * 180) / Math.PI
      : (options.rotationY ?? 0);

    samples.push({
      t,
      position: { x, y, z },
      rotationY: faceTravel ? heading : (options.rotationY ?? 0),
      gait: moving ? gait : "idle",
    });
  }

  return samples;
}

/**
 * Converts a recorded performance into the keyframes and actions that
 * reproduce it.
 *
 * Position is carried entirely by keyframes, so the actions this emits are
 * in-place cycles with no `from`/`to`. Giving an action ground travel as well
 * would drive the same character from two places at once, and they fight.
 */
export function takeToClipData(
  samples: readonly TakeSample[],
  options: TakeOptions = {},
): Take {
  const sorted = [...samples].sort((a, b) => a.t - b.t);
  if (sorted.length === 0) {
    return { keyframes: [], actions: [], sampleCount: 0, duration: 0 };
  }

  const positionTolerance = options.positionTolerance ?? DEFAULTS.positionTolerance;
  const rotationTolerance = options.rotationTolerance ?? DEFAULTS.rotationTolerance;
  const minActionSeconds = options.minActionSeconds ?? DEFAULTS.minActionSeconds;
  const prefix = options.idPrefix ?? "take";

  const channels: Array<{ property: string; values: number[]; tolerance: number }> = [
    {
      property: "transform.position.x",
      values: sorted.map((s) => s.position.x),
      tolerance: positionTolerance,
    },
    {
      property: "transform.position.y",
      values: sorted.map((s) => s.position.y),
      tolerance: positionTolerance,
    },
    {
      property: "transform.position.z",
      values: sorted.map((s) => s.position.z),
      tolerance: positionTolerance,
    },
    {
      property: "transform.rotation.y",
      values: unwrapDegrees(sorted.map((s) => s.rotationY)),
      tolerance: rotationTolerance,
    },
  ];

  const keyframes: Keyframe[] = [];
  for (const channel of channels) {
    const points = channel.values.map((v, i) => ({ t: sorted[i].t, v }));
    // A channel that never moved is one key, not two: a held value needs no
    // second point, and an axis nobody touched should not litter the timeline.
    const flat = points.every((p) => Math.abs(p.v - points[0].v) <= channel.tolerance);
    const kept = flat ? [points[0]] : simplify(points, channel.tolerance);

    kept.forEach((point, i) => {
      keyframes.push({
        id: `${prefix}-${channel.property}-${i}`,
        time: point.t,
        property: channel.property,
        value: point.v,
        // Linear, because the samples already describe the motion. Easing
        // between them would add acceleration the performance did not have.
        easing: "linear",
      });
    });
  }

  const speeds = speedsOf(sorted);
  const gaits = sorted.map((sample, i) => sample.gait ?? gaitForSpeed(speeds[i]));
  const runs = runsOf(sorted, gaits, minActionSeconds);

  const actions: ObjectAction[] = runs.map((run, i) => ({
    id: `${prefix}-action-${i}`,
    clipName: run.gait,
    start: run.start,
    duration: Math.max(0, run.end - run.start),
    loop: true,
  }));

  return {
    keyframes,
    actions,
    sampleCount: sorted.length,
    duration: sorted[sorted.length - 1].t - sorted[0].t,
  };
}
