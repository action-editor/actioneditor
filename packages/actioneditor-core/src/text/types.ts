import type {
  Transform,
  Keyframe,
  EasingType,
  ClipTimingPolicy,
} from "../types/timeline";
import type { EmphasisAnimation } from "../graphics/types";

export interface TextClip {
  readonly id: string;
  readonly trackId: string;
  readonly startTime: number;
  readonly duration: number;
  readonly text: string;
  readonly style: TextStyle;
  readonly transform: Transform;
  readonly animation?: TextAnimation;
  readonly keyframes: Keyframe[];
  readonly blendMode?: import("../video/types").BlendMode;
  readonly blendOpacity?: number;
  readonly emphasisAnimation?: EmphasisAnimation;
  /**
   * Merge field this clip fills from, normalized (`FIRST_NAME`).
   *
   * `text` stays the authored copy — that is the fallback, and what the canvas
   * renders. Export turns it into a `{{ KEY }}` token. See `lib/clip/merge.ts`.
   */
  readonly mergeKey?: string;
  /**
   * How this clip's length and start are derived when the composition length is
   * not known until generate. Absent means today's fixed `startTime`/`duration`.
   *
   * Titles are the most common `fill` and end-anchored clips there are — a
   * lower-third that spans the whole video, a CTA glued to the last five seconds
   * — so text needs this as much as media does.
   */
  readonly timing?: ClipTimingPolicy;
  /**
   * Words in a colour, weight or slope of their own, kept with the text they
   * were made for (styled-runs.ts). Absent: the whole clip is drawn in `style`.
   */
  readonly styledRuns?: import("./styled-runs").StyledRuns;
}

export interface TextStyle {
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly fontWeight: FontWeight;
  readonly fontStyle: "normal" | "italic";
  readonly color: string;
  readonly backgroundColor?: string;
  readonly strokeColor?: string;
  readonly strokeWidth?: number;
  readonly shadowColor?: string;
  readonly shadowBlur?: number;
  readonly shadowOffsetX?: number;
  readonly shadowOffsetY?: number;
  readonly textAlign: TextAlign;
  readonly verticalAlign: VerticalAlign;
  readonly lineHeight: number;
  readonly letterSpacing: number;
  readonly textDecoration?: TextDecoration;
  readonly maxWidth?: number;
  /** Extra space between paragraphs ("\n"), px, on top of the line height. */
  readonly paragraphSpacing?: number;
  /** Cut a word wider than `maxWidth` between characters (PowerPoint wraps so) instead of letting it run over. */
  readonly breakWords?: boolean;
  /**
   * A paragraph's later lines start under its first line's text, after the
   * bullet that opens it ("• " or "1. ": up to the first space), as a bulleted
   * list wraps. Left-aligned text only.
   */
  readonly hangBullets?: boolean;
  /**
   * With hangBullets: where the text after a bullet starts, px from the
   * clip's left edge (PowerPoint's tab stop), when that is right of the
   * bullet and its space.
   */
  bulletTab?: number;
}

export type FontWeight =
  | 100
  | 200
  | 300
  | 400
  | 500
  | 600
  | 700
  | 800
  | 900
  | "normal"
  | "bold";

export type TextAlign = "left" | "center" | "right" | "justify";

export type VerticalAlign = "top" | "middle" | "bottom";

export type TextDecoration = "none" | "underline" | "line-through" | "overline";

export interface TextAnimation {
  /** A built-in, or the `owner/name` id of an animation in the registry. */
  readonly preset: TextAnimationId;
  readonly params: TextAnimationParams;
  readonly inDuration: number;
  readonly outDuration: number;
  readonly stagger?: number; // Delay between characters/words
  readonly unit?: "character" | "word" | "line";
}

/**
 * What `TextAnimation.preset` may hold: a built-in, or the id an animation
 * was registered under (`text-animation-registry.ts`). An id nothing is
 * registered for draws as no animation.
 */
export type TextAnimationId = TextAnimationPreset | (string & {});

/**
 * The built-in animations. Keep in step with ANIMATION_MAP and
 * TEXT_ANIMATION_PRESETS in text-animation-presets.ts (the registry's
 * built-ins are made from them). A registered animation's `owner/name` id is
 * not added here: `TextAnimationId` above already takes it.
 */
export type TextAnimationPreset =
  | "none"
  | "typewriter"
  | "fade"
  | "slide-left"
  | "slide-right"
  | "slide-up"
  | "slide-down"
  | "scale"
  | "blur"
  | "bounce"
  | "rotate"
  | "wave"
  | "shake"
  | "pop"
  | "glitch"
  | "split"
  | "flip"
  | "word-by-word"
  | "rainbow";

export interface TextAnimationParams {
  // Fade parameters
  readonly fadeOpacity?: { start: number; end: number };

  // Slide parameters
  readonly slideDistance?: number;

  // Scale parameters
  readonly scaleFrom?: number;
  readonly scaleTo?: number;

  // Blur parameters
  readonly blurAmount?: number;

  // Bounce parameters
  readonly bounceHeight?: number;
  readonly bounceCount?: number;

  // Rotate parameters
  readonly rotateAngle?: number;

  // Wave parameters
  readonly waveAmplitude?: number;
  readonly waveFrequency?: number;

  // Shake parameters
  readonly shakeIntensity?: number;
  readonly shakeSpeed?: number;

  // Pop parameters
  readonly popOvershoot?: number;

  // Glitch parameters
  readonly glitchIntensity?: number;
  readonly glitchSpeed?: number;
  readonly splitDirection?: "horizontal" | "vertical";

  // Flip parameters
  readonly flipAxis?: "x" | "y";

  // Rainbow parameters
  readonly rainbowSpeed?: number;

  // Word-by-word parameters
  readonly wordDelay?: number;

  // Easing
  readonly easing?: EasingType;
}

export const DEFAULT_TEXT_STYLE: TextStyle = {
  fontFamily: "Inter",
  fontSize: 48,
  fontWeight: "bold",
  fontStyle: "normal",
  color: "#ffffff",
  textAlign: "center",
  verticalAlign: "middle",
  lineHeight: 1.2,
  letterSpacing: 0,
};

export const DEFAULT_TEXT_TRANSFORM: Transform = {
  position: { x: 0.5, y: 0.5 }, // Normalized 0-1
  scale: { x: 1, y: 1 },
  rotation: 0,
  anchor: { x: 0.5, y: 0.5 },
  opacity: 1,
};

export interface TextRenderResult {
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly width: number;
  readonly height: number;
  readonly textMetrics: TextMetrics;
}

export interface TextMetrics {
  readonly width: number;
  readonly height: number;
  readonly lines: TextLineMetrics[];
}

export interface TextLineMetrics {
  readonly text: string;
  readonly width: number;
  readonly height: number;
  readonly baseline: number;
}
