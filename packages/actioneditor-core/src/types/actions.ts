import type { MediaItem, ProjectSettings } from "./project";
import type {
  Transform,
  EasingType,
  SubtitleStyle,
  AutomationPoint,
  Clip,
  Effect,
  Keyframe,
  Transition,
} from "./timeline";
import type { TransitionId } from "./transitions";
/**
 * Stands in for an id that does not exist yet when an inverse is generated: the
 * executor swaps it for the id of the last thing added in the action's domain.
 * Inverses must use this exact constant — an invented spelling silently resolves
 * to nothing, and the undo appears to succeed while changing nothing.
 */
export const LAST_ADDED = "__LAST_ADDED__";

export interface Action {
  readonly type: string;
  readonly id: string;
  readonly timestamp: number;
  readonly params: Record<string, unknown>;
}

// Action result returned after execution
export interface ActionResult {
  readonly success: boolean;
  readonly error?: ActionError;
  readonly warnings?: string[];
  readonly actionId?: string;
}

// Error codes for action validation and execution
export type ActionErrorCode =
  | "INVALID_PARAMS" // Missing or malformed parameters
  | "CLIP_NOT_FOUND" // Referenced clip doesn't exist
  | "TRACK_NOT_FOUND" // Referenced track doesn't exist
  | "TRACK_LOCKED" // Attempting to modify locked track
  | "INCOMPATIBLE_TYPE" // e.g., video clip on audio track
  | "OVERLAP_DETECTED" // Clip placement would cause overlap
  | "INSUFFICIENT_HANDLES" // Not enough frames for transition
  | "MEDIA_NOT_FOUND" // Referenced media doesn't exist
  | "UNSUPPORTED_FORMAT" // Media format not supported
  | "STORAGE_FULL" // IndexedDB quota exceeded
  | "DECODE_ERROR" // Failed to decode media
  | "EXPORT_ERROR" // Failed during export
  | "INVALID_TIME_RANGE"
  | "OUT_OF_BOUNDS" // Time or position outside valid range
  | "CIRCULAR_REFERENCE" // Nested sequence references itself
  | "EFFECT_NOT_FOUND" // Referenced effect doesn't exist
  | "KEYFRAME_CONFLICT"; // Keyframe already exists at time

// Action error with detailed information
export interface ActionError {
  readonly code: ActionErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly suggestion?: string; // User-friendly recovery suggestion
}

// Validation result for action parameters
export interface ValidationResult {
  readonly valid: boolean;
  readonly errors: ValidationError[];
}

// Validation error for specific parameter
export interface ValidationError {
  readonly code: string;
  readonly message: string;
  readonly path?: string;
}

// Project actions
export type ProjectAction =
  | {
      type: "project/create";
      params: { name: string; settings: ProjectSettings };
    }
  | { type: "project/updateSettings"; params: Partial<ProjectSettings> }
  | { type: "project/rename"; params: { name: string } };

// Media actions
export type MediaAction =
  /**
   * Pass `mediaItem` when the caller has already decoded the file and written its
   * blob to storage; the item is then recorded verbatim, so undo/redo round-trips
   * the same id, metadata and stored blob. `file` alone asks the executor to
   * fabricate a bare library entry with no decoded metadata and no stored blob,
   * which cannot be exported — prefer the store's importMedia.
   */
  | { type: "media/import"; params: { file?: File; mediaItem?: MediaItem } }
  | { type: "media/delete"; params: { mediaId: string } }
  | { type: "media/rename"; params: { mediaId: string; name: string } };

