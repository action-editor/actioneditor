/**
 * take-session.ts — driving a character live and keeping what you did.
 *
 * This is the one deliberately non-deterministic thing in the 3D path, and it
 * is confined here on purpose. While a take is running the character is moved
 * by keys and elapsed wall-clock time, exactly like a game. The moment it
 * stops, the performance is handed to `takeToClipData` and becomes keyframes,
 * after which nothing about playback depends on how it was produced.
 *
 * Movement is deliberately plain — no collision, no inertia beyond a turn
 * rate. Q/E (or PageUp/PageDown) slides Y so stairs and elevators can leave
 * the ground plane. A recorded take is a first pass at blocking, and the
 * result is editable afterwards, so fidelity of the simulation matters much
 * less than the performance being easy to repeat.
 */

import {
  type TakeSample,
  type TakeOptions,
  takeToClipData,
  GAIT_SPEED,
} from "@actioneditor/core";

/** Sampling rate of a take. Fast enough for a turn, sparse enough to simplify. */
const SAMPLE_HZ = 30;

/** A single frame can be arbitrarily long if the tab was backgrounded. */
const MAX_STEP_SEC = 0.1;

/** Degrees per second the body swings round to face a new direction. */
const TURN_RATE = 540;

export type TakeGait = "walk" | "jog" | "run";

export interface TakeSessionOptions {
  /** Where the character starts, metres. */
  readonly startPosition: { x: number; y: number; z: number };
  readonly startRotationY?: number;
  /** Timeline second the first sample is stamped with. */
  readonly startTime: number;
  /**
   * Which cycle the character uses when moving. The recorder can infer this
   * from speed, but a performer holding a "run" key means it.
   */
  readonly gait?: TakeGait;
  /** Called each sample so the UI can show elapsed time and distance. */
  readonly onSample?: (sample: TakeSample, count: number) => void;
}

interface Keys {
  forward: boolean;
  back: boolean;
  left: boolean;
  right: boolean;
  sprint: boolean;
  up: boolean;
  down: boolean;
}

const KEY_MAP: Record<string, keyof Keys> = {
  KeyW: "forward",
  ArrowUp: "forward",
  KeyS: "back",
  ArrowDown: "back",
  KeyA: "left",
  ArrowLeft: "left",
  KeyD: "right",
  ArrowRight: "right",
  ShiftLeft: "sprint",
  ShiftRight: "sprint",
  KeyE: "up",
  PageUp: "up",
  KeyQ: "down",
  PageDown: "down",
};

function shortestAngleTo(from: number, to: number): number {
  return ((((to - from) % 360) + 540) % 360) - 180;
}

/**
 * A live recording in progress. Construct to start listening, `stop()` to get
 * the performance back.
 */
export class TakeSession {
  private readonly samples: TakeSample[] = [];
  private readonly keys: Keys = {
    forward: false,
    back: false,
    left: false,
    right: false,
    sprint: false,
    up: false,
    down: false,
  };

  private position: { x: number; y: number; z: number };
  private rotationY: number;
  private readonly startTime: number;
  private readonly gait: TakeGait;
  private readonly onSample?: (sample: TakeSample, count: number) => void;

  private elapsed = 0;
  private currentGait = "idle";
  private sinceSample = Number.POSITIVE_INFINITY;
  private lastFrame: number | null = null;
  private frame: number | null = null;
  private stopped = false;

  constructor(options: TakeSessionOptions) {
    this.position = { ...options.startPosition };
    this.rotationY = options.startRotationY ?? 0;
    this.startTime = options.startTime;
    this.gait = options.gait ?? "walk";
    this.onSample = options.onSample;

    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    this.frame = requestAnimationFrame(this.tick);
  }

  private onKeyDown = (event: KeyboardEvent): void => {
    const key = KEY_MAP[event.code];
    if (!key) return;
    // Arrow keys scroll the editor underneath an in-progress take otherwise.
    event.preventDefault();
    this.keys[key] = true;
  };

  private onKeyUp = (event: KeyboardEvent): void => {
    const key = KEY_MAP[event.code];
    if (!key) return;
    event.preventDefault();
    this.keys[key] = false;
  };

  private tick = (now: number): void => {
    if (this.stopped) return;
    const step =
      this.lastFrame === null
        ? 0
        : Math.min((now - this.lastFrame) / 1000, MAX_STEP_SEC);
    this.lastFrame = now;
    this.elapsed += step;
    this.sinceSample += step;

    this.advance(step);

    if (this.sinceSample >= 1 / SAMPLE_HZ) {
      this.sinceSample = 0;
      const sample: TakeSample = {
        t: this.startTime + this.elapsed,
        position: { ...this.position },
        rotationY: this.rotationY,
        // Recorded rather than inferred: someone holding the run key meant to
        // run, even if they were edging along a wall at the time.
        gait: this.currentGait,
      };
      this.samples.push(sample);
      this.onSample?.(sample, this.samples.length);
    }

    this.frame = requestAnimationFrame(this.tick);
  };

  private advance(step: number): void {
    // Screen-relative: forward is away from the camera, which is what a
    // performer expects when they are watching the preview rather than the
    // character's own axes.
    const x = (this.keys.right ? 1 : 0) - (this.keys.left ? 1 : 0);
    const z = (this.keys.back ? 1 : 0) - (this.keys.forward ? 1 : 0);
    const y = (this.keys.up ? 1 : 0) - (this.keys.down ? 1 : 0);
    if (x === 0 && z === 0 && y === 0) {
      this.currentGait = "idle";
      return;
    }

    const length = Math.hypot(x, z) || 1;
    this.currentGait = this.keys.sprint ? "run" : this.gait;
    const speed = GAIT_SPEED[this.currentGait] ?? GAIT_SPEED.walk;
    if (x !== 0 || z !== 0) {
      this.position.x += (x / length) * speed * step;
      this.position.z += (z / length) * speed * step;
    }
    if (y !== 0) {
      this.position.y += y * speed * step;
    }

    // Turn towards travel at a finite rate, so a reversal reads as a pivot
    // rather than the character snapping round between two frames.
    const heading = (Math.atan2(x, z) * 180) / Math.PI;
    const delta = shortestAngleTo(this.rotationY, heading);
    const maxTurn = TURN_RATE * step;
    this.rotationY += Math.max(-maxTurn, Math.min(maxTurn, delta));
  }

  /** Where the character is right now, for the renderer to draw mid-take. */
  get pose(): { position: { x: number; y: number; z: number }; rotationY: number } {
    return { position: { ...this.position }, rotationY: this.rotationY };
  }

  get sampleCount(): number {
    return this.samples.length;
  }

  /** Timeline second the playhead should be showing mid-take. */
  get currentTime(): number {
    return this.startTime + this.elapsed;
  }

  /** Ends the take and converts it to keyframes and actions. */
  stop(options: TakeOptions = {}) {
    if (!this.stopped) {
      this.stopped = true;
      if (this.frame !== null) cancelAnimationFrame(this.frame);
      window.removeEventListener("keydown", this.onKeyDown);
      window.removeEventListener("keyup", this.onKeyUp);
    }
    return takeToClipData(this.samples, {
      ...options,
      idPrefix: options.idPrefix ?? `take-${Math.round(this.startTime * 1000)}`,
    });
  }
}
