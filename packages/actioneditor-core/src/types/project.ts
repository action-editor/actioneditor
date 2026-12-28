import type { Timeline } from "./timeline";
import type { TextClip } from "../text/types";
import type { ShapeClip, SVGClip, StickerClip, LottieClip, PluginClip } from "../graphics/types";
import type { SceneClip, Object3DClip } from "../scene3d/types";
import type { Mask } from "../video/mask-engine";
import type { ParticleEffect } from "../effects/particle-types";
import type { ClipSpeedData } from "../video/speed-engine";
import type { AdjustmentLayer } from "../video/adjustment-layer-engine";
import type { ColorGradingSettings } from "../video/color-grading-store";
import type { BackgroundRemovalSettings } from "../ai/background-removal-engine";
import type { AlphaPacking } from "../video/alpha-matte";
import type {
  CompoundClip,
  CompoundClipInstance,
} from "../timeline/nested-sequence-engine";

export interface ProjectSettings {
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly sampleRate: number;
  readonly channels: number;
}

export interface Project {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly modifiedAt: number;
  readonly settings: ProjectSettings;
  readonly mediaLibrary: MediaLibrary;
  readonly timeline: Timeline;
  readonly textClips?: TextClip[];
  readonly shapeClips?: ShapeClip[];
  readonly svgClips?: SVGClip[];
  readonly stickerClips?: StickerClip[];
  readonly lottieClips?: LottieClip[];
  /** Clips drawn by a registered clip kind; `data` is the kind's own. */
  readonly pluginClips?: PluginClip[];
  /** 3D viewports on the canvas, held by SceneEngine at runtime. */
  readonly sceneClips?: SceneClip[];
  /** Meshes/avatars inside those viewports, held by SceneEngine at runtime. */
  readonly object3dClips?: Object3DClip[];
  /** Per-clip masks, held by MaskEngine at runtime. */
  readonly masks?: Mask[];
  /** Per-clip particle emitters, held by ParticleEngine at runtime. */
  readonly particles?: ParticleEffect[];
  /**
   * Variable speed (ramp keyframes, freeze frames, pitch correction), held by
   * SpeedEngine at runtime. `Clip.speed` only carries a scalar multiplier.
   */
  readonly speed?: ClipSpeedData[];
  /** Per-clip background removal settings, held by BackgroundRemovalEngine. */
  readonly backgroundRemoval?: Record<string, BackgroundRemovalSettings>;
  /** Effect layers applying to the tracks beneath them, held by AdjustmentLayerEngine. */
  readonly adjustmentLayers?: AdjustmentLayer[];
  /**
   * Per-clip colour grade — wheels, curves, LUT, HSL — held by the
   * `color-grading-store` at runtime. Distinct from `Clip.effects`, which carries
   * the simpler filter chain.
   */
  readonly colorGrading?: Record<string, ColorGradingSettings>;
  /** Compound clips and their timeline instances, held by NestedSequenceEngine. */
  readonly nestedSequences?: {
    readonly compounds: CompoundClip[];
    readonly instances: CompoundClipInstance[];
  };
  /**
   * Tracked motion paths and the elements pinned to them, held by
   * MotionTrackingEngine. Tracking costs a full decode pass over the clip, so
   * the result is saved rather than recomputed.
   */
  readonly motionTracking?: import("../video/motion-tracking-engine").MotionTrackingState;
  /**
   * Open photo (layered) projects, held by PhotoEngine. Layer pixels are not
   * here — a layer references them by `contentMediaId` in the blob store, the
   * same split the media library uses.
   */
  readonly photoProjects?: import("../photo/types").PhotoProjectData[];
  /**
   * Motion graphics: the project Look and settings plus each clip's motion
   * spec. No engine holds this; the editor's motion layer reads and writes it
   * here and the save carries it in the extensions blob. Typed loosely so the
   * core stays independent of the app's motion model.
   */
  readonly motion?: {
    readonly settings?: {
      readonly look: string;
      readonly soundsEnabled: boolean;
      readonly density: string;
      readonly snapToBeat: boolean;
      readonly avoidFace: boolean;
      readonly motionVersion: number;
    };
    readonly clips: Record<
      string,
      {
        spec: unknown;
        frameClipId?: string;
        soundClipIds?: string[];
        maskIds?: string[];
        kind?: string;
        zone?: { x: number; y: number; w: number; h: number };
        paint?: Record<string, { from: string; value: string | number }>;
      }
    >;
  };
}

