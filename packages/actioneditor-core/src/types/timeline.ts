import type { TransitionId } from "./transitions";
import type { EmphasisAnimation } from "../graphics/types";
import { trackTypeDef, type TrackTypeId } from "./track-types";

export interface Timeline {
  readonly tracks: Track[];
  readonly subtitles: Subtitle[];
  readonly duration: number;
  readonly markers: Marker[];
  readonly beatMarkers?: TimelineBeatMarker[];
  readonly beatAnalysis?: TimelineBeatAnalysis;
}

export interface TimelineBeatMarker {
  readonly time: number;
  readonly strength: number;
  readonly index: number;
  readonly isDownbeat: boolean;
}

export interface TimelineBeatAnalysis {
  readonly bpm: number;
  readonly confidence: number;
  readonly sourceClipId?: string;
  readonly analyzedAt: number;
}

export interface Track {
  readonly id: string;
  /**
   * One of TRACK_TYPES (track-types.ts), where each type is described. The
   * `background` type is the full-canvas backdrop: at most one per project,
   * drawn behind everything whatever its index (compareTrackPaintOrder).
   */
  readonly type: TrackTypeId;
  readonly name: string;
  readonly clips: Clip[];
  readonly transitions: Transition[];
  readonly locked: boolean;
  readonly hidden: boolean;
  readonly muted: boolean;
  readonly solo: boolean;
  /**
   * Mixer fader, 0..4 (1 = unity, 4 = +12 dB). Defaults to 1 when absent.
   *
   * The mixer used to hold this in local React component state, so a fader move
   * was lost on unmount and never reached the export.
   */
  readonly volume?: number;
  /** Mixer pan, -1 (hard left) to 1 (hard right). Defaults to 0. */
  readonly pan?: number;
}

// The predicates below read TRACK_TYPES (track-types.ts). A new fact about
// a track type is a column of that table, not a comparison written here.

/**
 * Tracks whose clips paint a still image. Preview, export and the canvas
 * renderers draw a background exactly as they draw an image — it differs only
 * in stacking and in who owns its length.
 */
export function isImageTrackType(type: Track["type"]): boolean {
  return trackTypeDef(type).stillImage;
}

/**
 * The one stacking rule. Sort visual tracks with this, then draw first to
 * last. Index 0 is the FRONT (the timeline's top row), so higher indexes draw
 * first; a `background` track draws before everything whatever its index.
 *
 * Export had this rule and the editor's preview had its own sorts without the
 * background part, so a backdrop that was not the last row covered every row
 * below it in the preview and sat behind them in the exported video.
 */
export function compareTrackPaintOrder(
  a: { type: string; index: number },
  b: { type: string; index: number },
): number {
  const aBack = trackTypeDef(a.type)?.paintOrder === "behind" ? 1 : 0;
  const bBack = trackTypeDef(b.type)?.paintOrder === "behind" ? 1 : 0;
  if (aBack !== bBack) return bBack - aBack;
  return b.index - a.index;
}

/**
 * Rows whose clips are pictures that can fill the frame: footage, stills,
 * presenters and 3D scenes. A backdrop is not one; it is behind everything.
 */
export function isPictureTrackType(type: string): boolean {
  return trackTypeDef(type)?.picture === true;
}

/**
 * Where to insert a row made for content that is being added (a dropped file,
 * a sticker, an AI scene), so the footage cannot hide it. Appended, as these
 * rows were, it sat behind everything.
 *
 *   - text and graphics are overlays: index 0, the front, as the MCP add_*
 *     tools put them;
 *   - a picture goes directly in front of the frontmost picture row: over the
 *     footage, still under the titles and stickers in front of it. With no
 *     picture row nothing can hide it, so it is appended, behind the overlays;
 *   - audio, captions and a backdrop do not stack: appended (undefined).
 *
 * An empty row asked for from the Add Track menu goes to index 0.
 */
export function contentRowInsertIndex(
  tracks: ReadonlyArray<{ type: string }>,
  type: string,
): number | undefined {
  // A type this build does not know is treated as an overlay, as before.
  if (trackTypeDef(type)?.stacks === false) return undefined;
  if (!isPictureTrackType(type)) return 0;
  const front = tracks.findIndex((track) => isPictureTrackType(track.type));
  return front >= 0 ? front : undefined;
}

