import type { TransitionType, TransitionParams } from "../types/effects";
import type { Transition, Clip, Track } from "../types/timeline";
import { renderFallbackTransition } from "./transition-builtins";
import {
  defaultTransitionParams,
  getTransition,
  isBuiltInTransition,
  listTransitions,
  type TransitionId,
  type TransitionRenderContext,
} from "./transition-registry";

export interface TransitionRenderResult {
  frame: ImageBitmap;
  processingTime: number;
  gpuAccelerated: boolean;
}

export interface TransitionValidationResult {
  valid: boolean;
  error?: string;
  maxDuration?: number;
  warning?: string;
}

export interface TransitionEngineConfig {
  width: number;
  height: number;
  useGPU?: boolean;
}

type EasingFunction = (t: number) => number;

export class TransitionEngine {
  private canvas: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;
  private width: number;
  private height: number;
  private initialized = false;
  /** Registered transitions whose render has thrown, so each is reported once. */
  private reportedFailures = new Set<string>();

  constructor(config: TransitionEngineConfig) {
    this.width = config.width;
    this.height = config.height;
    // Lazy initialization for environments without OffscreenCanvas (e.g., Node.js tests)
    this.initializeCanvas();
  }

  private initializeCanvas(): void {
    if (this.initialized) return;

    try {
      if (typeof OffscreenCanvas !== "undefined") {
        this.canvas = new OffscreenCanvas(this.width, this.height);
        this.ctx = this.canvas.getContext("2d");
      }
    } catch {
      // OffscreenCanvas not available (Node.js environment)
      this.canvas = null;
      this.ctx = null;
    }

    this.initialized = true;
  }

  async renderTransition(
    outgoingFrame: ImageBitmap,
    incomingFrame: ImageBitmap,
    transition: Transition,
    progress: number,
  ): Promise<TransitionRenderResult> {
    const startTime = performance.now();
    if (!this.canvas || !this.ctx) {
      throw new Error(
        "Canvas not available. Rendering requires a browser environment.",
      );
    }
    const clampedProgress = Math.max(0, Math.min(1, progress));
    const easedProgress = this.applyEasing(
      clampedProgress,
      transition.params.curve as string,
    );
    // Held here: a registered render may be awaited, and `resize` or
    // `dispose` can replace these meanwhile.
    const canvas = this.canvas;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.width, this.height);
    const rc: TransitionRenderContext = {
      ctx,
      from: outgoingFrame,
      to: incomingFrame,
      progress: easedProgress,
      width: this.width,
      height: this.height,
      params: transition.params,
    };
    // The registry (transition-registry.ts) decides what is drawn. A new
    // transition is a descriptor there; there is no per-type branch here.
    const type: string = transition.type;
    const descriptor = getTransition(type);
    if (!descriptor) {
      // A type nothing here has registered (a plugin that is switched off, a
      // misspelling) draws as a crossfade, as an unknown type always has.
      renderFallbackTransition(rc);
    } else if (isBuiltInTransition(type)) {
      await descriptor.render(rc);
    } else {
      // Someone else's code: keep whatever it leaves on the context (a clip,
      // a transform, an alpha) out of the next frame, and a throw out of the
      // render.
      ctx.save();
      let failed = false;
      try {
        await descriptor.render(rc);
      } catch (error) {
        failed = true;
        if (!this.reportedFailures.has(type)) {
          this.reportedFailures.add(type);
          console.warn(`[transition-engine] Transition "${type}" failed to draw; showing a crossfade.`, error);
        }
      }
      ctx.restore();
      if (failed) {
        ctx.clearRect(0, 0, rc.width, rc.height);
        renderFallbackTransition(rc);
      }
    }

    const frame = await createImageBitmap(canvas);