export interface MediaLibrary {
  readonly items: MediaItem[];
}

export interface MediaItem {
  readonly id: string;
  readonly name: string;
  /**
   * `model` is a GLB/GLTF/VRM asset. It has no frames and no waveform, so
   * anything that walks the library for footage has to skip it rather than
   * assume every item decodes.
   */
  readonly type: "video" | "audio" | "image" | "model";
  readonly fileHandle: FileSystemFileHandle | null;
  readonly blob: Blob | null;
  readonly metadata: MediaMetadata;
  readonly thumbnailUrl: string | null;
  readonly waveformData: Float32Array | null;
  readonly filmstripThumbnails?: FilmstripThumbnail[];
  readonly isPlaceholder?: boolean;
  readonly originalUrl?: string;
  /** File hint stored in JSON for cross-session/cross-machine asset matching */
  readonly sourceFile?: { name: string; size: number; lastModified: number; folder?: string };
  /** True while a background generation (image, video, portrait) is in progress */
  readonly isPending?: boolean;
  /** True when the generation failed, so the placeholder can say so */
  readonly generationError?: boolean;
  /**
   * Set when this item is a source too large to have been stored whole, and so
   * exists as overlapping parts. `originalUrl` then addresses part 1 only, which
   * is why anything fetching footage has to resolve a time window to the part
   * holding it rather than trusting that one URL to cover the source.
   */
  readonly parts?: readonly MediaSourcePart[];
  /**
   * Set when this item's transparency is carried in its pixels rather than in an
   * alpha channel, because the encoder that produced it has none — see
   * `alpha-matte.ts`. Anything decoding it has to unpack it first; a decoder that
   * ignores this draws a frame twice as tall with the matte visible below.
   */
  readonly alphaPacking?: AlphaPacking;
  /**
   * Set when this item is a short, upscaled derivative of a longer, lower-res
   * item that is still in the library. Export prepare cuts the window a clip
   * actually uses out of an hour-long source and Real-ESRGANs just that, so the
   * short file must keep a way back to the parent: extend-trim has to be able
   * to reach the rest of the hour, and transcripts are keyed on the parent's
   * `(provider, fileId)`, not on this file.
   *
   * Must survive `replaceMediaAsset` and the template JSON round trip, or the
   * next export re-upscales and the transcript link is lost.
   */
  readonly sourceLineage?: SourceLineage;
}

/**
 * Link from a short upscaled child back to the long low-res original.
 *
 * Times are in the PARENT's media time, so a transcript cue at parent time `t`
 * maps onto the child at `t - windowStartSec`.
 */
export interface SourceLineage {
  /** The long, low-res item. Still in the library — never deleted by prepare. */
  readonly parentMediaId: string;
  readonly windowStartSec: number;
  readonly windowEndSec: number;
  readonly parentWidth: number;
  readonly parentHeight: number;
  /**
   * Identity of the parent's bytes when this child was cut. When the parent is
   * replaced (re-upload, `replaceMedia`) this no longer matches and every child
   * is stale. Caption/text edits do not change it.
   */
  readonly parentRevision: string;
  /** Size this child was actually upscaled to. Absent until the job lands. */
  readonly upscaledTo?: { readonly width: number; readonly height: number };
  /** Copied from the parent so STT/clip lookups can find the real transcript. */
  readonly transcript?: { readonly provider: string; readonly fileId: string };
}

/**
 * One part of a chunked source, as a window of the logical whole.
 *
 * Structurally the `SourcePart` the upload manifest records, restated here so the
 * core types do not depend on the app's upload modules.
 */
export interface MediaSourcePart {
  readonly fileId: string;
  readonly url?: string;
  /** Where this part begins in the logical source, in seconds. */
  readonly startSec: number;
  readonly endSec: number;
  /** Overlap with the previous part; 0 for the first. */
  readonly overlapSec: number;
  readonly durationSec: number;
  readonly bytes?: number;
}

/** Thumbnail for filmstrip display in timeline */
export interface FilmstripThumbnail {
  readonly timestamp: number;
  readonly url: string;
}

export interface MediaMetadata {
  readonly duration: number; // In seconds
  readonly width: number; // For video/image
  readonly height: number; // For video/image
  /** The size is the canvas's, standing in for a saved video's own until its file is read. */
  readonly sizeAssumed?: boolean;
  readonly frameRate: number; // For video
  readonly codec: string;
  readonly sampleRate: number; // For audio
  readonly channels: number; // For audio
  readonly fileSize: number;
}