export interface Clip {
  readonly id: string;
  readonly mediaId: string;
  readonly trackId: string;
  readonly startTime: number;
  readonly duration: number;
  readonly inPoint: number;
  readonly outPoint: number;
  readonly effects: Effect[];
  readonly audioEffects: Effect[];
  readonly transform: Transform;
  readonly blendMode?: import("../video/types").BlendMode;
  readonly blendOpacity?: number;
  readonly volume: number;
  readonly fade?: { fadeIn: number; fadeOut: number };
  readonly automation?: {
    volume?: AutomationPoint[];
    pan?: AutomationPoint[];
  };
  readonly keyframes: Keyframe[];
  readonly speed?: number;
  readonly reversed?: boolean;
  readonly emphasisAnimation?: EmphasisAnimation;
  /**
   * Variable-length policy for templates whose duration is not known until a
   * merge row supplies the footage. Absent means today's behavior: `startTime`
   * and `duration` are the truth. When present, those two stay the *resolved*
   * numbers for the current preview and this is what gets persisted.
   */
  readonly timing?: ClipTimingPolicy;
  /**
   * Merge field this clip fills from, normalized (`FIRST_NAME`).
   *
   * The clip keeps its authored media as the **fallback**, so the canvas still
   * shows real content; export turns this into a `{{ KEY }}` token plus a merge
   * entry whose default is that fallback. See `lib/clip/merge.ts`.
   */
  readonly mergeKey?: string;
  /**
   * Hold the picture at the clip's ends, in seconds from the clip's start:
   * before `until` the picture shown is the one at `until`, after `from` the
   * one at `from`. The sound is not held. Set by reframe for a clip that opens
   * or ends on a few frames of another shot (reframe-shots.ts edgeSlivers).
   */
  readonly holdPicture?: { readonly until?: number; readonly from?: number };
}

/** Where a clip's length comes from. See `lib/clip/timing.ts`. */
export type ClipLengthPolicy = "fixed" | "source" | "fill";

/** What a clip's start is measured from. See `lib/clip/timing.ts`. */
export type ClipStartAnchor = "start" | "end" | "after";

export interface ClipTimingPolicy {
  readonly length: ClipLengthPolicy;
  readonly anchor: ClipStartAnchor;
  /** When anchor is "end": how many seconds before the end this clip sits. */
  readonly fromEndSec?: number;
  /** When anchor is "after": the `length: "source"` clip this follows. */
  readonly afterClipId?: string;
}

export interface Effect {
  readonly id: string;
  readonly type: string;
  readonly params: Record<string, unknown>;
  readonly enabled: boolean;
}

export type FitMode = "contain" | "cover" | "stretch" | "none";

export interface Transform {
  readonly position: { x: number; y: number };
  readonly scale: { x: number; y: number };
  readonly rotation: number;
  readonly anchor: { x: number; y: number };
  readonly opacity: number;
  readonly borderRadius?: number;
  readonly fitMode?: FitMode;
  /**
   * A box on the canvas, as fractions of its width and height, that the media
   * is fitted into: `fitMode` (cover by default) decides whether the source
   * fills the box and is clipped to it or sits whole inside it. `position`
   * (px) then moves it from the box and `scale` multiplies the fitted size, so
   * a user can still drag and zoom a placed picture. Without a box the source
   * is contain-fitted to the whole canvas.
   */
  readonly fitBox?: { x: number; y: number; w: number; h: number };
  readonly rotate3d?: { x: number; y: number; z: number };
  readonly perspective?: number;
  readonly transformStyle?: "flat" | "preserve-3d";
  readonly crop?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  /** How to fill gaps when the crop AR differs from the canvas AR (text-aware expansion) */
  readonly cropFillMode?: "blur" | "black";
  /** How to fill empty space when the video is letterboxed/pillarboxed (non-crop layout) */
  readonly backgroundFill?: "blur" | "black" | "color";
  /** Custom fill color when backgroundFill is "color" */
  readonly backgroundFillColor?: string;
}

export interface Keyframe {
  readonly id: string;
  readonly time: number;
  readonly property: string;
  readonly value: unknown;
  readonly easing: EasingType;
}