    return {
      frame,
      processingTime: performance.now() - startTime,
      gpuAccelerated: false, // Canvas 2D is not GPU accelerated
    };
  }

  private applyEasing(progress: number, curve?: string): number {
    const easingFunctions: Record<string, EasingFunction> = {
      linear: (t) => t,
      ease: (t) => t * t * (3 - 2 * t), // Smoothstep
      "ease-in": (t) => t * t,
      "ease-out": (t) => t * (2 - t),
      "ease-in-out": (t) => (t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t),
    };

    const easing = easingFunctions[curve || "linear"] || easingFunctions.linear;
    return easing(progress);
  }

  validateTransition(
    clipA: Clip,
    clipB: Clip,
    duration: number,
  ): TransitionValidationResult {
    const clipAEnd = clipA.startTime + clipA.duration;
    const gap = Math.abs(clipB.startTime - clipAEnd);

    // Allow small tolerance for floating point errors
    if (gap > 0.001) {
      return {
        valid: false,
        error: "Clips must be adjacent to add a transition",
      };
    }
    if (clipA.trackId !== clipB.trackId) {
      return {
        valid: false,
        error: "Clips must be on the same track",
      };
    }

    const clipAHandleFrames = clipA.outPoint - clipA.duration; // Media after visible end
    const clipBHandleFrames = clipB.inPoint; // Media before visible start

    const maxFromClipA = clipA.duration + clipAHandleFrames;
    const maxFromClipB = clipB.duration + clipBHandleFrames;

    // Maximum transition duration is limited by available handles
    const maxDuration = Math.min(
      clipA.duration,
      clipB.duration,
      maxFromClipA,
      maxFromClipB,
    );

    if (duration > maxDuration) {
      return {
        valid: true,
        warning: `Insufficient handle frames. Maximum transition duration is ${maxDuration.toFixed(
          2,
        )}s`,
        maxDuration,
      };
    }

    if (duration <= 0) {
      return {
        valid: false,
        error: "Transition duration must be positive",
      };
    }

    return {
      valid: true,
      maxDuration,
    };
  }

  areClipsAdjacent(clipA: Clip, clipB: Clip): boolean {
    if (clipA.trackId !== clipB.trackId) {
      return false;
    }

    const clipAEnd = clipA.startTime + clipA.duration;
    const gap = Math.abs(clipB.startTime - clipAEnd);

    // Allow small tolerance for floating point errors
    return gap < 0.001;
  }

  findAdjacentClipPairs(track: Track): Array<{ clipA: Clip; clipB: Clip }> {
    const pairs: Array<{ clipA: Clip; clipB: Clip }> = [];
    const sortedClips = [...track.clips].sort(
      (a, b) => a.startTime - b.startTime,
    );

    for (let i = 0; i < sortedClips.length - 1; i++) {
      const clipA = sortedClips[i];
      const clipB = sortedClips[i + 1];

      if (this.areClipsAdjacent(clipA, clipB)) {
        pairs.push({ clipA, clipB });
      }
    }

    return pairs;
  }

  createTransition(
    clipA: Clip,
    clipB: Clip,
    type: TransitionId,
    duration: number,
    params?: Partial<TransitionParams[TransitionType]> | Record<string, unknown>,
  ): Transition | null {
    const validation = this.validateTransition(clipA, clipB, duration);
    if (!validation.valid && !validation.warning) {
      return null;
    }

    // Use max duration if requested duration exceeds it
    const actualDuration = validation.maxDuration
      ? Math.min(duration, validation.maxDuration)
      : duration;

    const defaultParams = this.getDefaultParams(type);

    return {
      id: `transition-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
      clipAId: clipA.id,
      clipBId: clipB.id,
      // A no-op once `Transition.type` (types/timeline.ts) is `TransitionId` too.
      type: type as Transition["type"],
      duration: actualDuration,
      params: { ...defaultParams, ...params },
    };
  }

  /** `params` for a new transition of this type, from its registry descriptor. */
  getDefaultParams(type: TransitionId): Record<string, unknown> {
    return defaultTransitionParams(type);
  }

  updateTransitionDuration(
    transition: Transition,
    clipA: Clip,
    clipB: Clip,
    newDuration: number,
  ): Transition {
    const validation = this.validateTransition(clipA, clipB, newDuration);
    const actualDuration = validation.maxDuration
      ? Math.min(newDuration, validation.maxDuration)
      : newDuration;

    return {
      ...transition,
      duration: actualDuration,
    };
  }

  removeTransition(track: Track, transitionId: string): Track {
    return {
      ...track,
      transitions: track.transitions.filter((t) => t.id !== transitionId),
    };
  }

  calculateTransitionProgress(
    transition: Transition,
    clipA: Clip,
    currentTime: number,
  ): number {
    const transitionStart =
      clipA.startTime + clipA.duration - transition.duration / 2;
    const transitionEnd = transitionStart + transition.duration;

    if (currentTime <= transitionStart) {
      return 0;
    }
    if (currentTime >= transitionEnd) {
      return 1;
    }

    return (currentTime - transitionStart) / transition.duration;
  }

  isTimeInTransition(
    transition: Transition,
    clipA: Clip,
    currentTime: number,
  ): boolean {
    const transitionStart =
      clipA.startTime + clipA.duration - transition.duration / 2;
    const transitionEnd = transitionStart + transition.duration;

    return currentTime >= transitionStart && currentTime <= transitionEnd;
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;

    if (typeof OffscreenCanvas !== "undefined") {
      try {
        this.canvas = new OffscreenCanvas(width, height);
        this.ctx = this.canvas.getContext("2d");
      } catch {
        // Ignore errors in non-browser environments
      }
    }
  }

  /** Every registered transition's id: the built-ins first, in their fixed order. */
  getAvailableTransitionTypes(): TransitionId[] {
    return listTransitions().map((t) => t.id);
  }

  dispose(): void {
    // OffscreenCanvas doesn't need explicit disposal
    // but we can clear references
    if (this.ctx) {
      this.ctx.clearRect(0, 0, this.width, this.height);
    }
    this.canvas = null;
    this.ctx = null;
  }
}

export function createTransitionEngine(
  width: number = 1920,
  height: number = 1080,
): TransitionEngine {
  return new TransitionEngine({ width, height });
}