// Track actions
export type TrackAction =
  | {
      type: "track/add";
      params: {
        trackType:
          | "video"
          | "audio"
          | "image"
          | "text"
          | "graphics"
          | "captions"
          | "presenter"
          | "scene3d"
          | "object3d"
          | "background";
        position?: number;
      };
    }
  | { type: "track/remove"; params: { trackId: string } }
  | { type: "track/reorder"; params: { trackId: string; newPosition: number } }
  | { type: "track/lock"; params: { trackId: string; locked: boolean } }
  | { type: "track/hide"; params: { trackId: string; hidden: boolean } }
  | { type: "track/mute"; params: { trackId: string; muted: boolean } }
  | { type: "track/solo"; params: { trackId: string; solo: boolean } }
  | { type: "track/rename"; params: { trackId: string; name: string } }
  /**
   * Mixer fader and pan. These live on the track in the project rather than only
   * in the realtime audio graph, which is what makes them undoable at all — and
   * survivable across a reload.
   */
  | { type: "track/setVolume"; params: { trackId: string; volume: number } }
  | { type: "track/setPan"; params: { trackId: string; pan: number } };

// Clip actions
export type ClipAction =
  | {
      type: "clip/add";
      params: { trackId: string; mediaId: string; startTime: number };
    }
  | { type: "clip/remove"; params: { clipId: string } }
  | {
      type: "clip/move";
      params: { clipId: string; startTime: number; trackId?: string };
    }
  | {
      type: "clip/trim";
      params: { clipId: string; inPoint?: number; outPoint?: number };
    }
  | { type: "clip/split"; params: { clipId: string; time: number } }
  | { type: "clip/rippleDelete"; params: { clipId: string } }
  // Applied by the executor and produced by the inverse generator. They were
  // missing from this union while the executor cast their params inline, which is
  // how four of them went without an inverse unnoticed: nothing could check the
  // generator's switch against the set of actions that actually exist.
  | { type: "clip/restore"; params: { clip: Clip } }
  | { type: "clip/merge"; params: { clipId: string; originalClip: Clip } }
  | {
      type: "clip/rippleRestore";
      params: {
        clip: Clip;
        affectedClips: Array<{ id: string; originalStartTime: number }>;
      };
    }
  | { type: "clip/slip"; params: { clipId: string; delta: number } }
  | {
      type: "clip/slide";
      params: {
        clipId: string;
        delta: number;
        prevClipId?: string;
        nextClipId?: string;
      };
    }
  | {
      type: "clip/roll";
      params: { leftClipId: string; rightClipId: string; delta: number };
    }
  | {
      type: "clip/trimToPlayhead";
      params: { clipId: string; playheadTime: number; trimStart: boolean };
    }
  | {
      /**
       * Put an exact set of clip geometries back.
       *
       * The inverse of slip, slide, roll and trim-to-playhead. Those four cannot be
       * undone by re-applying themselves with a negated delta: each clamps at zero,
       * and slide and roll reshape their neighbours asymmetrically depending on the
       * delta's sign, so a negated replay moves a different clip than the one the
       * forward edit touched. Restoring the recorded geometry is exact regardless.
       *
       * Also recorded forward, by an edit that sets a clip's geometry outright
       * after writing it itself; its inverse is then the geometry it replaced.
       */
      type: "clip/restoreGeometry";
      params: {
        clips: Array<{
          id: string;
          startTime?: number;
          inPoint?: number;
          outPoint?: number;
          duration?: number;
        }>;
      };
    }
  | {
      /**
       * Replace the clips and transitions of the named tracks outright. A ripple
       * over a time range removes, cuts and shifts clips on many tracks at once
       * (see timeline/ripple-range.ts); the plan is worked out beforehand and
       * applied here in one action, and its inverse is this same action carrying
       * what the tracks held before, so undo is exact.
       */
      type: "clip/setTrackContents";
      params: {
        tracks: Array<{
          trackId: string;
          clips: Clip[];
          transitions?: Transition[];
        }>;
      };
    };