export type EasingType =
  | "linear"
  | "ease-in"
  | "ease-out"
  | "ease-in-out"
  | "bezier"
  | "easeInQuad"
  | "easeOutQuad"
  | "easeInOutQuad"
  | "easeInCubic"
  | "easeOutCubic"
  | "easeInOutCubic"
  | "easeInQuart"
  | "easeOutQuart"
  | "easeInOutQuart"
  | "easeInQuint"
  | "easeOutQuint"
  | "easeInOutQuint"
  | "easeInSine"
  | "easeOutSine"
  | "easeInOutSine"
  | "easeInExpo"
  | "easeOutExpo"
  | "easeInOutExpo"
  | "easeInCirc"
  | "easeOutCirc"
  | "easeInOutCirc"
  | "easeInBack"
  | "easeOutBack"
  | "easeInOutBack"
  | "easeInElastic"
  | "easeOutElastic"
  | "easeInOutElastic"
  | "easeInBounce"
  | "easeOutBounce"
  | "easeInOutBounce";

export interface Marker {
  readonly id: string;
  readonly time: number;
  readonly label: string;
  readonly color: string;
}

export interface Transition {
  readonly id: string;
  readonly clipAId: string;
  readonly clipBId: string;
  readonly type: TransitionId;
  readonly duration: number;
  readonly params: Record<string, unknown>;
}

/**
 * The built-in caption animations' ids. Keep in step with
 * BUILTIN_CAPTION_ANIMATIONS in text/caption-animation-renderer.ts
 * (CAPTION_ANIMATION_STYLES is made from that list and cast to this type).
 * A registered animation's `owner/name` id is not added here; at run time
 * `animationStyle` can hold one.
 */
export type CaptionAnimationStyle =
  | "none"
  | "word-highlight"
  | "word-by-word"
  | "karaoke"
  | "bounce"
  | "typewriter"
  | "pop"
  | "fade"
  | "slide";

export interface SubtitleWord {
  readonly text: string;
  readonly startTime: number;
  readonly endTime: number;
}

export interface Subtitle {
  readonly id: string;
  readonly text: string;
  readonly startTime: number;
  readonly endTime: number;
  readonly style?: SubtitleStyle;
  readonly words?: SubtitleWord[];
  readonly animationStyle?: CaptionAnimationStyle;
  /** Full ShotStack rich-caption styling preserved for Inspector editing and round-trip export */
  readonly captionStyle?: CaptionStyle;
  /**
   * Identifies which caption "block" this subtitle belongs to. A single ShotStack
   * rich-caption clip is chunked into many subtitles on import; they share one
   * captionGroupId so placement (and other block-level edits) can move them together.
   * OpenReel-created captions each get a single id.
   */
  readonly captionGroupId?: string;
  /**
   * When multiple captions tracks exist, this associates the subtitle with a
   * specific track by its id. When absent, the subtitle is shown on the first
   * (or only) captions track.
   */
  readonly trackId?: string;
}

/** Font styling for rich captions */
export interface CaptionFontStyle {
  readonly family?: string;
  readonly size?: number;
  readonly color?: string;
  readonly weight?: number;
  readonly opacity?: number;
  readonly background?: string;
  readonly backgroundOpacity?: number;
}

/** Full rich-caption styling — mirrors ShotStack rich-caption asset properties */
export interface CaptionStyle {
  readonly font?: CaptionFontStyle;
  readonly active?: {
    readonly font?: { readonly color?: string; readonly background?: string; readonly backgroundOpacity?: number };
    readonly stroke?: { readonly color?: string; readonly width?: number };
  };
  readonly stroke?: { readonly color?: string; readonly width?: number; readonly opacity?: number };
  readonly shadow?: { readonly color?: string; readonly blur?: number; readonly x?: number; readonly y?: number };
  readonly background?: { readonly color?: string; readonly padding?: number; readonly borderRadius?: number; readonly opacity?: number };
  readonly padding?: { readonly top?: number; readonly right?: number; readonly bottom?: number; readonly left?: number };
  readonly animation?: { readonly style?: string; readonly direction?: string };
  readonly display?: { readonly wordsPerLine?: number; readonly lines?: number };
  readonly align?: { readonly vertical?: string; readonly horizontal?: string; readonly offsetX?: number; readonly offsetY?: number };
  readonly border?: { readonly width?: number; readonly radius?: number; readonly color?: string; readonly opacity?: number };
  readonly textTransform?: string;
}

export interface SubtitleStyle {
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly color: string;
  readonly backgroundColor: string;
  readonly position: "top" | "center" | "bottom";
  readonly highlightColor?: string;
  readonly upcomingColor?: string;
  /** Number of words to show per line in karaoke/chunked modes (default 3) */
  readonly wordsPerLine?: number;
  /** Number of lines to show at once in karaoke/chunked modes (default 1) */
  readonly linesToShow?: number;
}

export interface AutomationPoint {
  readonly time: number;
  readonly value: number;
}