// Effect actions
export type EffectAction =
  | {
      type: "effect/add";
      params: {
        clipId: string;
        effectType: string;
        params?: Record<string, unknown>;
        /**
         * The finished effect, when the caller already built one.
         *
         * The preview's effects bridge mints the id and merges the type's default
         * params, and the clip has to carry that same effect — an id minted here
         * instead would leave preview and export referring to different effects,
         * so toggling or removing one would only reach half the pipeline.
         */
        effect?: Effect;
      };
    }
  | { type: "effect/remove"; params: { clipId: string; effectId: string } }
  | {
      type: "effect/update";
      params: {
        clipId: string;
        effectId: string;
        params: Record<string, unknown>;
      };
    }
  | {
      type: "effect/setEnabled";
      params: { clipId: string; effectId: string; enabled: boolean };
    }
  | {
      type: "effect/reorder";
      params: {
        clipId: string;
        effectId?: string;
        newIndex?: number;
        /**
         * The whole chain in its new order. Drag-and-drop reordering produces an
         * order rather than one moved element, and effects don't commute, so the
         * order is the honest unit here.
         */
        effectIds?: string[];
      };
    };
export type TransformAction = {
  type: "transform/update";
  params: { clipId: string; transform: Partial<Transform> };
};

// Keyframe actions
export type KeyframeAction =
  | {
      type: "keyframe/add";
      params: {
        clipId: string;
        property: string;
        time: number;
        value: unknown;
        /** Set when an undo puts a removed keyframe back. */
        id?: string;
        easing?: Keyframe["easing"];
      };
    }
  | {
      type: "keyframe/remove";
      params: { clipId: string; property: string; time: number };
    }
  | {
      type: "keyframe/update";
      params: {
        clipId: string;
        property: string;
        time: number;
        value?: unknown;
        easing?: EasingType;
      };
    }
  /**
   * Replace a clip's whole keyframe list.
   *
   * Every producer in the app computes a complete list rather than one keyframe:
   * the keyframe editor, the motion presets, the motion-path tool, and the
   * entry/exit transitions, which compile down to a set of keyframes tagged
   * `kf-entry-*` / `kf-exit-*`. Diffing that back into add/remove/update pairs
   * would turn one gesture into a dozen undo steps and would misread a moved
   * keyframe (keyed on property plus time) as an unrelated delete and insert.
   */
  | { type: "keyframe/setAll"; params: { clipId: string; keyframes: Keyframe[] } };

// Transition actions
export type TransitionAction =
  | {
      type: "transition/add";
      params: {
        clipAId: string;
        clipBId: string;
        /** A built-in, or a registered `owner/name` id. */
        transitionType: TransitionId;
        duration: number;
        /**
         * Type-specific settings — a wipe's direction, a slide's easing. Dropped
         * on the floor before, so a transition came back from an undo, a reload,
         * or a render as whatever the defaults were.
         */
        transitionParams?: Record<string, unknown>;
      };
    }
  | { type: "transition/remove"; params: { transitionId: string } }
  | {
      type: "transition/update";
      params: {
        transitionId: string;
        duration?: number;
        transitionType?: TransitionId;
        params?: Record<string, unknown>;
      };
    };

// Audio actions
export type AudioAction =
  | { type: "audio/setVolume"; params: { clipId: string; volume: number } }
  | {
      type: "audio/setFade";
      params: { clipId: string; fadeIn?: number; fadeOut?: number };
    }
  | {
      type: "audio/addAutomation";
      params: { clipId: string; points: AutomationPoint[] };
    };

// Subtitle actions
export type SubtitleAction =
  | { type: "subtitle/import"; params: { srtContent: string } }
  | {
      type: "subtitle/add";
      params: { text: string; startTime: number; endTime: number };
    }
  | {
      type: "subtitle/update";
      params: {
        subtitleId: string;
        text?: string;
        startTime?: number;
        endTime?: number;
      };
    }
  | { type: "subtitle/remove"; params: { subtitleId: string } }
  | { type: "subtitle/setStyle"; params: { style: SubtitleStyle } };
export type TimelineAction =
  | ProjectAction
  | MediaAction
  | TrackAction
  | ClipAction
  | EffectAction
  | TransformAction
  | KeyframeAction
  | TransitionAction
  | AudioAction
  | SubtitleAction;
