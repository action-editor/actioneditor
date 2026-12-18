import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";
import type {
  Project,
  ProjectSettings,
  MediaItem,
  Track,
  Clip,
  Action,
  ActionResult,
  TextClip,
  TextStyle,
  TextAnimation,
  TextAnimationPreset,
  TextAnimationParams,
  ShapeClip,
  ShapeType,
  ShapeStyle,
  SVGClip,
  StickerClip,
  LottieClip,
  PluginClip,
  PhotoProject,
  PhotoEngine,
  CreateLayerOptions,
  PhotoBlendMode,
  RetouchingTool,
  AdjustmentType,
  AdjustmentParams,
  Effect,
  Keyframe,
  AutomationPoint,
  Transform,
  Mask,
  MaskEngine,
  ClipSpeedData,
  GraphicConversionPayload,
  GraphicConversionTarget,
  HistoryEntry,
  ClipTimingPolicy,
  SourceLineage,
  Subtitle,
} from "@actioneditor/core";

/**
 * Extras `replaceMediaAsset` must carry across a re-probe. Everything here is
 * identity rather than pixels, so a new decode of the same logical asset keeps
 * it: `sourceLineage` is how a prepared upscale finds its long parent, and
 * `originalUrl` is what the template round trip persists.
 */
export interface ReplaceMediaAssetOptions {
  sourceLineage?: SourceLineage;
  originalUrl?: string;
  /**
   * These bytes are the same logical asset, just found again — a relink from a
   * file handle or a rescanned folder. Only then is it safe to inherit the
   * previous item's identity (lineage, `originalUrl`, alpha packing). Leave it
   * off for "Replace asset", where the user is choosing different footage.
   */
  relink?: boolean;
}

/**
 * How `importMedia` files a file whose bytes this browser already keeps (a
 * file under Sources → This computer, services/local-source-timeline.ts).
 * Left out, an import gets a new id and writes its bytes under it.
 */
export interface ImportMediaOptions {
  /** The item's id, which is also the key its bytes are kept under in `openreel-db`. */
  id?: string;
  /** The src a saved template names the file by (a `local://` blob). */
  originalUrl?: string;
  /** The bytes are already kept under `id`: nothing is written, and no room is needed. */
  stored?: boolean;
}

/** What {@link ProjectState.planExtendTrim} decided about a trim. */
export type ExtendTrimPlan =
  /** Trim in place — the bytes are already on the clip's current file. */
  | { kind: "local"; inPoint: number; outPoint: number }
  /**
   * The requested window reaches past the prepared child. Cut a wider one from
   * the parent (`prepareExportSources` / `rematerializeForTrim`) and re-point.
   */
  | {
      kind: "rematerialize";
      parentMediaId: string;
      windowStartSec: number;
      windowEndSec: number;
    };
import {
  ActionExecutor,
  ActionHistory,
  getAdjustmentLayerEngine,
  getMotionTrackingEngine,
  getNestedSequenceEngine,
  getParticleEngine,
  getPhotoAdjustmentEngine,
  getPhotoEngine as getCorePhotoEngine,
  getRetouchingEngine,
  getSpeedEngine,
  initializeBackgroundRemovalEngine,
  parentWindowForTrim,
  readClipSpeed,
  trimEscapesLineage,
  reorderEffectChain,
  setEffectEnabled,
  textAnimationEngine,
} from "@actioneditor/core";
import { v4 as uuidv4 } from "uuid";
import type {
  VideoEffect,
  VideoEffectType,
  ColorGradingSettings,
} from "../bridges/effects-bridge";
import { getEffectsBridge } from "../bridges/effects-bridge";
import { getTransitionBridge } from "../bridges/transition-bridge";
import {
  autoSaveManager,
  initializeAutoSave,
  type AutoSaveMetadata,
} from "../services/auto-save";
import { localMediaIdsIn } from "../services/local-projects";
import { useEngineStore } from "./engine-store";
import { useSettingsStore } from "./settings-store";
import { useShotstackMetadataStore } from "./shotstack-metadata-store";
import {
  mergeToken,
  normalizeMergeKey,
  wholeMergeKey,
} from "@/lib/bulk-generate/merge-keys";
import {
  collectEngineProjectState,
  hydrateEnginesFromProject,
} from "./engine-project-state";
import { EngineHistoryRecorder } from "./engine-history";
import { getMediaBridge, initializeMediaBridge } from "../bridges/media-bridge";
import { withoutShapeSideband, withShapeSideband } from "./graphics-sideband";
import { putEngineClipSideband, takeEngineClipSideband } from "./engine-clip-sideband";
import {
  createEmptyProject,
  calculateTimelineDuration,
  calculateContentDuration,
  syncBackgroundTrackLength,
  MIN_BACKGROUND_DURATION_SEC,
  addSubtitleToProject,
  TIMELINE_LIST_ID,
  type ClipHistoryEntry,
  type ClipHistoryEntryType,
} from "./project/index";
import {
  shouldUndoClipEntry,
  shouldRedoClipEntry,
  redoPairsTrackWithClip,
  newestAppliedTimestamp,
  nextRedoableTimestamp,
  directionToTimestamp,
  mergeHistoryTimeline,
  describeClipHistoryEntry,
  type HistoryTimelineEntry,
} from "./history-order";
import { recordStepTrack, tracksWithStepTrack } from "./history-track";
import { libraryTextText, translateKnownEnglish } from "@/lib/i18n/page-text";
import { toast } from "./notification-store";
import { lineageHistoryPrefix } from "@/lib/bulk-generate/lineage";
import { isLegacyCaptionsTrack } from "@/lib/editor/sideband/track-meta";
import { lottieSourceForNewClip } from "@/lib/media/lottie-source";
import { isLocalTemplateId } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import { getOpenTemplateLineage } from "../editor/open-template-lineage";
import { clampSoundFade, withClipFades } from "../editor/clip-fades";
import {
  saveMediaBlob,
  deleteMediaBlob,
  loadProjectMedia,
  loadFileHandle,
  loadDirectoryHandle,
} from "../services/media-storage";
import { photoExportName } from "../services/local-media-names";
import {
  cachedLayerBitmap,
  clearLayerBitmapCache,
  loadLayerBitmap,
  persistLayerBitmap,
  unhydratedLayers,
} from "../services/photo-content";
import { restoreMediaItem } from "../utils/media-recovery";
import { projectManager } from "../services/project-manager";
import {
  deadPlaceholderIds,
  stripDeadPlaceholders,
} from "../services/media-hygiene";
import {
  collectRecoverableMediaIds,
  photoContentIdsIn,
  planOrphanSweep,
  type OrphanSweepPlan,
} from "../services/media-orphan-sweep";
import {
  checkHeadroom,
  readDiskHeadroom,
  sceneEngine,
  DEFAULT_GRAPHIC_TRANSFORM,
  planRippleRange,
  contentRowInsertIndex,
  getClipKind,
  normalizeClipData,
  clipDataProblem,
  upgradeClipData,
} from "@actioneditor/core";
import type { RippleEngineClip } from "@actioneditor/core";
import type { SceneClip, Object3DClip, ObjectAction } from "@actioneditor/core";

/**
 * Extensions that import as a 3D model rather than as footage. `.vrm` is a GLB
 * with a humanoid rig, so it lands here too and the renderer reads the rig.
 */
export const MODEL_FILE_PATTERN = /\.(glb|gltf|vrm)$/i;

/**
 * ProjectState - Complete state interface for project management
 *
 * Provides comprehensive API for:
 * - Project CRUD operations
 * - Media library management
 * - Track and clip manipulation
 * - Text clip and animation handling
 * - Graphics (shapes, SVG, stickers) management
 * - Video and audio effects
 * - Subtitle handling
 * - Photo editing
 * - Undo/redo functionality
 *
 * All async methods return ActionResult with success status and error details.
 */
export interface ProjectState {
  // Project data
  project: Project;

  // Photo projects
  photoProjects: Map<string, PhotoProject>;

  // Action system
  actionExecutor: ActionExecutor;
  actionHistory: ActionHistory;
  historyVersion: number;

  // Clip history for graphics/text clips (outside main timeline)
  clipUndoStack: ClipHistoryEntry[];
  clipRedoStack: ClipHistoryEntry[];

  /** Hydrate the undo stack from persisted data (e.g. merge field). */
  setClipUndoStack: (entries: ClipHistoryEntry[]) => void;

  // Loading state
  isLoading: boolean;
  error: string | null;

  // Generation coordination (see lib/editor/generation-queue.ts)
  /** True while a generation/regeneration run holds the shared store. */
  generationInProgress: boolean;
  /** True once the editor host has done its one-time loadProject. */
  editorInitialized: boolean;
  /** True while the editor host is mid-load (before its one-time loadProject completes). */
  editorInitializing: boolean;
  setGenerationInProgress: (value: boolean) => void;
  setEditorInitialized: (value: boolean) => void;
  setEditorInitializing: (value: boolean) => void;
  /**
   * Hold what a load replaces besides `project` and the clip engines, for a
   * generation run that borrows the store; the call returned puts it back.
   */
  holdEditorState: () => () => Promise<void>;

  createNewProject: (
    name?: string,
    settings?: Partial<ProjectSettings>,
  ) => void;
  loadProject: (project: Project) => void;
  renameProject: (name: string) => Promise<ActionResult>;
  updateSettings: (settings: Partial<ProjectSettings>) => Promise<ActionResult>;

  // Media library actions
  importMedia: (file: File, opts?: ImportMediaOptions) => Promise<ActionResult>;
  deleteMedia: (mediaId: string) => Promise<ActionResult>;
  /**
   * Free stored blobs that neither the library nor undo/redo can reach. Pass
   * `true` to report without deleting.
   */
  sweepOrphanMediaBlobs: (dryRun?: boolean) => Promise<OrphanSweepPlan>;
  replaceMediaAsset: (
    mediaId: string,
    file: File,
    sourceFolder?: string,
    options?: ReplaceMediaAssetOptions,
  ) => Promise<ActionResult>;
  renameMedia: (mediaId: string, name: string) => Promise<ActionResult>;
  getMediaItem: (mediaId: string) => MediaItem | undefined;
  /**
   * Point a clip at a different library item, with a fresh source window.
   *
   * Export prepare cuts the window a clip uses out of a long source, upscales
   * just that, and swaps it in — the clip keeps its timeline position and
   * length but now reads from a two-minute file at `inPoint: 0` instead of from
   * minute ten of an hour.
   */
  retargetClipMedia: (
    clipId: string,
    mediaId: string,
    inPoint: number,
    outPoint: number,
  ) => boolean;
  /** Attach or refresh the short-child → long-parent link on a library item. */
  setMediaSourceLineage: (
    mediaId: string,
    lineage: SourceLineage | null,
  ) => void;
  /** Add a fully-formed item (prepared upscale, imported derivative) as is. */
  addMediaItem: (item: MediaItem) => void;
  /**
   * Decide what a trim means when the clip sits on a prepared upscale.
   *
   * Inside the child's window it is an ordinary trim. Past it, the footage
   * exists only on the long parent, so the answer is "rebuild a wider child",
   * not "clamp to two minutes" — which is what a naive clamp against the
   * current file would do, permanently walling the user out of the rest of
   * the hour they uploaded.
   */
  planExtendTrim: (
    clipId: string,
    inPoint: number,
    outPoint: number,
  ) => ExtendTrimPlan;
  /** Add a pending placeholder for a background generation task */
  addPlaceholderMedia: (item: MediaItem) => void;
  /** Replace a pending placeholder with the actual result blob */
  replacePlaceholderMedia: (mediaId: string, blob: Blob, name: string) => Promise<void>;
  /** Flip isPending / generationError flags on a placeholder without full replacement */
  setGeneratedItemState: (
    mediaId: string,
    isPending: boolean,
    generationError: boolean,
  ) => void;

  // Track actions
  addTrack: (
    trackType: Track["type"],
    position?: number,
  ) => Promise<ActionResult>;
  removeTrack: (trackId: string) => Promise<ActionResult>;
  /**
   * Re-stretch the background layer to the current content length.
   *
   * Store actions do this for themselves; this is for callers that write the
   * timeline through `setState` directly, which the MCP editor ops do.
   */
  syncBackgroundTrack: () => void;
  reorderTrack: (trackId: string, newPosition: number) => Promise<ActionResult>;
  lockTrack: (trackId: string, locked: boolean) => Promise<ActionResult>;
  hideTrack: (trackId: string, hidden: boolean) => Promise<ActionResult>;
  muteTrack: (trackId: string, muted: boolean) => Promise<ActionResult>;
  soloTrack: (trackId: string, solo: boolean) => Promise<ActionResult>;
  /**
   * Mixer fader for a track, 0..4 (1 = unity). The mixer previously held this
   * in local component state, so it never persisted or reached the export.
   */
  setTrackVolume: (trackId: string, volume: number) => boolean;
  /** Mixer pan for a track, -1..1. */
  setTrackPan: (trackId: string, pan: number) => boolean;
  renameTrack: (trackId: string, name: string) => void;
  getTrack: (trackId: string) => Track | undefined;

  // Clip actions
  addClip: (
    trackId: string,
    mediaId: string,
    startTime: number,
  ) => Promise<ActionResult>;
  addClipToNewTrack: (
    mediaId: string,
    startTime?: number,
  ) => Promise<ActionResult>;
  removeClip: (clipId: string) => Promise<ActionResult>;
  /**
   * Insert fully-formed clips onto the tracks named by their own `trackId`.
   *
   * Unlike `addClip`, which builds a fresh clip from a media item, this
   * preserves trim points, effects, transforms and volume — needed when
   * materializing a compound clip, where the whole point is that the placed
   * copy matches what was grouped.
   */
  insertClips: (clips: Clip[]) => boolean;
  moveClip: (
    clipId: string,
    startTime: number,
    trackId?: string,
  ) => Promise<ActionResult>;
  trimClip: (
    clipId: string,
    inPoint?: number,
    outPoint?: number,
  ) => Promise<ActionResult>;
  splitClip: (clipId: string, time: number) => Promise<ActionResult>;
  rippleDeleteClip: (clipId: string) => Promise<ActionResult>;
  /**
   * Remove `start..end` seconds from every track (or only `trackIds`) and pull
   * everything after it left: clips inside go, clips across an edge are cut at
   * the right source point, a video or audio clip across the whole range becomes
   * a head and a tail, and captions, markers and keyframes follow. One undo step.
   */
  rippleDeleteRange: (
    start: number,
    end: number,
    options?: { trackIds?: string[] },
  ) => Promise<RippleRangeResult>;
  slipClip: (clipId: string, delta: number) => Promise<ActionResult>;
  slideClip: (clipId: string, delta: number) => Promise<ActionResult>;
  rollEdit: (
    leftClipId: string,
    rightClipId: string,
    delta: number,
  ) => Promise<ActionResult>;
  trimToPlayhead: (
    clipId: string,
    playheadTime: number,
    trimStart: boolean,
  ) => Promise<ActionResult>;
  getClip: (clipId: string) => Clip | undefined;
  separateAudio: (clipId: string) => Promise<ActionResult>;
  updateClipTransform: (
    clipId: string,
    transform: Partial<Transform>,
  ) => boolean;
  updateClipBlendMode: (
    clipId: string,
    blendMode: import("@actioneditor/core").BlendMode,
  ) => boolean;
  updateClipBlendOpacity: (clipId: string, opacity: number) => boolean;
  updateClipRotate3D: (
    clipId: string,
    rotate3d: { x: number; y: number; z: number },
  ) => boolean;
  updateClipPerspective: (clipId: string, perspective: number) => boolean;
  updateClipTransformStyle: (
    clipId: string,
    transformStyle: "flat" | "preserve-3d",
  ) => boolean;
  updateClipEmphasisAnimation: (
    clipId: string,
    emphasisAnimation: import("@actioneditor/core").EmphasisAnimation,
  ) => boolean;
  swapClipMedia: (clipId: string, newMediaId: string) => boolean;
  /**
   * What a clip contributes to the template's merge schema, or null when the
   * clip cannot be bound (or does not exist).
   */
  getClipMergeInfo: (clipId: string) => ClipMergeInfo | null;
  /**
   * Bind a clip to a `{{ KEY }}` merge placeholder so it fills from a Merge Data
   * column at render time. The clip's current content is returned as the
   * `fallback` — the caller registers it on the merge entry so an empty cell
   * renders what the author actually laid out instead of nothing.
   */
  bindClipMergeField: (clipId: string, key: string) => ClipMergeInfo | null;
  /**
   * Make a bound clip static again, restoring `fallback` as real content. Other
   * clips (and other ratio templates) may still bind the same key.
   */
  unbindClipMergeField: (
    clipId: string,
    fallback?: string,
  ) => ClipMergeInfo | null;
  /** Rewrite every `{{ FROM }}` binding in the open project. Returns the count. */
  renameClipMergeKeys: (from: string, to: string) => number;
  /**
   * Set (or clear) a clip's variable-length policy. `startTime`/`duration` stay
   * whatever the current preview resolved them to; this is what persists.
   */
  updateClipTiming: (clipId: string, timing: ClipTimingPolicy | null) => boolean;

  // Clipboard actions
  clipboard: Clip[];
  copyClips: (clipIds: string[]) => void;
  pasteClips: (trackId: string, startTime: number) => Promise<ActionResult[]>;
  duplicateClip: (clipId: string) => Promise<ActionResult>;
  copyEffects: (clipId: string) => void;
  pasteEffects: (clipId: string) => Promise<ActionResult>;
  copiedEffects: Effect[];

  // Text clip actions
  createTextClip: (
    trackId: string,
    startTime: number,
    text: string,
    duration?: number,
    style?: Partial<TextStyle>,
  ) => TextClip | null;
  updateTextContent: (clipId: string, text: string) => TextClip | null;
  updateTextStyle: (
    clipId: string,
    style: Partial<TextStyle>,
  ) => TextClip | null;
  /** Words of a title in a style of their own (core text/styled-runs.ts); null clears them. */
  updateTextRuns: (
    clipId: string,
    styledRuns: import("@actioneditor/core/text/styled-runs").StyledRuns | null,
  ) => TextClip | null;
  updateTextAnimation: (
    clipId: string,
    animation: TextAnimation,
  ) => TextClip | null;
  updateTextTransform: (
    clipId: string,
    transform: Partial<Transform>,
  ) => TextClip | null;
  getTextClip: (clipId: string) => TextClip | undefined;
  getAllTextClips: () => TextClip[];
  updateTextClipKeyframes: (
    clipId: string,
    keyframes: Keyframe[],
  ) => TextClip | null;
  /** Keyframes on a shape/svg/sticker clip, which the GraphicsEngine owns. */
  updateGraphicClipKeyframes: (
    clipId: string,
    keyframes: Keyframe[],
  ) => boolean;
  /**
   * Move or resize a text, shape, SVG or sticker clip on the timeline.
   *
   * `moveClip` and `trimClip` cannot: they go through the ActionExecutor, which
   * only walks `timeline.tracks`, and none of these clips are there — the
   * TitleEngine and GraphicsEngine hold them.
   */
  updateEngineClipTiming: (
    clipId: string,
    timing: { startTime?: number; duration?: number },
  ) => boolean;

  // Text animation actions
  applyTextAnimationPreset: (
    clipId: string,
    preset: import("@actioneditor/core").TextAnimationId,
    inDuration?: number,
    outDuration?: number,
    params?: Partial<TextAnimationParams>,
  ) => TextClip | null;
  getAvailableAnimationPresets: () => TextAnimationPreset[];

  // Subtitle actions - subtitles are created as text clips on a Captions track
  addSubtitle: (subtitle: import("@actioneditor/core").Subtitle) => Promise<void>;
  /**
   * Add many cues as one edit.
   *
   * Transcribing a clip produces dozens of cues, and adding them one at a time
   * recorded dozens of undo entries — Ctrl+Z removed the last caption instead of
   * the captioning, and unwinding it by hand was hopeless.
   */
  addSubtitles: (
    subtitles: readonly import("@actioneditor/core").Subtitle[],
  ) => Promise<void>;
  removeSubtitle: (subtitleId: string) => void;
  /** Remove many cues as one edit; see {@link ProjectState.addSubtitles}. */
  removeSubtitles: (subtitleIds: readonly string[]) => void;
  updateSubtitle: (
    subtitleId: string,
    updates: Partial<import("@actioneditor/core").Subtitle>,
  ) => void;
  /**
   * Apply updates to every subtitle in a caption block (all chunks sharing the
   * given captionGroupId). Used for block-level edits like free-drag placement so
   * the whole caption moves together. Falls back to updating the single subtitle
   * (by its id) when it has no group id.
   */
  updateCaptionGroup: (
    anchorSubtitleId: string,
    updates: Partial<import("@actioneditor/core").Subtitle>,
  ) => void;
  getSubtitle: (
    subtitleId: string,
  ) => import("@actioneditor/core").Subtitle | undefined;
  importSRT: (
    srtContent: string
  ) => Promise<{ success: boolean; errors: string[] }>;
  exportSRT: () => Promise<string>;
  applySubtitleStylePreset: (presetName: string) => Promise<boolean>;
  getSubtitleStylePresets: () => Promise<string[]>;

  // Marker actions
  /** Returns the marker it created, so a caller can report or select it. */
  addMarker: (
    time: number,
    label?: string,
    color?: string,
  ) => import("@actioneditor/core").Marker;
  removeMarker: (markerId: string) => void;
  updateMarker: (
    markerId: string,
    updates: Partial<import("@actioneditor/core").Marker>,
  ) => void;
  getMarker: (markerId: string) => import("@actioneditor/core").Marker | undefined;
  getMarkers: () => import("@actioneditor/core").Marker[];

  // 3D scene actions
  /**
   * Adds a `scene3d` track plus a full-canvas scene spanning the timeline.
   * `position` is the row index (0 = front); left out, the row is appended.
   */
  addScene3DTrack: (position?: number) => Promise<SceneClip | null>;
  /**
   * Adds an `object3d` track plus one box, bound to the only scene when there
   * is exactly one. With several scenes the object is left unbound and the
   * inspector asks which one — guessing puts a mesh in the wrong world.
   */
  addObject3DTrack: () => Promise<Object3DClip | null>;
  createSceneClip: (
    trackId: string,
    params?: Partial<Omit<SceneClip, "id" | "trackId">>,
  ) => SceneClip | null;
  createObject3DClip: (
    trackId: string,
    sceneId: string,
    source: Object3DClip["source"],
    params?: Partial<Omit<Object3DClip, "id" | "trackId" | "sceneId" | "source">>,
  ) => Object3DClip | null;
  updateSceneClip: (
    clipId: string,
    updates: Partial<Omit<SceneClip, "id">>,
  ) => SceneClip | null;
  updateObject3DClip: (
    clipId: string,
    updates: Partial<Omit<Object3DClip, "id">>,
  ) => Object3DClip | null;
  deleteSceneClip: (clipId: string) => boolean;
  deleteObject3DClip: (clipId: string) => boolean;
  /**
   * Places a library model as an object, creating the scene to hold it when the
   * project has none. This is what dragging a `.glb` onto the timeline does.
   */
  addObject3DClipFromMedia: (
    mediaId: string,
    name: string,
    /** Where a drop put it; the scene widens to hold it. Omitted: the scene's span. */
    startTime?: number,
  ) => Promise<Object3DClip | null>;
  setScene3DKeyframe: (
    clipId: string,
    property: string,
    time: number,
    value?: unknown,
  ) => boolean;
  removeScene3DKeyframe: (clipId: string, keyframeId: string) => boolean;
  addObject3DAction: (
    clipId: string,
    action: ObjectAction,
  ) => Object3DClip | null;
  removeObject3DAction: (clipId: string, actionId: string) => boolean;

  // Graphics actions
  createShapeClip: (
    trackId: string,
    startTime: number,
    shapeType: ShapeType,
    duration?: number,
    style?: Partial<ShapeStyle>,
  ) => ShapeClip | null;
  updateShapeStyle: (
    clipId: string,
    style: Partial<ShapeStyle>,
  ) => ShapeClip | null;
  updateShapeTransform: (
    clipId: string,
    transform: Partial<Transform>,
  ) => ShapeClip | SVGClip | StickerClip | null;
  importSVG: (
    svgContent: string,
    trackId: string,
    startTime: number,
    duration?: number,
  ) => SVGClip | null;
  getShapeClip: (clipId: string) => ShapeClip | undefined;
  deleteShapeClip: (clipId: string) => boolean;
  getSVGClip: (clipId: string) => SVGClip | undefined;
  getSVGClipById: (clipId: string) => SVGClip | undefined;
  updateSVGClip: (
    clipId: string,
    updates: {
      startTime?: number;
      duration?: number;
      transform?: Partial<Transform>;
      entryAnimation?: import("@actioneditor/core").GraphicAnimation;
      exitAnimation?: import("@actioneditor/core").GraphicAnimation;
      colorStyle?: import("@actioneditor/core").SVGColorStyle;
      svgContent?: string;
      hand?: import("@actioneditor/core").SvgHandOverlay | null;
    },
  ) => SVGClip | null;
  deleteSVGClip: (clipId: string) => boolean;
  createStickerClip: (clip: StickerClip) => StickerClip | null;
  getStickerClip: (clipId: string) => StickerClip | undefined;
  updateStickerClip: (
    clipId: string,
    updates: {
      imageUrl?: string;
      name?: string;
      category?: string;
    },
  ) => StickerClip | null;
  deleteStickerClip: (clipId: string) => boolean;
  /**
   * Switch a selected graphic between shape, SVG and sticker in place.
   *
   * Undoable as one step, and the clip keeps its id, so the selection and the
   * Inspector stay on it across the switch.
   */
  convertGraphicClip: (
    clipId: string,
    target: GraphicConversionTarget,
    payload?: GraphicConversionPayload,
  ) => ShapeClip | SVGClip | StickerClip | null;
  /**
   * Places a Lottie animation on a graphics track, creating one if the project
   * has none — the same "just add it" contract as a shape or an SVG.
   */
  createLottieClip: (params: {
    animationJson?: unknown;
    url?: string;
    mediaId?: string;
    startTime?: number;
    duration?: number;
    trackId?: string;
    transform?: Partial<Transform>;
    loop?: boolean;
    playbackRate?: number;
  }) => Promise<LottieClip | null>;
  updateLottieClip: (
    clipId: string,
    updates: Partial<Omit<LottieClip, "id" | "type">>,
  ) => LottieClip | null;
  deleteLottieClip: (clipId: string) => boolean;
  /**
   * Places a clip of a registered clip kind on a
   * graphics track, creating one if the project has none. Null when the kind
   * is not registered or its data is over the kind's budget.
   */
  createPluginClip: (params: {
    kind: string;
    data?: unknown;
    startTime?: number;
    duration?: number;
    trackId?: string;
    transform?: Partial<Transform>;
  }) => Promise<PluginClip | null>;
  /**
   * Changes a plugin clip. `data` is merged into the clip's own and checked
   * against its kind; a clip whose kind is missing takes envelope changes
   * (timing, transform) but not data. Null when refused.
   */
  updatePluginClip: (
    clipId: string,
    updates: Partial<Omit<PluginClip, "id" | "type" | "kind" | "v" | "data">> & {
      data?: Record<string, unknown>;
    },
  ) => PluginClip | null;
  deletePluginClip: (clipId: string) => boolean;
  deleteTextClip: (clipId: string) => boolean;

  // Photo editing actions
  createPhotoProject: (
    width?: number,
    height?: number,
    name?: string,
  ) => PhotoProject | null;
  importPhotoForEditing: (
    image: ImageBitmap,
    name?: string,
  ) => PhotoProject | null;
  /** Open an image already in the media library as a layered photo project. */
  editMediaAsPhoto: (mediaId: string) => Promise<PhotoProject | null>;
  /** Add a layer from an image, storing its pixels so the layer survives a reload. */
  addPhotoLayerFromImage: (
    projectId: string,
    image: ImageBitmap,
    options?: Omit<CreateLayerOptions, "content" | "contentMediaId">,
  ) => Promise<PhotoProject | null>;
  addPhotoLayer: (
    projectId: string,
    options?: CreateLayerOptions,
  ) => PhotoProject | null;
  removePhotoLayer: (projectId: string, layerId: string) => PhotoProject | null;
  reorderPhotoLayers: (
    projectId: string,
    fromIndex: number,
    toIndex: number,
  ) => PhotoProject | null;
  setPhotoLayerVisibility: (
    projectId: string,
    layerId: string,
    visible?: boolean,
  ) => PhotoProject | null;
  setPhotoLayerOpacity: (
    projectId: string,
    layerId: string,
    opacity: number,
  ) => PhotoProject | null;
  setPhotoLayerBlendMode: (
    projectId: string,
    layerId: string,
    blendMode: PhotoBlendMode,
  ) => PhotoProject | null;
  selectPhotoLayer: (projectId: string, layerId: string) => PhotoProject | null;
  duplicatePhotoLayer: (
    projectId: string,
    layerId: string,
  ) => PhotoProject | null;
  renamePhotoLayer: (
    projectId: string,
    layerId: string,
    name: string,
  ) => PhotoProject | null;
  setPhotoLayerLocked: (
    projectId: string,
    layerId: string,
    locked: boolean,
  ) => PhotoProject | null;
  /**
   * Retouch a layer in place: the tool produces new pixels, which are written
   * back onto the layer and stored so they survive a reload.
   */
  applyPhotoRetouch: (
    projectId: string,
    layerId: string,
    tool: RetouchingTool,
    point: { x: number; y: number },
    radius?: number,
  ) => Promise<PhotoProject | null>;
  addPhotoAdjustment: <T extends AdjustmentType>(
    projectId: string,
    layerId: string,
    type: T,
    params: AdjustmentParams[T],
  ) => PhotoProject | null;
  updatePhotoAdjustment: (
    projectId: string,
    layerId: string,
    adjustmentId: string,
    params: Record<string, unknown>,
  ) => PhotoProject | null;
  removePhotoAdjustment: (
    projectId: string,
    layerId: string,
    adjustmentId: string,
  ) => PhotoProject | null;
  /** Collapse to a single layer, baking adjustments into the pixels. */
  flattenPhotoProject: (projectId: string) => Promise<PhotoProject | null>;
  /**
   * Render the composite into the media library as an image, so a finished photo
   * becomes a normal timeline-usable media item.
   */
  exportPhotoToMediaLibrary: (projectId: string) => Promise<MediaItem | null>;
  getPhotoProject: (projectId: string) => PhotoProject | null;

  // Video effects actions
  addVideoEffect: (
    clipId: string,
    effectType: VideoEffectType,
    params?: Record<string, unknown>,
  ) => VideoEffect | null;
  updateVideoEffect: (
    clipId: string,
    effectId: string,
    params: Record<string, unknown>,
  ) => VideoEffect | null;
  removeVideoEffect: (clipId: string, effectId: string) => boolean;
  reorderVideoEffects: (clipId: string, effectIds: string[]) => boolean;
  toggleVideoEffect: (
    clipId: string,
    effectId: string,
    enabled: boolean,
  ) => VideoEffect | null;
  getVideoEffects: (clipId: string) => VideoEffect[];
  getVideoEffect: (clipId: string, effectId: string) => VideoEffect | undefined;

  // Color grading actions
  updateColorGrading: (
    clipId: string,
    settings: Partial<ColorGradingSettings>,
  ) => boolean;
  getColorGrading: (clipId: string) => ColorGradingSettings;
  resetColorGrading: (clipId: string) => boolean;

  // Audio effects actions
  addAudioEffect: (clipId: string, effect: Effect) => boolean;
  updateAudioEffect: (
    clipId: string,
    effectId: string,
    params: Record<string, unknown>,
  ) => boolean;
  removeAudioEffect: (clipId: string, effectId: string) => boolean;
  toggleAudioEffect: (
    clipId: string,
    effectId: string,
    enabled: boolean,
  ) => boolean;
  getAudioEffects: (clipId: string) => Effect[];

  /**
   * Set (or clear, with null) a clip's volume envelope. Point times are
   * relative to the clip's start and values multiply the clip's fader. Both
   * render paths schedule this; audio ducking bakes its curve here.
   */
  setClipVolumeAutomation: (
    clipId: string,
    points: AutomationPoint[] | null,
  ) => boolean;
  /**
   * Retime a clip: writes the speed to both the SpeedEngine and the clip's own
   * `speed`/`reversed`/`duration`, in one undoable step.
   *
   * The two stores exist because the engine also holds ramp keyframes and freeze
   * frames that a scalar can't express, and the video renderers read the engine
   * while a project saved before it was persisted only has the clip fields. Going
   * through here is what keeps them from disagreeing — see `readClipSpeed`.
   *
   * `affectLinkedAudio` defaults to true and covers the separate audio clip that
   * "separate audio" produces for the same media; retiming one without the other
   * desyncs them.
   */
  setClipSpeed: (
    clipId: string,
    options: {
      speed?: number;
      reversed?: boolean;
      affectLinkedAudio?: boolean;
    },
  ) => boolean;
  /** Clip fader, 0..4 (1 = unity). Multiplied by any volume automation. */
  setClipVolume: (clipId: string, volume: number) => boolean;
  /** Clip pan, -1..1. Stored as the clip's `pan` effect, which is what the renderers read. */
  setClipPan: (clipId: string, pan: number) => boolean;

  // Keyframe actions
  updateClipKeyframes: (clipId: string, keyframes: Keyframe[]) => boolean;
  /**
   * A clip's sound fades, in seconds, held to the clip's length. One side can
   * be set alone; the other keeps what it had. Undoable (audio/setFade).
   */
  setClipAudioFade: (
    clipId: string,
    fade: { fadeIn?: number; fadeOut?: number },
  ) => Promise<ActionResult>;
  /**
   * Fade a clip in and/or out, whatever it is: the picture of an image, video,
   * text or graphics clip (opacity keyframes, to and from the clip's own
   * opacity, replacing only the named side's entry or exit animation) and the
   * sound of an audio or video clip. `only` narrows it to one of the two.
   */
  setClipFades: (
    clipId: string,
    fades: {
      fadeIn?: number;
      fadeOut?: number;
      easingIn?: string;
      easingOut?: string;
      only?: "picture" | "sound";
    },
  ) => Promise<{
    found: boolean;
    picture: boolean;
    sound: boolean;
    error?: string;
  }>;

  // Undo/Redo
  undo: () => Promise<ActionResult>;
  redo: () => Promise<ActionResult>;
  /** One history step, ignoring groups. `undo` and `redo` walk groups with these. */
  undoStep: () => Promise<ActionResult>;
  redoStep: () => Promise<ActionResult>;
  canUndo: () => boolean;
  canRedo: () => boolean;

  /**
   * Both history stacks merged into the order the edits were actually made, applied
   * and undone alike. The single source for the History panel and the MCP's history
   * listing, so a position means the same thing to a person and to an agent.
   */
  getHistoryTimeline: () => HistoryTimelineEntry[];
  /**
   * Undo or redo until the project is back to how it looked at the given position
   * in {@link ProjectState.getHistoryTimeline}.
   */
  jumpToHistoryIndex: (index: number) => Promise<ActionResult>;
  /** {@link ProjectState.jumpToHistoryIndex} for the moment a snapshot was taken. */
  restoreHistorySnapshot: (snapshotId: string) => Promise<ActionResult>;

  // Execute arbitrary action
  executeAction: (action: Action) => Promise<ActionResult>;

  // Computed values
  getTimelineDuration: () => number;

  // Auto-save
  initializeAutoSave: () => Promise<void>;
  checkForRecovery: () => Promise<AutoSaveMetadata[]>;
  recoverFromAutoSave: (saveId: string) => Promise<boolean>;
  forceSave: () => Promise<void>;
}

/**
 * Create the project store
 */

// ── Property-level undo: snapshot infrastructure ──────────────────────────────
// Module-level map tracks in-progress property edits.
// When a property edit starts (first call), we snapshot the clip's current state.
// After 600ms of inactivity, the edit is auto-committed as a single undo entry.
interface PropertyEditState {
  clipId: string;
  clipType: ClipHistoryEntryType;
  trackId: string;
  beforeSnapshot: unknown;
  timer: ReturnType<typeof setTimeout>;
  /**
   * The last mutation seen in this debounce window. Becomes the entry's
   * timestamp, so a drag orders against other edits by when the user last
   * touched it rather than by when the 600ms timer happened to fire.
   */
  lastEditAt: number;
  /**
   * The history group open when the edit began (a trim handle's "Trim clip",
   * say), or null. See the fold in {@link commitPropertySnapshot}.
   */
  group: string | null;
}
const propertyEditSnapshots = new Map<string, PropertyEditState>();

/* ── Merge-field bindings ─────────────────────────────────────────── */

/** Which clip types can stand in for a Merge Data column. */
export type ClipMergeKind = "video" | "image" | "audio" | "text";

export interface ClipMergeInfo {
  clipId: string;
  kind: ClipMergeKind;
  /** The bound key, or null when the clip is static. */
  key: string | null;
  /**
   * The authored content: the clip's own value while unbound, and the merge
   * entry's stored default once a token has taken its place.
   */
  fallback: string;
}

function findClipById(project: Project, clipId: string): Clip | undefined {
  for (const track of project.timeline.tracks) {
    const clip = track.clips.find((c) => c.id === clipId);
    if (clip) return clip;
  }
  return undefined;
}

function countClipsUsingMedia(project: Project, mediaId: string): number {
  let count = 0;
  for (const track of project.timeline.tracks) {
    for (const clip of track.clips) if (clip.mediaId === mediaId) count++;
  }
  return count;
}

/**
 * Media blobs something besides this project's library still needs: the files
 * under Sources → This computer made of them (a guest's library media kept
 * there, services/guest-library-keep.ts; a file put on a timeline,
 * services/local-source-timeline.ts), and the clips of the projects saved on
 * this device, which name blobs by `local://` src (this one's last save
 * too, which a reload opens), and a brand guide's images and a guest's
 * avatars kept in this browser (services/local-brand-media.ts, local-avatars.ts). One file on This computer can be in several
 * projects, and its blob is filed under the first. Only a guest's project or
 * one saved on this device can have any, so an account's template reads
 * nothing. Null when either store cannot be read: then no blob may be freed.
 */
async function blobsKeptOnThisComputer(projectId: string): Promise<Set<string> | null> {
  if (getEditorHost().storage.account && !isLocalTemplateId(projectId)) return new Set();
  const [{ localSourceMediaBlobIds }, { localTemplateBlobIds }, { brandMediaBlobIds }, { avatarMediaBlobIds }, { storylineMediaBlobIds }] = await Promise.all([
    import("../services/local-sources"),
    import("../services/local-projects"),
    import("../services/local-brand-media"),
    import("../services/local-avatars"),
    import("../services/local-storylines"),
  ]);
  const [files, projects, brand, avatars, storylines] = await Promise.all([
    localSourceMediaBlobIds(),
    localTemplateBlobIds(),
    // A brand guide's logo or watermark, which a generated template stamps in.
    brandMediaBlobIds(),
    // An avatar's pictures and videos, which a template may have used.
    avatarMediaBlobIds(),
    // A guest's storyline stills and clips, which a scene placed on the timeline names.
    storylineMediaBlobIds(),
  ]);
  if (!files || !projects || !brand || !avatars || !storylines) return null;
  return new Set([...files, ...projects, ...brand, ...avatars, ...storylines]);
}

/** Rewrite `{{ FROM }}` to `{{ TO }}`, including tokens inside larger strings. */
function renameTokensInString(value: string, from: string, to: string): string {
  if (!value || !value.includes("{{")) return value;
  return value.replace(
    /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g,
    (whole, key: string) =>
      normalizeMergeKey(key) === from ? mergeToken(to) : whole,
  );
}

/**
 * Read a clip's merge binding.
 *
 * The clip's own value is always real content, bound or not — that content is the
 * fallback. A legacy template that stored the token in place of the content is
 * still recognised, and its fallback comes off the merge entry.
 */
function readClipMergeInfo(
  state: { project: Project },
  clipId: string,
): ClipMergeInfo | null {
  const fallbackFor = (key: string): string => {
    const entries = useShotstackMetadataStore.getState().metadata.merge ?? [];
    const hit = entries.find((m) => normalizeMergeKey(m.find) === key);
    return String(hit?.replace ?? "");
  };

  const clip = findClipById(state.project, clipId);
  if (clip) {
    const media = state.project.mediaLibrary.items.find(
      (m) => m.id === clip.mediaId,
    );
    // A 3D model has no substitutable src, so it is not a merge target.
    if (!media || media.type === "model") return null;
    const url = media.originalUrl ?? "";
    const legacyKey = wholeMergeKey(url);
    const key = normalizeMergeKey(clip.mergeKey) || legacyKey;
    return {
      clipId,
      kind: media.type,
      key: key || null,
      fallback: legacyKey ? fallbackFor(legacyKey) : url,
    };
  }

  const textClip = useEngineStore.getState().getTitleEngine()?.getTextClip(clipId);
  if (textClip) {
    const text = textClip.text ?? "";
    const legacyKey = wholeMergeKey(text);
    const key = normalizeMergeKey(textClip.mergeKey) || legacyKey;
    return {
      clipId,
      kind: "text",
      key: key || null,
      fallback: legacyKey ? fallbackFor(legacyKey) : text,
    };
  }

  return null;
}

/**
 * Set or clear a clip's merge binding, whichever engine owns the clip.
 *
 * Media clips fork their library item first: several clips can share one item,
 * and binding must not drag the others along.
 */
function setClipMergeKey(
  get: () => ProjectState,
  set: StoreSetter,
  clipId: string,
  kind: ClipMergeKind,
  key: string | null,
): boolean {
  if (kind === "text") {
    const titleEngine = useEngineStore.getState().getTitleEngine();
    if (!titleEngine?.getTextClip(clipId)) return false;
    titleEngine.updateTextClip(clipId, { mergeKey: key ?? null });
    set({ project: { ...get().project, modifiedAt: Date.now() } });
    return true;
  }

  const { project } = get();
  const clip = findClipById(project, clipId);
  if (!clip) return false;

  const sharers = countClipsUsingMedia(project, clip.mediaId);
  const forkMedia = key !== null && sharers > 1;
  const targetMediaId = forkMedia ? uuidv4() : clip.mediaId;

  let items = project.mediaLibrary.items;
  if (forkMedia) {
    const original = items.find((m) => m.id === clip.mediaId);
    if (!original) return false;
    items = [...items, { ...original, id: targetMediaId }];
  }

  const tracks = project.timeline.tracks.map((track) => ({
    ...track,
    clips: track.clips.map((c) => {
      if (c.id !== clipId) return c;
      const { mergeKey: _prev, ...rest } = c;
      const next = key ? { ...rest, mergeKey: key } : rest;
      return forkMedia ? { ...next, mediaId: targetMediaId } : next;
    }),
  }));

  set({
    project: {
      ...project,
      timeline: { ...project.timeline, tracks },
      ...(forkMedia ? { mediaLibrary: { ...project.mediaLibrary, items } } : {}),
      modifiedAt: Date.now(),
    },
  });
  return true;
}

/** Deep-clone a clip for snapshotting. */
function cloneClipState(obj: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(obj));
  } catch {
    return obj;
  }
}

/** Capture the current state of any clip type. Returns null if not found. */
function captureClipSnapshot(
  clipId: string,
): { clipType: ClipHistoryEntryType; trackId: string; snapshot: unknown } | null {
  // Text clip
  const titleEngine = useEngineStore.getState().getTitleEngine();
  if (titleEngine) {
    const tc = titleEngine.getTextClip(clipId);
    if (tc) return { clipType: "text", trackId: tc.trackId, snapshot: cloneClipState(tc) };
  }

  // Shape/SVG/Sticker clip
  const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
  if (graphicsEngine) {
    const shape = graphicsEngine.getShapeClip(clipId);
    if (shape) return { clipType: "shape", trackId: shape.trackId, snapshot: cloneClipState(shape) };
    const svg = graphicsEngine.getSVGClip(clipId);
    if (svg) return { clipType: "svg", trackId: svg.trackId, snapshot: cloneClipState(svg) };
    const sticker = graphicsEngine.getStickerClip(clipId);
    if (sticker) return { clipType: "sticker", trackId: sticker.trackId, snapshot: cloneClipState(sticker) };
    const lottie = graphicsEngine.getLottieClip(clipId);
    if (lottie) return { clipType: "lottie", trackId: lottie.trackId, snapshot: cloneClipState(lottie) };
    const plugin = graphicsEngine.getPluginClip(clipId);
    if (plugin) return { clipType: "plugin", trackId: plugin.trackId, snapshot: cloneClipState(plugin) };
  }

  // Timeline clip (video/image)
  const project = useProjectStore.getState().project;
  for (const track of project.timeline.tracks) {
    const clip = track.clips.find((c) => c.id === clipId);
    if (clip) return { clipType: "timeline", trackId: track.id, snapshot: cloneClipState(clip) };
  }

  // Subtitle
  const subtitle = project.timeline.subtitles.find((s) => s.id === clipId);
  if (subtitle) return { clipType: "subtitle", trackId: "subtitles", snapshot: cloneClipState(subtitle) };

  return null;
}

const PROPERTY_EDIT_DEBOUNCE_MS = 600;

/**
 * Called internally before any property mutation.
 * Captures a "before" snapshot on first call; resets the commit timer on subsequent calls.
 */
function beginPropertySnapshot(clipId: string): void {
  const existing = propertyEditSnapshots.get(clipId);
  if (existing) {
    // Already have a snapshot — just reset the debounce timer
    clearTimeout(existing.timer);
    existing.lastEditAt = Date.now();
    existing.timer = setTimeout(() => commitPropertySnapshot(clipId), PROPERTY_EDIT_DEBOUNCE_MS);
    return;
  }

  // First edit — capture "before" state
  const captured = captureClipSnapshot(clipId);
  if (!captured) return;

  const timer = setTimeout(() => commitPropertySnapshot(clipId), PROPERTY_EDIT_DEBOUNCE_MS);
  propertyEditSnapshots.set(clipId, {
    clipId,
    clipType: captured.clipType,
    trackId: captured.trackId,
    beforeSnapshot: captured.snapshot,
    timer,
    lastEditAt: Date.now(),
    group: useProjectStore.getState().actionHistory.getCurrentGroupId(),
  });
}

/**
 * Commit a property edit: capture "after" state, compare to "before", push undo entry.
 *
 * A property edit that lands on a clip which was *just* created folds into that
 * create entry instead of becoming a second one. Every caller that adds a
 * graphic positions it immediately afterwards — `editor_add_shape` creates the
 * shape and then sets its transform — and recording those separately produced
 * two entries in the same millisecond, which no timestamp comparison can order.
 * That pair is what broke redo: replaying "Edit shape properties" before
 * "Create shape" cannot find the clip, and the failure surfaced as
 * "Nothing to redo" with entries still on the stack. Folding also matches what
 * the edit *is* to the person who made it — one step, undone by one Ctrl+Z.
 */
function commitPropertySnapshot(clipId: string): void {
  const editState = propertyEditSnapshots.get(clipId);
  if (!editState) return;

  clearTimeout(editState.timer);
  propertyEditSnapshots.delete(clipId);

  // Capture "after" state
  const afterCapture = captureClipSnapshot(clipId);
  if (!afterCapture) return;

  // Compare — skip if nothing changed
  const beforeJson = JSON.stringify(editState.beforeSnapshot);
  const afterJson = JSON.stringify(afterCapture.snapshot);
  if (beforeJson === afterJson) return;

  const { clipUndoStack } = useProjectStore.getState();

  // Only the top entry folds: a create, then some unrelated edit, then a
  // property change on the created clip is genuinely three steps.
  //
  // A change of kind never folds either. Folding is for "the clip ended up
  // somewhere other than where it was added", where one undo removing it is
  // right; turning a new shape into an emoji is a second decision, and folding
  // it would make that one Ctrl+Z delete the graphic instead of giving the
  // shape back.
  //
  // Nor does an edit made inside a history group the create is not part of:
  // that is a gesture of its own. Folded, the first trim of a new title made
  // one Ctrl+Z delete the title instead of giving back its length.
  const top = clipUndoStack[clipUndoStack.length - 1];
  if (
    top &&
    top.action === "create" &&
    top.clipId === clipId &&
    top.type === editState.clipType &&
    afterCapture.clipType === editState.clipType &&
    (!editState.group || editState.group === top.groupId)
  ) {
    useProjectStore.setState({
      clipUndoStack: [
        ...clipUndoStack.slice(0, -1),
        // The create entry now carries the clip as it ended up, so redoing the
        // create restores the positioned clip rather than the default one.
        { ...top, clipData: afterCapture.snapshot as ClipHistoryEntry["clipData"] },
      ],
      clipRedoStack: [],
    });
    return;
  }

  // Push to undo stack
  const entry: ClipHistoryEntry = {
    type: editState.clipType,
    action: "property-change",
    clipId,
    trackId: editState.trackId,
    clipData: editState.beforeSnapshot as any, // Used as fallback
    beforeSnapshot: editState.beforeSnapshot,
    afterSnapshot: afterCapture.snapshot,
    timestamp: editState.lastEditAt,
  };
  useProjectStore.setState({
    clipUndoStack: [...clipUndoStack, entry],
    clipRedoStack: [], // Clear redo on new edit
  });
}

/**
 * Rewrite one clip through `mutate`, snapshotting it for undo first.
 *
 * Locates the clip across every track, so callers only need its id. Returns
 * false when no track holds it.
 */
function updateClipInPlace(
  get: () => ProjectState,
  set: (partial: Partial<ProjectState>) => void,
  clipId: string,
  mutate: (clip: Clip) => Clip,
): boolean {
  beginPropertySnapshot(clipId);
  return updateClipInPlaceWithoutHistory(get, set, clipId, mutate);
}

/**
 * As {@link updateClipInPlace}, but records nothing.
 *
 * For callers that record the edit themselves — a named action with a precise
 * inverse, say. Taking the debounced snapshot as well would put the same edit on
 * both undo stacks, and Ctrl+Z would need two presses to get past it.
 */
function updateClipInPlaceWithoutHistory(
  get: () => ProjectState,
  set: (partial: Partial<ProjectState>) => void,
  clipId: string,
  mutate: (clip: Clip) => Clip,
): boolean {
  const { project } = get();

  for (const track of project.timeline.tracks) {
    const clipIndex = track.clips.findIndex((c) => c.id === clipId);
    if (clipIndex === -1) continue;

    const updatedClips = [...track.clips];
    updatedClips[clipIndex] = mutate(track.clips[clipIndex]);

    set({
      project: {
        ...project,
        timeline: {
          ...project.timeline,
          tracks: project.timeline.tracks.map((t) =>
            t.id === track.id ? { ...t, clips: updatedClips } : t,
          ),
        },
        modifiedAt: Date.now(),
      },
    });
    return true;
  }
  return false;
}

/**
 * Rewrite one track through `mutate`. Returns false when the track is missing.
 */
function updateTrackInPlace(
  get: () => ProjectState,
  set: (partial: Partial<ProjectState>) => void,
  trackId: string,
  mutate: (track: Track) => Track,
): boolean {
  const { project } = get();
  if (!project.timeline.tracks.some((t) => t.id === trackId)) return false;

  set({
    project: {
      ...project,
      timeline: {
        ...project.timeline,
        tracks: project.timeline.tracks.map((t) =>
          t.id === trackId ? mutate(t) : t,
        ),
      },
      modifiedAt: Date.now(),
    },
  });
  return true;
}

/**
 * Immediately commit any pending (debounced) property-edit snapshots into the
 * clip undo stack. Used by batch drivers (e.g. the AI director) that mutate text/
 * graphics properties and then want a deterministic, complete undo footprint
 * before the 600ms auto-commit timer fires.
 */
type EngineClipKind = "text" | "shape" | "svg" | "sticker" | "lottie" | "plugin" | "scene3d" | "object3d";

/** The clips the title, graphics and 3D engines hold on one row. */
export function engineClipsOnTrack(trackId: string): Array<{ id: string; kind: EngineClipKind }> {
  const out: Array<{ id: string; kind: EngineClipKind }> = [];
  const take = (kind: EngineClipKind, clips: ReadonlyArray<{ id: string; trackId?: string }>) => {
    for (const c of clips) if (c.trackId === trackId) out.push({ id: c.id, kind });
  };
  try {
    const titleEngine = useEngineStore.getState().getTitleEngine();
    const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
    take("text", titleEngine?.getAllTextClips() ?? []);
    take("shape", graphicsEngine?.getAllShapeClips() ?? []);
    take("svg", graphicsEngine?.getAllSVGClips() ?? []);
    take("sticker", graphicsEngine?.getAllStickerClips() ?? []);
    take("lottie", graphicsEngine?.getAllLottieClips() ?? []);
    take("plugin", graphicsEngine?.getAllPluginClips() ?? []);
    take("scene3d", sceneEngine.getAllSceneClips());
    take("object3d", sceneEngine.getAllObjectClips());
  } catch {
    // Engines not up (headless render, early boot): the row has nothing of theirs.
  }
  return out;
}

export function commitPendingClipHistory(): void {
  for (const clipId of Array.from(propertyEditSnapshots.keys())) {
    commitPropertySnapshot(clipId);
  }
  for (const clipId of Array.from(maskEditSnapshots.keys())) {
    commitMaskSnapshot(clipId);
  }
  for (const clipId of Array.from(speedEditSnapshots.keys())) {
    commitSpeedSnapshot(clipId);
  }
  engineHistory.commitPending();
}

// ── Runtime-engine undo ──────────────────────────────────────────────────────
/**
 * Read a history snapshot back as the type its engine loads.
 *
 * The cast is unavoidable — the recorder is deliberately type-agnostic so one
 * implementation covers five engines with unrelated state shapes — so it is
 * confined here, together with the fallback for a snapshot of "the engine was
 * empty", which arrives as null and must be loaded as empty rather than skipped.
 */
function asEngineSnapshot<T>(snapshot: unknown, empty: T): T {
  return (snapshot ?? empty) as T;
}

// ── Photo projects ───────────────────────────────────────────────────────────
/**
 * The PhotoEngine holds the open photo projects; the store mirrors them so
 * components re-render. Every write goes through here, so the two cannot drift.
 */
type StoreSetter = (partial: Partial<ProjectState>) => void;

function requirePhotoEngine(): PhotoEngine | null {
  const engine =
    useEngineStore.getState().getPhotoEngine() ?? getCorePhotoEngine();
  if (!engine) console.error("PhotoEngine not initialized");
  return engine;
}

function mirrorPhotoProjects(set: StoreSetter, engine: PhotoEngine): void {
  // A fresh Map: Zustand compares by reference, and mutating the old one in
  // place notifies nobody.
  set({
    photoProjects: new Map(engine.getAllProjects().map((p) => [p.id, p])),
  });
}

/** Apply one layer edit, store it on the engine, and mirror it. */
function mutatePhoto(
  set: StoreSetter,
  projectId: string,
  edit: (engine: PhotoEngine, project: PhotoProject) => PhotoProject | null,
): PhotoProject | null {
  const engine = requirePhotoEngine();
  if (!engine) return null;
  const project = engine.getProject(projectId);
  if (!project) {
    console.error(`Photo project ${projectId} not found`);
    return null;
  }
  const edited = edit(engine, project);
  if (!edited) return null;
  engine.setProject(edited);
  mirrorPhotoProjects(set, engine);
  return edited;
}

/**
 * Store a layer's new pixels and record where they went.
 *
 * Fire-and-forget from the actions: the edit is already visible, and the write
 * is what makes it survive a reload. Without the `contentMediaId` write-back the
 * layer would reload empty, which is the failure this whole path exists to stop.
 */
async function commitPhotoLayerPixels(
  set: StoreSetter,
  get: () => ProjectState,
  photoProjectId: string,
  layerId: string | undefined,
  bitmap: ImageBitmap,
): Promise<void> {
  if (!layerId) return;
  const engine = requirePhotoEngine();
  if (!engine) return;
  try {
    const contentMediaId = await persistLayerBitmap(get().project.id, bitmap);
    const project = engine.getProject(photoProjectId);
    if (!project) return;
    engine.setProject(
      engine.setLayerContent(project, layerId, bitmap, contentMediaId),
    );
    mirrorPhotoProjects(set, engine);
  } catch (err) {
    console.warn("[ProjectStore] Could not store layer pixels", err);
  }
}

/**
 * Mirror the engine's photo projects into the store and fetch their pixels.
 *
 * Called after a project loads: `hydrateEnginesFromProject` puts the layer
 * metadata back, and this is the half that needs IndexedDB, which is why it
 * lives here rather than in `engine-project-state`.
 */
function adoptPhotoProjectsFromEngine(): void {
  const engine = requirePhotoEngine();
  if (!engine) return;
  mirrorPhotoProjects(useProjectStore.setState, engine);
  void hydratePhotoPixels();
}

/**
 * Put pixels back on layers that have an id but no bitmap — after a project load
 * or an undo that stepped back to an earlier stroke.
 */
async function hydratePhotoPixels(): Promise<void> {
  const engine = requirePhotoEngine();
  if (!engine) return;
  const missing = unhydratedLayers(engine.getAllProjects());
  if (missing.length === 0) return;

  for (const { projectId, layerId, contentMediaId } of missing) {
    const bitmap =
      cachedLayerBitmap(contentMediaId) ??
      (await loadLayerBitmap(contentMediaId));
    if (!bitmap) continue;
    const project = engine.getProject(projectId);
    if (!project) continue;
    // No id argument: hydration is not an edit, and the pixels are already
    // stored under the id the layer names.
    engine.setProject(engine.setLayerContent(project, layerId, bitmap));
  }
  mirrorPhotoProjects(useProjectStore.setState, engine);
}

/**
 * The engines that keep their state outside the project tree, each snapshot for
 * snapshot with the save path in `collectEngineProjectState` — an engine that
 * persists but has no recorder here is an edit the user cannot undo.
 *
 * Engines are reached through their getters inside the callbacks rather than
 * captured up front, because these are lazily-created singletons and touching
 * them at module load would construct them before a project exists.
 */
const engineHistory = new EngineHistoryRecorder(
  [
    {
      type: "engine:particles",
      capture: () => getParticleEngine().getAllEffects(),
      restore: (snapshot) => {
        getParticleEngine().loadEffects(asEngineSnapshot(snapshot, []));
      },
      subscribe: (onChange) => getParticleEngine().onEffectsChange(onChange),
    },
    {
      type: "engine:backgroundRemoval",
      capture: () => initializeBackgroundRemovalEngine().getAllSettings(),
      restore: (snapshot) => {
        initializeBackgroundRemovalEngine().loadSettings(
          asEngineSnapshot(snapshot, {}),
        );
      },
      subscribe: (onChange) =>
        initializeBackgroundRemovalEngine().onStateChange(onChange),
    },
    {
      type: "engine:adjustmentLayers",
      capture: () => getAdjustmentLayerEngine().getAllLayers(),
      restore: (snapshot) => {
        getAdjustmentLayerEngine().loadLayers(asEngineSnapshot(snapshot, []));
      },
      subscribe: (onChange) => getAdjustmentLayerEngine().onStateChange(onChange),
    },
    {
      type: "engine:nestedSequences",
      capture: () => getNestedSequenceEngine().serializeState(),
      restore: (snapshot) => {
        getNestedSequenceEngine().loadState(
          asEngineSnapshot(snapshot, { compounds: [], instances: [] }),
        );
      },
      subscribe: (onChange) => getNestedSequenceEngine().onStateChange(onChange),
    },
    {
      type: "engine:motionTracking",
      capture: () => getMotionTrackingEngine().serializeState(),
      restore: (snapshot) => {
        getMotionTrackingEngine().loadState(
          asEngineSnapshot(snapshot, { tracks: [], attachments: [] }),
        );
      },
      subscribe: (onChange) => getMotionTrackingEngine().onStateChange(onChange),
    },
    {
      // Layer edits and retouch strokes. The snapshot is JSON, so it names each
      // layer's pixels by their stored id rather than holding an ImageBitmap;
      // `restore` puts the metadata back at once and the pixels follow from the
      // blob store, usually straight out of the in-memory cache.
      type: "engine:photoProjects",
      capture: () => getCorePhotoEngine().serializeState(),
      restore: (snapshot) => {
        const engine = getCorePhotoEngine();
        engine.loadState(asEngineSnapshot(snapshot, []));
        mirrorPhotoProjects(useProjectStore.setState, engine);
        void hydratePhotoPixels();
      },
      subscribe: (onChange) => getCorePhotoEngine().onStateChange(onChange),
    },
    {
      // 3D viewports and the meshes inside them. Both halves live in one engine
      // and are saved as two keys, so they are two recorders over the same
      // change signal — undoing a scene edit must not also revert an object.
      type: "engine:sceneClips",
      capture: () => sceneEngine.getAllSceneClips(),
      restore: (snapshot) => {
        sceneEngine.loadSceneClips(asEngineSnapshot(snapshot, []));
      },
      subscribe: (onChange) => sceneEngine.onStateChange(onChange),
    },
    {
      type: "engine:object3dClips",
      capture: () => sceneEngine.getAllObjectClips(),
      restore: (snapshot) => {
        sceneEngine.loadObjectClips(asEngineSnapshot(snapshot, []));
      },
      subscribe: (onChange) => sceneEngine.onStateChange(onChange),
    },
  ],
  {
    debounceMs: PROPERTY_EDIT_DEBOUNCE_MS,
    push: (entry) => {
      const { clipUndoStack } = useProjectStore.getState();
      useProjectStore.setState({
        clipUndoStack: [...clipUndoStack, entry],
        clipRedoStack: [],
      });
    },
  },
);

/**
 * Subscribe the engine recorders and adopt the current engine state as their
 * baseline. Call after loading a project, once the engines have been hydrated:
 * a load is not an edit, and without the re-baseline the first edit afterwards
 * would undo all the way back to the previously open project's state.
 *
 * Idempotent — `start` only subscribes once.
 */
export function startEngineHistory(): void {
  engineHistory.start();
  engineHistory.resyncAll();
}

/**
 * A project's engine state, loaded as an open loads it; settles once its masks
 * are in. Also how a generation run puts the person's back (holdEditorState).
 */
function loadEngineState(project: Project): Promise<void> {
  const masks = hydrateEnginesFromProject(project);
  // The previous project's layer pixels are keyed by ids this project does
  // not use, so the cache is dead weight from here on.
  clearLayerBitmapCache();
  adoptPhotoProjectsFromEngine();
  // A load is not an edit: re-baseline the engine recorders so the first
  // edit in this project doesn't undo into the previous one's state.
  startEngineHistory();
  return masks;
}

// ── Auto-save wiring ─────────────────────────────────────────────────────────
/** Set once the dirty/settings subscribers exist; see `initializeAutoSave`. */
let autoSaveWired = false;

/**
 * The project as auto-save should see it: store state plus the engine-owned
 * clips and state that live outside `project` but must survive recovery.
 */
function getAutoSaveProject(): Project {
  const { project } = useProjectStore.getState();
  const titleEngine = useEngineStore.getState().getTitleEngine();
  const graphicsEngine = useEngineStore.getState().getGraphicsEngine();

  // A failed generation stays visible in the Assets panel for the rest of the
  // session, but it must not ride into the recovery snapshot: it has no blob and
  // no worker, so persisting it means it returns on every reload forever.
  return {
    ...stripDeadPlaceholders(project),
    textClips: titleEngine?.getAllTextClips() || [],
    shapeClips: graphicsEngine?.getAllShapeClips() || [],
    svgClips: graphicsEngine?.getAllSVGClips() || [],
    stickerClips: graphicsEngine?.getAllStickerClips() || [],
    lottieClips: graphicsEngine?.getAllLottieClips() || [],
    pluginClips: graphicsEngine?.getAllPluginClips() || [],
    ...collectEngineProjectState(),
  };
}

// Now, not when the timer starts: an open marks its project loaded before the
// editor mounts (or on a page that never starts it), and that mark has to hash
// the project as the tick will.
autoSaveManager.attachProject(getAutoSaveProject);

/**
 * Hold what a load replaces besides the store's `project` and the clip engines,
 * and return the call that puts it back, which settles once the masks are in.
 *
 * For a generation run, which borrows the store to load other templates
 * (lib/editor/generation-queue.ts). The run put back only the project, the
 * clip engines and the clip history, so the masks, particles, speed ramps and
 * the rest of what it loaded stayed under the person's project, with the run's
 * undo history, and the next save wrote them into the person's template.
 */
function holdEditorState(): () => Promise<void> {
  // An edit still in its debounce window goes into the history held here.
  commitPendingClipHistory();
  const { actionHistory, actionExecutor } = useProjectStore.getState();
  // As autosave reads it. A copy of the engines' part: they hand back live
  // objects, and a run that starts a new project leaves those loaded.
  const held: Project = {
    ...getAutoSaveProject(),
    ...copyIfCloneable(collectEngineProjectState()),
  };
  return () => {
    // The run's own open windows close onto the run's history, which goes.
    commitPendingClipHistory();
    const masks = loadEngineState(held);
    useProjectStore.setState({
      actionHistory,
      actionExecutor,
      historyVersion: useProjectStore.getState().historyVersion + 1,
    });
    return masks;
  };
}

function copyIfCloneable<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    // Something in it cannot be copied (a canvas): hold it as it is.
    return value;
  }
}

// ── Mask undo ────────────────────────────────────────────────────────────────
// Masks live in the MaskEngine rather than on a clip, so they get their own
// snapshot map: a mask edit and a transform edit on the same clip are separate
// undo entries and must not overwrite each other's "before" state.
interface MaskEditState {
  clipId: string;
  beforeSnapshot: Mask[];
  timer: ReturnType<typeof setTimeout>;
  /** See {@link PropertyEditState.lastEditAt}. */
  lastEditAt: number;
}
const maskEditSnapshots = new Map<string, MaskEditState>();

/**
 * A clip's masks, cloned for history. `revision` is stripped because it is
 * cache bookkeeping — keeping it would make an edit that ends where it started
 * (drag a slider and drag it back) look like a change and push a no-op entry.
 */
function captureMaskSnapshot(clipId: string): Mask[] | null {
  const maskEngine = useEngineStore.getState().maskEngine;
  if (!maskEngine) return null;
  return maskEngine.getMasksForClip(clipId).map((mask) => {
    const { revision: _revision, ...rest } = mask;
    return cloneClipState(rest) as Mask;
  });
}

/** Snapshot a clip's masks before the first edit; debounce the commit. */
function beginMaskSnapshot(clipId: string): void {
  const existing = maskEditSnapshots.get(clipId);
  if (existing) {
    clearTimeout(existing.timer);
    existing.lastEditAt = Date.now();
    existing.timer = setTimeout(
      () => commitMaskSnapshot(clipId),
      PROPERTY_EDIT_DEBOUNCE_MS,
    );
    return;
  }

  const before = captureMaskSnapshot(clipId);
  if (!before) return;

  maskEditSnapshots.set(clipId, {
    clipId,
    beforeSnapshot: before,
    timer: setTimeout(() => commitMaskSnapshot(clipId), PROPERTY_EDIT_DEBOUNCE_MS),
    lastEditAt: Date.now(),
  });
}

function commitMaskSnapshot(clipId: string): void {
  const editState = maskEditSnapshots.get(clipId);
  if (!editState) return;

  clearTimeout(editState.timer);
  maskEditSnapshots.delete(clipId);

  const after = captureMaskSnapshot(clipId);
  if (!after) return;
  if (JSON.stringify(editState.beforeSnapshot) === JSON.stringify(after)) return;

  const { clipUndoStack } = useProjectStore.getState();
  const entry: ClipHistoryEntry = {
    type: "mask",
    action: "property-change",
    clipId,
    trackId: findTrackIdForClip(clipId) ?? "",
    clipData: editState.beforeSnapshot,
    beforeSnapshot: editState.beforeSnapshot,
    afterSnapshot: after,
    timestamp: editState.lastEditAt,
  };
  useProjectStore.setState({
    clipUndoStack: [...clipUndoStack, entry],
    clipRedoStack: [],
  });
}

interface SpeedEditState {
  clipId: string;
  beforeSnapshot: ClipSpeedData | null;
  timer: ReturnType<typeof setTimeout>;
  /** See {@link PropertyEditState.lastEditAt}. */
  lastEditAt: number;
}
const speedEditSnapshots = new Map<string, SpeedEditState>();

/**
 * A clip's speed data, cloned for history, or null if it has none.
 *
 * Null is a real state rather than a missing one: a clip untouched by either
 * speed panel has no entry, and undoing back to that has to remove the entry
 * rather than write a 1x one, or the clip would keep being retimed at 1x forever.
 */
function captureSpeedSnapshot(clipId: string): ClipSpeedData | null {
  const data = getSpeedEngine().getClipSpeedData(clipId);
  return data ? (cloneClipState(data) as ClipSpeedData) : null;
}

/**
 * Set while `setClipSpeed` is writing the engine.
 *
 * That action already takes a clip snapshot covering `speed`/`reversed`/`duration`,
 * and the timeline restore puts them back into the engine too. Letting the engine's
 * own listener fire as well would push a second entry, so one retime would need two
 * Ctrl+Z presses to undo.
 */
let suppressSpeedSnapshot = false;

/** Snapshot a clip's speed data before the first edit; debounce the commit. */
function beginSpeedSnapshot(clipId: string): void {
  if (suppressSpeedSnapshot) return;
  const existing = speedEditSnapshots.get(clipId);
  if (existing) {
    clearTimeout(existing.timer);
    existing.lastEditAt = Date.now();
    existing.timer = setTimeout(
      () => commitSpeedSnapshot(clipId),
      PROPERTY_EDIT_DEBOUNCE_MS,
    );
    return;
  }

  speedEditSnapshots.set(clipId, {
    clipId,
    beforeSnapshot: captureSpeedSnapshot(clipId),
    timer: setTimeout(() => commitSpeedSnapshot(clipId), PROPERTY_EDIT_DEBOUNCE_MS),
    lastEditAt: Date.now(),
  });
}

function commitSpeedSnapshot(clipId: string): void {
  const editState = speedEditSnapshots.get(clipId);
  if (!editState) return;

  clearTimeout(editState.timer);
  speedEditSnapshots.delete(clipId);

  const after = captureSpeedSnapshot(clipId);
  if (JSON.stringify(editState.beforeSnapshot) === JSON.stringify(after)) return;

  const { clipUndoStack } = useProjectStore.getState();
  const entry: ClipHistoryEntry = {
    type: "speed",
    action: "property-change",
    clipId,
    trackId: findTrackIdForClip(clipId) ?? "",
    // `clipData` is only read by the create/delete paths, which speed entries
    // never take; the before state is carried in `beforeSnapshot` like masks'.
    clipData: [],
    beforeSnapshot: editState.beforeSnapshot,
    afterSnapshot: after,
    timestamp: editState.lastEditAt,
  };
  useProjectStore.setState({
    clipUndoStack: [...clipUndoStack, entry],
    clipRedoStack: [],
  });
}

/**
 * Record an edit to a timeline-level list (markers, or the subtitle list as a
 * whole) on the undo stack.
 *
 * Markers and bulk subtitle edits went onto no stack at all: adding a marker,
 * importing an SRT or applying a caption style preset were simply not undoable,
 * and Ctrl+Z afterwards reverted whatever edit came before them instead. They
 * don't fit the per-clip snapshot mechanism because the subject is a list, so they
 * snapshot the list either side of the change.
 *
 * `after` is read from the store rather than passed, so a caller can't record a
 * value that differs from what actually landed.
 */
function pushTimelineListEntry(
  type: "markers" | "subtitles",
  before: readonly unknown[],
): void {
  const state = useProjectStore.getState();
  const after =
    type === "markers"
      ? state.project.timeline.markers
      : state.project.timeline.subtitles;
  // Nothing changed — a no-op edit shouldn't cost the user an undo press.
  if (before === after) return;
  const entry: ClipHistoryEntry = {
    type,
    action: "property-change",
    clipId: TIMELINE_LIST_ID,
    trackId: TIMELINE_LIST_ID,
    clipData: [] as unknown as ClipHistoryEntry["clipData"],
    beforeSnapshot: [...before],
    afterSnapshot: [...after],
    timestamp: Date.now(),
  };
  useProjectStore.setState({
    clipUndoStack: [...state.clipUndoStack, entry],
    clipRedoStack: [],
  });
}

/**
 * A new edit anywhere invalidates the redo future everywhere.
 *
 * Each stack already drops its own redo entries when it records an edit, but
 * neither told the other, so undoing a clip move and then adding a title left the
 * move sitting in {@link ActionHistory}'s redo stack — and Ctrl+Y replayed it,
 * re-applying a move from a timeline that no longer looked the same.
 *
 * Both directions decide by timestamp rather than by "a stack changed", because
 * undo and redo also shuffle entries between the stacks. Only a genuinely new edit
 * is newer than what sits on the other stack's redo top; an entry that redo just
 * moved back is by definition older, which is why
 * {@link shouldRedoClipEntry} picked it.
 */
/**
 * Undo or redo until every edit up to `targetTimestamp` is applied and everything
 * after it is not.
 *
 * Steps go through the store's own undo/redo because they are the only things that
 * know how to apply an inverse action or put an engine-owned clip back, and they
 * already walk the two stacks in the right order.
 *
 * `maxSteps` is a bound, not an expected count: a step that reports success without
 * actually moving the position would otherwise spin forever.
 */
/**
 * The group id of the edit the next undo (or redo) would take, from whichever
 * stack holds it, or null when that edit is ungrouped or there is none.
 */
function nextHistoryGroup(
  get: () => ProjectState,
  direction: "undo" | "redo",
): string | null {
  const { actionHistory, clipUndoStack, clipRedoStack } = get();
  if (direction === "undo") {
    const clipTop = clipUndoStack[clipUndoStack.length - 1];
    const actionTop = actionHistory.peekUndo();
    const entry = shouldUndoClipEntry(clipTop, actionTop) ? clipTop : actionTop;
    return entry?.groupId ?? null;
  }
  const clipTop = clipRedoStack[clipRedoStack.length - 1];
  const actionTop = actionHistory.peekRedo();
  const entry = shouldRedoClipEntry(clipTop, actionTop) ? clipTop : actionTop;
  return entry?.groupId ?? null;
}

async function walkHistoryTo(
  get: () => ProjectState,
  targetTimestamp: number,
  maxSteps: number,
): Promise<ActionResult> {
  const positionNow = () => {
    const { actionHistory, clipUndoStack, clipRedoStack } = get();
    return {
      newestApplied: newestAppliedTimestamp(
        clipUndoStack[clipUndoStack.length - 1],
        actionHistory.peekUndo(),
      ),
      nextRedoable: nextRedoableTimestamp(
        clipRedoStack[clipRedoStack.length - 1],
        actionHistory.peekRedo(),
      ),
    };
  };

  const visited = new Set<string>();
  const key = (p: { newestApplied: number | null; nextRedoable: number | null }) =>
    `${p.newestApplied}:${p.nextRedoable}`;

  for (let step = 0; step <= maxSteps; step++) {
    const position = positionNow();
    const direction = directionToTimestamp(
      targetTimestamp,
      position.newestApplied,
      position.nextRedoable,
    );
    if (direction === "done") return { success: true };

    // A grouped edit undoes and redoes as one step, so a target that falls inside a
    // group's span cannot be reached exactly — walking would undo the group, see it
    // as redoable again, and oscillate. Landing on the group boundary is the nearest
    // state that exists, so stop there rather than spinning.
    visited.add(key(position));
    const result =
      direction === "undo" ? await get().undo() : await get().redo();
    if (!result.success) return result;

    const moved = positionNow();
    if (visited.has(key(moved))) return { success: true };
  }

  return {
    success: false,
    error: {
      code: "INVALID_PARAMS",
      message: "Could not reach the requested history position",
    },
  };
}

function wireHistory(history: ActionHistory): void {
  // A grouped batch (a graphic insert, a presenter, a voiceover) edits engine
  // clips whose snapshots commit on a 600 ms debounce. Commit them before the
  // group closes so the watcher below stamps them with it; otherwise they land
  // afterwards, ungrouped, and one undo takes only the last of them.
  history.onGroupClose(commitPendingClipHistory);

  // Bump historyVersion on any change (push/undo/redo) so components watching it
  // re-render. Every reset path needs this; the crash-recovery path used to skip
  // it, leaving the undo and redo buttons frozen for the rest of the session.
  history.subscribe(() => {
    useProjectStore.setState({
      historyVersion: useProjectStore.getState().historyVersion + 1,
    });
  });

  history.subscribeToPush(() => {
    const { clipRedoStack } = useProjectStore.getState();
    const clipTop = clipRedoStack[clipRedoStack.length - 1];
    if (!clipTop) return;
    const pushed = history.peekUndo();
    if (pushed && pushed.timestamp > clipTop.timestamp) {
      useProjectStore.setState({ clipRedoStack: [] });
    }
  });
}

/**
 * How many clip history entries to keep in memory.
 *
 * Matches {@link ActionHistory}'s default so the two stacks hold a comparable
 * amount of history. The clip stack had no cap: a long agent run recording
 * hundreds of entries, each carrying whole clip or mask-list snapshots, grew
 * without bound. Trimming drops the OLDEST — a cap that refused new entries would
 * make the most recent edit the one you cannot undo.
 */
export const MAX_CLIP_HISTORY_ENTRIES = 1000;

/** What {@link ProjectState.rippleDeleteRange} did, or why it did nothing. */
export type RippleRangeResult =
  | { success: false; error: string; lockedTracks?: string[] }
  | {
      success: true;
      start: number;
      end: number;
      /** Seconds removed. */
      delta: number;
      removed: string[];
      /** `newClipId` is the tail of a video or audio clip cut in two. */
      cut: Array<{ clipId: string; newClipId?: string }>;
      shifted: number;
      captions: { removed: number; trimmed: number; shifted: number };
      markers: { removed: number; shifted: number };
      transitionsRemoved: string[];
      /**
       * Engine-owned clips (text, graphics, Lottie, 3D, adjustment layers,
       * particle effects) that moved or were cut; the MCP op mirrors text and
       * graphics into the save side-band.
       */
      engineUpdated: Array<{
        id: string;
        kind: string;
        startTime: number;
        duration: number;
      }>;
      engineRemoved: Array<{ id: string; kind: string }>;
    };

/**
 * Numbers the tail pieces of clips a ripple cuts in two. Module-wide, so two
 * ripples in the same millisecond (a menu ripple over several clips) cannot
 * give two pieces one id.
 */
let rippleTailCounter = 0;

/**
 * Keep the clip stack in step with {@link ActionHistory}: invalidate its redo
 * future when a clip edit lands, and hold the stack to
 * {@link MAX_CLIP_HISTORY_ENTRIES}.
 */
function watchClipHistory(): void {
  useProjectStore.subscribe(
    (state) => state.clipUndoStack,
    (next, previous) => {
      if (next.length <= previous.length) return;

      const clipTop = next[next.length - 1];
      const { actionHistory } = useProjectStore.getState();

      // An edit that lands while an ActionHistory group is open is part of that
      // gesture: stamp it so undo takes the whole group across both stacks. Done
      // here rather than at each of the two dozen push sites. The replacement
      // keeps the length, so the guard above ends the second notification.
      const openGroup = actionHistory.getCurrentGroupId();
      if (openGroup && clipTop && !clipTop.groupId) {
        useProjectStore.setState({
          clipUndoStack: [...next.slice(0, -1), { ...clipTop, groupId: openGroup }],
        });
      }
      const actionTop = actionHistory.peekRedo();
      if (clipTop && actionTop && clipTop.timestamp > actionTop.timestamp) {
        actionHistory.clearRedo();
      }

      // Trimming shortens the stack, so the guard above ends the second round of
      // notifications rather than letting this recurse.
      if (next.length > MAX_CLIP_HISTORY_ENTRIES) {
        useProjectStore.setState({
          clipUndoStack: next.slice(next.length - MAX_CLIP_HISTORY_ENTRIES),
        });
      }
    },
  );
}

/**
 * Push `clip.effects` back into the effects bridge for every clip.
 *
 * Undo and redo rewrite clips wholesale — a restored snapshot, an `effect/*`
 * inverse — and neither goes through the bridge that preview renders from. Left
 * alone, undoing an effect change reverts the exported video and the saved
 * project while the canvas keeps showing the old chain. Called after any history
 * step rather than per action, since one step can touch several clips.
 */
function syncEffectsBridgeFromProject(): void {
  const bridge = getEffectsBridge();
  if (!bridge.isInitialized()) return;
  const { project } = useProjectStore.getState();
  for (const track of project.timeline.tracks) {
    for (const clip of track.clips) {
      bridge.replaceEffects(clip.id, clip.effects ?? []);
    }
  }
}

/**
 * Same problem as the effects bridge, for transitions: the preview draws the
 * blend from the transition bridge's own map, so an undone or redone
 * `transition/*` action has to be mirrored into it or the canvas keeps showing a
 * transition the project no longer has.
 */
function syncTransitionBridgeFromProject(): void {
  const bridge = getTransitionBridge();
  if (!bridge.isInitialized()) return;
  bridge.syncFromTracks(useProjectStore.getState().project.timeline.tracks);
}

function findTrackIdForClip(clipId: string): string | null {
  const { project } = useProjectStore.getState();
  for (const track of project.timeline.tracks) {
    if (track.clips.some((c) => c.id === clipId)) return track.id;
  }
  return null;
}

/**
 * Point the MaskEngine's edit hook at the undo stack. Idempotent, so it is safe
 * to call on every engine init.
 */
export function attachMaskHistory(maskEngine: MaskEngine): void {
  maskEngine.setEditListener(beginMaskSnapshot);
}

/**
 * Point the SpeedEngine's edit hook at the undo stack.
 *
 * Called once at module load rather than on engine init, because the speed engine
 * is a lazily-created singleton that any panel can reach through
 * `getSpeedEngine()` — there is no init step to hang this off.
 */
getSpeedEngine().setEditListener(beginSpeedSnapshot);

/**
 * The `type` values a graphics-clip snapshot can carry. `emoji` is a sticker
 * flavour, so it appears here but never as a {@link ClipHistoryEntryType}.
 */
const GRAPHIC_SNAPSHOT_TYPES = new Set([
  "shape",
  "svg",
  "sticker",
  "emoji",
  "lottie",
  "plugin",
]);

/** The reasons unappliedStep is given (English, for the result), by their key under libraryText.history.why. */
const UNAPPLIED_WHY_KEYS: Record<string, string> = {
  "Its clip is no longer in this project.": "clipGone",
  "It does not say which track its clip was on.": "noTrack",
  "The part of the editor that holds its clip is not available.": "editorPart",
  "It no longer applies to this project.": "noLongerApplies",
  "Its track is gone, and the step does not say what it was.": "trackGone",
};

/**
 * A clip-stack step that undo or redo cannot apply. It stays where it is, and the
 * person is told: the keyboard and the menus do not read the result. Taking such
 * a step off the stack with nothing put back lost it without a word (a title's
 * delete on 09a052b4, 2026-11-19), and falling through to the action stack undid
 * an older, unrelated edit in its place.
 */
function unappliedStep(
  entry: ClipHistoryEntry,
  direction: "undo" | "redo",
  why: string,
  message?: string,
): ActionResult {
  const what = describeClipHistoryEntry(entry.type, entry.action);
  const whyKey = UNAPPLIED_WHY_KEYS[why];
  toast.error(
    libraryTextText(direction === "undo" ? "history.cantUndo" : "history.cantRedo", {
      // The label stays English for the MCP's history; the toast shows it translated.
      what: translateKnownEnglish("libraryText", "historyLabels", what),
    }),
    `${whyKey ? libraryTextText(`history.why.${whyKey}`) : why} ${libraryTextText("history.stepStays")}`,
    { key: `history-unapplied-${direction}` },
  );
  return {
    success: false,
    error: {
      code: "INVALID_PARAMS",
      message:
        message ??
        `Could not ${direction} "${what}" (clip ${entry.clipId}): ${why} It stays on the ${direction} stack, and nothing was changed.`,
    },
  };
}

/**
 * The cue that shows what `current` (a subtitle snapshot) shows: the same start
 * and end, and the same text when several share those times. Undefined when no
 * single cue does.
 */
function subtitleShowing(
  subtitles: readonly Subtitle[],
  current: unknown,
): string | undefined {
  const want = current as Partial<Subtitle> | null | undefined;
  if (!want || typeof want.startTime !== "number" || typeof want.endTime !== "number") return undefined;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.0015;
  const timed = subtitles.filter(
    (s) => near(s.startTime, want.startTime as number) && near(s.endTime, want.endTime as number),
  );
  const found = timed.length === 1 ? timed : timed.filter((s) => s.text === want.text);
  return found.length === 1 ? found[0].id : undefined;
}

/**
 * Restore a clip to a previous state from a snapshot.
 * Used by undo/redo for property-change entries. `current` is the step's other
 * side, the state that should be on screen now (the after-state for an undo).
 */
function restoreClipFromSnapshot(
  clipId: string,
  clipType: ClipHistoryEntryType,
  snapshot: unknown,
  current?: unknown,
): boolean {
  const snap = snapshot as Record<string, unknown>;

  // Each of these replaces the whole clip rather than a chosen handful of fields.
  // The snapshot is a full clone, so listing fields meant everything unlisted was
  // captured for undo and then not undone: Ctrl+Z after editing text content, moving
  // a keyframe, or restyling a shape appeared to do nothing at all.
  if (clipType === "text") {
    const titleEngine = useEngineStore.getState().getTitleEngine();
    if (!titleEngine) return false;
    return !!titleEngine.replaceTextClip(clipId, snapshot as TextClip);
  }

  if (
    clipType === "shape" ||
    clipType === "svg" ||
    clipType === "sticker" ||
    clipType === "lottie" ||
    clipType === "plugin"
  ) {
    const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
    if (!graphicsEngine) return false;

    // Routed on the SNAPSHOT's kind, not the entry's. An entry records the kind
    // the clip had *before* the edit, so for a type conversion its `afterSnapshot`
    // is a different kind than `entry.type` — and the per-kind `replace*Clip`
    // methods refuse a clip that is no longer in their own map, which would make
    // redoing a conversion silently do nothing.
    if (!GRAPHIC_SNAPSHOT_TYPES.has(snap.type as string)) return false;
    return !!graphicsEngine.replaceGraphicClip(
      clipId,
      snapshot as ShapeClip | SVGClip | StickerClip | LottieClip | PluginClip,
    );
  }

  if (clipType === "timeline") {
    const { project } = useProjectStore.getState();
    let restored: Clip | null = null;

    const newTracks = project.timeline.tracks.map((track) => {
      const clipIndex = track.clips.findIndex((c) => c.id === clipId);
      if (clipIndex === -1) return track;
      const newClips = [...track.clips];
      // The whole snapshot, not just `transform`. The snapshot is a full clone of
      // the clip, and every property action snapshots through here — volume, pan,
      // effects, audio effects, automation, speed, crop. Restoring one field meant
      // all of those were captured for undo and then not undone: Ctrl+Z after
      // muting a clip or adding an EQ appeared to do nothing.
      restored = { ...newClips[clipIndex], ...(snap as Partial<Clip>), id: clipId };
      // The track stays the one holding the clip, as the engines keep a title's:
      // a step back from the saved history can name a track the clip has since
      // left and a save has since dropped.
      newClips[clipIndex] = { ...restored, trackId: track.id };
      return { ...track, clips: newClips };
    });

    if (!restored) return false;

    // Speed also lives in the SpeedEngine, which the video renderers and the audio
    // rate scheduler read in preference to the clip. Leaving it un-restored would
    // undo the clip's stated speed while the picture kept playing at the new one.
    const clip = restored as Clip;
    const speedEngine = getSpeedEngine();
    if (speedEngine.getClipSpeedData(clipId)) {
      speedEngine.setClipSpeed(clipId, clip.speed ?? 1, clip.duration);
      speedEngine.setReverse(clipId, clip.reversed === true, clip.duration);
    }

    // Same reasoning for the effects bridge, which preview renders from: an
    // effect param restored only on the clip would be undone in the export and
    // left standing on the canvas.
    const effectsBridge = getEffectsBridge();
    if (effectsBridge.isInitialized()) {
      effectsBridge.replaceEffects(clipId, clip.effects ?? []);
    }

    const updatedProject = {
      ...project,
      timeline: { ...project.timeline, tracks: newTracks },
      modifiedAt: Date.now(),
    };
    useProjectStore.setState({
      project: {
        ...updatedProject,
        timeline: {
          ...updatedProject.timeline,
          duration: calculateTimelineDuration(updatedProject),
        },
      },
    });
    return true;
  }

  if (clipType === "markers" || clipType === "subtitles") {
    if (!Array.isArray(snapshot)) return false;
    const { project } = useProjectStore.getState();
    const key = clipType === "markers" ? "markers" : "subtitles";
    useProjectStore.setState({
      project: {
        ...project,
        timeline: { ...project.timeline, [key]: snapshot },
        modifiedAt: Date.now(),
      },
    });
    return true;
  }

  if (clipType === "mask") {
    const maskEngine = useEngineStore.getState().maskEngine;
    if (!maskEngine || !Array.isArray(snapshot)) return false;
    maskEngine.replaceMasksForClip(clipId, snapshot as Mask[]);
    // Masks are not part of the project object, so nudge `modifiedAt` to
    // re-render the preview and mark the project dirty for autosave.
    const { project } = useProjectStore.getState();
    useProjectStore.setState({
      project: { ...project, modifiedAt: Date.now() },
    });
    return true;
  }

  // Particles, background removal, adjustment layers, compound clips and motion
  // tracks are engine-owned; each restores its whole serialized state.
  if (engineHistory.owns(clipType)) {
    if (!engineHistory.restore(clipType, snapshot)) return false;
    // None of it lives on the project object, so nudge `modifiedAt` to re-render
    // the preview and mark the project dirty for autosave.
    const { project } = useProjectStore.getState();
    useProjectStore.setState({
      project: { ...project, modifiedAt: Date.now() },
    });
    return true;
  }

  if (clipType === "speed") {
    // A null snapshot is the clip having had no speed data, which has to be
    // restored as absence rather than as 1x — see captureSpeedSnapshot.
    const data = (snapshot ?? null) as ClipSpeedData | null;
    getSpeedEngine().replaceSpeedData(clipId, data);

    // Ramps and freeze frames live only in the engine, so nudge `modifiedAt` to
    // re-render the preview and mark the project dirty for autosave.
    const { project } = useProjectStore.getState();
    useProjectStore.setState({
      project: { ...project, modifiedAt: Date.now() },
    });
    return true;
  }

  if (clipType === "subtitle") {
    const { project } = useProjectStore.getState();
    // Every load mints new subtitle ids (shotstackToOpenReel), so a step back from
    // the saved history names a cue under an id the project no longer has. It is
    // found by what it shows now, the step's other side; with no such cue the step
    // does not apply, rather than being "restored" onto nothing.
    const byId = project.timeline.subtitles.some((s) => s.id === clipId);
    const targetId = byId ? clipId : subtitleShowing(project.timeline.subtitles, current);
    if (!targetId) return false;
    const newSubtitles = project.timeline.subtitles.map((s) =>
      s.id !== targetId
        ? s
        : byId
          ? (snapshot as any)
          : { ...(snapshot as Subtitle), id: targetId, captionGroupId: s.captionGroupId },
    );
    useProjectStore.setState({
      project: {
        ...project,
        timeline: { ...project.timeline, subtitles: newSubtitles },
        modifiedAt: Date.now(),
      },
    });
    return true;
  }

  return false;
}

export const useProjectStore = create<ProjectState>()(
  subscribeWithSelector((set, get) => {
    const actionHistory = new ActionHistory();
    const actionExecutor = new ActionExecutor(actionHistory);
    wireHistory(actionHistory);

    /**
     * Furthest end among the clips the engines own. They live outside
     * `track.clips`, so a title or shape that outlasts the footage is invisible
     * to anything reading the timeline alone.
     */
    const engineContentEnd = (): number => {
      let end = 0;
      const consider = (clips: Array<{ startTime: number; duration: number }>) => {
        for (const clip of clips) {
          const clipEnd = clip.startTime + clip.duration;
          if (clipEnd > end) end = clipEnd;
        }
      };
      try {
        const engines = useEngineStore.getState();
        const titleEngine = engines.getTitleEngine();
        if (titleEngine) consider(titleEngine.getAllTextClips());
        const graphicsEngine = engines.getGraphicsEngine();
        if (graphicsEngine) {
          consider(graphicsEngine.getAllShapeClips());
          consider(graphicsEngine.getAllSVGClips());
          consider(graphicsEngine.getAllStickerClips());
          consider(graphicsEngine.getAllLottieClips());
          consider(graphicsEngine.getAllPluginClips());
        }
      } catch {
        // Engines aren't up yet (headless render, early boot) — the timeline
        // tracks alone are a safe under-estimate.
      }
      return end;
    };

    /**
     * Write a mutated project, re-stretching any background layer to the new
     * content length first.
     *
     * Every timeline edit routes through here rather than calling `set` with the
     * project directly, because a background is only correct relative to the
     * content and MCP edits the same timeline the editor does.
     */
    const commitProject = (project: Project) => {
      const synced = syncBackgroundTrackLength(project, engineContentEnd());
      // Callers rely on a fresh reference to trigger subscribers, and the sync
      // returns the original when it has nothing to change.
      set({ project: synced === project ? { ...project } : synced });
    };

    return {
      // Initial state - create empty project (Requirement 1.1)
      project: createEmptyProject(),
      photoProjects: new Map(),
      actionExecutor,
      actionHistory,
      historyVersion: 0,
      clipUndoStack: [] as ClipHistoryEntry[],
      clipRedoStack: [] as ClipHistoryEntry[],

      setClipUndoStack: (entries: ClipHistoryEntry[]) => {
        set({ clipUndoStack: entries, clipRedoStack: [] });
      },
      isLoading: false,
      error: null,

      // Generation coordination flags
      generationInProgress: false,
      editorInitialized: false,
      editorInitializing: false,
      setGenerationInProgress: (value: boolean) => {
        set({ generationInProgress: value });
      },
      setEditorInitialized: (value: boolean) => {
        set({ editorInitialized: value });
      },
      setEditorInitializing: (value: boolean) => {
        set({ editorInitializing: value });
      },
      holdEditorState,

      clipboard: [] as Clip[],
      copiedEffects: [] as Effect[],

      createNewProject: (
        name?: string,
        settings?: Partial<ProjectSettings>,
      ) => {
        const newHistory = new ActionHistory();
        const newExecutor = new ActionExecutor(newHistory);
        wireHistory(newHistory);
        set({
          project: createEmptyProject(name, settings),
          actionHistory: newHistory,
          actionExecutor: newExecutor,
          historyVersion: 0,
          clipUndoStack: [],
          clipRedoStack: [],
          error: null,
        });
      },

      loadProject: (project: Project) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();

        if (titleEngine && project.textClips) {
          titleEngine.loadTextClips(project.textClips);
        }
        if (graphicsEngine) {
          if (project.shapeClips) {
            graphicsEngine.loadShapeClips(project.shapeClips);
          }
          if (project.svgClips) {
            graphicsEngine.loadSVGClips(project.svgClips);
          }
          if (project.stickerClips) {
            graphicsEngine.loadStickerClips(project.stickerClips);
          }
          if (project.lottieClips) {
            graphicsEngine.loadLottieClips(project.lottieClips);
          }
          if (project.pluginClips) {
            graphicsEngine.loadPluginClips(project.pluginClips);
          }
        }

        void loadEngineState(project);

        const newHistory = new ActionHistory();
        const newExecutor = new ActionExecutor(newHistory);
        wireHistory(newHistory);

        // Fix legacy projects where timeline.duration was never persisted
        const computedDuration = project.timeline.tracks.reduce((max, track) =>
          track.clips.reduce((m, c) => Math.max(m, c.startTime + c.duration), max), 0);
        let fixedProject = computedDuration > 0 && project.timeline.duration === 0
          ? { ...project, timeline: { ...project.timeline, duration: computedDuration } }
          : project;

        // ── Migrate captions tracks ────────────────────────────────────────
        // Convert old text tracks named "Captions" → proper captions type. Not
        // one the importer rebuilt from a saved marker: someone named it.
        const hasCaptionsMigration = fixedProject.timeline.tracks.some(
          (t) => isLegacyCaptionsTrack(t)
        );
        const hasSubtitlesNoCaptionsTrack =
          (fixedProject.timeline.subtitles?.length ?? 0) > 0 &&
          !fixedProject.timeline.tracks.some((t) => t.type === "captions") &&
          !hasCaptionsMigration;

        if (hasCaptionsMigration || hasSubtitlesNoCaptionsTrack) {
          const migratedTracks = fixedProject.timeline.tracks.map((t) =>
            isLegacyCaptionsTrack(t)
              ? { ...t, type: "captions" as const }
              : t
          );
          // If subtitles exist but still no captions track, add one
          const needsNewTrack =
            (fixedProject.timeline.subtitles?.length ?? 0) > 0 &&
            !migratedTracks.some((t) => t.type === "captions");
          if (needsNewTrack) {
            migratedTracks.push({
              id: `track-captions-${Date.now()}`,
              type: "captions",
              name: "Captions 1",
              clips: [],
              transitions: [],
              locked: false,
              hidden: false,
              muted: false,
              solo: false,
            });
          }
          fixedProject = {
            ...fixedProject,
            timeline: { ...fixedProject.timeline, tracks: migratedTracks },
          };
          console.log("[ProjectStore] Migrated captions track(s):", migratedTracks.filter((t) => t.type === "captions").length);
        }

        // Snapshots written before dead placeholders were stripped at save time
        // can still carry a failed generation. Clear it on the way in so it does
        // not outlive one more session.
        const stale = deadPlaceholderIds(fixedProject);
        if (stale.length > 0) {
          console.log("[ProjectStore] Dropped failed generation placeholder(s):", stale);
          fixedProject = stripDeadPlaceholders(fixedProject);
        }

        set({
          project: fixedProject,
          actionHistory: newHistory,
          actionExecutor: newExecutor,
          historyVersion: 0,
          clipUndoStack: [],
          clipRedoStack: [],
          error: null,
        });

        // Auto-create an initial snapshot so users have a baseline to compare against
        newHistory.createSnapshot("Template Loaded");
        console.log("[ProjectStore] loadProject complete — initial snapshot created, tracks:", fixedProject.timeline.tracks.length, "clips:", fixedProject.timeline.tracks.reduce((n, t) => n + t.clips.length, 0));

        // Auto-restore placeholder assets from saved FileSystemFileHandles (same machine)
        const placeholders = fixedProject.mediaLibrary.items.filter(
          (item) => item.isPlaceholder && item.sourceFile,
        );
        if (placeholders.length > 0 && "FileSystemFileHandle" in window) {
          (async () => {
            let restored = 0;
            const stillMissing: typeof placeholders = [];

            // Tier 1: try individual file handles (follow file across folder moves)
            for (const item of placeholders) {
              if (!item.sourceFile) continue;
              try {
                const handle = await loadFileHandle(item.sourceFile.name, item.sourceFile.size);
                if (!handle) { stillMissing.push(item); continue; }
                const file = await handle.getFile();
                await get().replaceMediaAsset(item.id, file, item.sourceFile.folder, {
                  relink: true,
                });
                restored++;
              } catch {
                stillMissing.push(item); // stale handle
              }
            }

            // Tier 2: scan the stored relink folder for files not found via handle
            if (stillMissing.length > 0) {
              try {
                const dirInfo = await loadDirectoryHandle(fixedProject.id);
                if (dirInfo) {
                  const fileMap = new Map<string, { file: File; folder: string }>();
                  const entries = (dirInfo.handle as unknown as { entries: () => AsyncIterableIterator<[string, FileSystemHandle]> }).entries();
                  for await (const [, fh] of entries) {
                    if ((fh as FileSystemHandle).kind === "file") {
                      const f = await (fh as FileSystemFileHandle).getFile();
                      fileMap.set(`${f.name.toLowerCase()}:${f.size}`, { file: f, folder: dirInfo.folderName });
                    }
                  }
                  for (const item of stillMissing) {
                    if (!item.sourceFile) continue;
                    const entry = fileMap.get(`${item.sourceFile.name.toLowerCase()}:${item.sourceFile.size}`);
                    if (entry) {
                      try {
                        await get().replaceMediaAsset(item.id, entry.file, entry.folder, {
                          relink: true,
                        });
                        restored++;
                      } catch { /* skip */ }
                    }
                  }
                }
              } catch { /* dir handle stale or unavailable */ }
            }

            if (restored > 0) {
              console.info(`[ProjectStore] Auto-restored ${restored} asset(s) from file handles`);
            }
          })();
        }

        // Loading resets both history stacks, so any stored blob the library no
        // longer lists just became unreachable — most often a blob an undone
        // import kept alive for redo. Collect it now rather than leaving the
        // user's disk to accumulate cancelled imports.
        void get().sweepOrphanMediaBlobs();
      },

      /**
       * Delete IndexedDB media blobs for this project that neither the library
       * nor the history stacks can reach. Returns what it removed.
       *
       * `dryRun` reports without deleting — the same computation, so a dry run
       * tells you exactly what the real run would do.
       */
      sweepOrphanMediaBlobs: async (dryRun = false) => {
        const { project, actionHistory, clipUndoStack, clipRedoStack } = get();
        if (!project?.id) return { orphanIds: [], orphanBytes: 0, examined: 0 };
        try {
          const records = await loadProjectMedia(project.id);
          // Both directions of both stacks: an entry's inverse is what redo would
          // replay, and that is exactly the blob an undone import still needs.
          const reachable = [
            ...actionHistory.getHistoryEntries(),
            ...actionHistory.getRedoEntries(),
          ].flatMap((entry) =>
            entry.inverseAction ? [entry.action, entry.inverseAction] : [entry.action],
          );
          // Photo layer pixels are stored as blobs but are not library items,
          // so without naming them here the sweep would delete the layers of
          // every open photo project.
          const liveMediaIds = [
            ...project.mediaLibrary.items.map((i) => i.id),
            // A template saved on this device names its blobs by `local://`
            // src; after a reload those blobs carry different item ids.
            ...localMediaIdsIn(project.mediaLibrary.items),
            ...(requirePhotoEngine()?.contentMediaIds() ?? []),
          ];
          const recoverableMediaIds = [
            ...collectRecoverableMediaIds(reachable),
            // A retouch undo restores the pixels from before the stroke, and
            // only the snapshot still names them.
            ...photoContentIdsIn([...clipUndoStack, ...clipRedoStack]),
          ];
          let plan = planOrphanSweep({ liveMediaIds, recoverableMediaIds, records });
          if (plan.orphanIds.length === 0) return plan;
          // A blob no library item here lists may still be a file under Sources →
          // This computer, or a clip of another project saved on this device.
          const kept = await blobsKeptOnThisComputer(project.id);
          if (!kept) {
            console.warn("[ProjectStore] orphan sweep skipped: the files on This computer or the projects on this device could not be read, and some may need these blobs");
            return { orphanIds: [], orphanBytes: 0, examined: plan.examined };
          }
          if (kept.size > 0) {
            plan = planOrphanSweep({ liveMediaIds: [...liveMediaIds, ...kept], recoverableMediaIds, records });
            if (plan.orphanIds.length === 0) return plan;
          }
          console.info(
            `[ProjectStore] ${dryRun ? "Would free" : "Freeing"} ${(plan.orphanBytes / 1e6).toFixed(1)} MB from ${plan.orphanIds.length} unreachable media blob(s) of ${plan.examined}`,
          );
          if (!dryRun) {
            await Promise.all(
              plan.orphanIds.map((id) =>
                deleteMediaBlob(id).catch((err) =>
                  console.warn("[ProjectStore] orphan sweep failed for", id, err),
                ),
              ),
            );
          }
          return plan;
        } catch (err) {
          // A sweep is housekeeping: never let it break loading a project.
          console.warn("[ProjectStore] orphan sweep skipped:", err);
          return { orphanIds: [], orphanBytes: 0, examined: 0 };
        }
      },

      // Rename project
      renameProject: async (name: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "project/rename",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { name },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      // Update project settings
      updateSettings: async (settings: Partial<ProjectSettings>) => {
        const { project, actionExecutor } = get();
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        
        const oldWidth = project.settings.width;
        const oldHeight = project.settings.height;

        const action: Action = {
          type: "project/updateSettings",
          id: uuidv4(),
          timestamp: Date.now(),
          params: settings,
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          const newWidth = settings.width ?? oldWidth;
          const newHeight = settings.height ?? oldHeight;
          
          const {
            responsiveResize,
            rescaleTextClips,
            rescaleGraphicClips,
            uniformScaleFactor,
            isUsableCanvasSize,
          } = await import("../utils/responsive-resize");

          const dimsChanged = newWidth !== oldWidth || newHeight !== oldHeight;
          const dimsUsable =
            isUsableCanvasSize(oldWidth, oldHeight) && isUsableCanvasSize(newWidth, newHeight);

          if (dimsChanged && dimsUsable) {
            const resizeResult = responsiveResize(oldWidth, oldHeight, newWidth, newHeight, project);
            (project.timeline as any).tracks = resizeResult.clips;
            (project.timeline as any).subtitles = resizeResult.subtitles;

            const uniformScale = uniformScaleFactor(newWidth / oldWidth, newHeight / oldHeight);

            if (project.textClips) {
              (project as any).textClips = rescaleTextClips(project.textClips, uniformScale);
            }
            if (project.shapeClips) {
              (project as any).shapeClips = rescaleGraphicClips(project.shapeClips, uniformScale);
            }
            if (project.svgClips) {
              (project as any).svgClips = rescaleGraphicClips(project.svgClips, uniformScale);
            }
            if (project.stickerClips) {
              (project as any).stickerClips = rescaleGraphicClips(project.stickerClips, uniformScale);
            }
            if (project.lottieClips) {
              (project as any).lottieClips = rescaleGraphicClips(project.lottieClips, uniformScale);
            }
            if (project.pluginClips) {
              (project as any).pluginClips = rescaleGraphicClips(project.pluginClips, uniformScale);
            }

            // The preview and save both read overlay transforms from the engines,
            // not from `project`, so every rescaled collection has to be pushed
            // back or the resize is invisible and can be saved pre-resize.
            const titleEngine = useEngineStore.getState().getTitleEngine();
            if (titleEngine && project.textClips) {
              titleEngine.loadTextClips(project.textClips);
            }
            if (graphicsEngine) {
              if (project.shapeClips) {
                graphicsEngine.loadShapeClips(project.shapeClips);
              }
              if (project.svgClips) {
                graphicsEngine.loadSVGClips(project.svgClips);
              }
              if (project.stickerClips) {
                graphicsEngine.loadStickerClips(project.stickerClips);
              }
              if (project.lottieClips) {
                graphicsEngine.loadLottieClips(project.lottieClips);
              }
              if (project.pluginClips) {
                graphicsEngine.loadPluginClips(project.pluginClips);
              }
            }

            // Mask paths are normalized, so the raster has to follow the canvas
            // or masks stretch. Resizing also drops the cached alpha.
            useEngineStore.getState().maskEngine?.resize(newWidth, newHeight);

            set({ project: { ...project } });
          } else {
            set({ project: { ...project } });
          }
        }
        return result;
      },

      // Media library actions
      importMedia: async (file: File, opts?: ImportMediaOptions) => {
        const { project } = get();
        // A file this browser already keeps is filed under its own id and src,
        // and its bytes are not written again (ImportMediaOptions).
        const itemId = opts?.id || uuidv4();
        const keptAs = opts?.originalUrl ? { originalUrl: opts.originalUrl } : {};
        const writeBytes = opts?.stored !== true;

        try {
          // Checked before decoding: the blob write comes last, so without this a
          // full disk meant a long decode, a library entry that looks fine, and a
          // media file that is simply absent after the next reload.
          const room = writeBytes
            ? checkHeadroom({
                requiredBytes: file.size,
                headroom: await readDiskHeadroom(),
                operation: `import ${file.name}`,
              })
            : { ok: true as const, message: "" };
          if (!room.ok) {
            return {
              success: false,
              error: {
                code: "STORAGE_FULL" as const,
                message: room.message,
                suggestion:
                  "Free up disk space, or delete unused projects and media from this editor, then import again.",
              },
            };
          }

          // 3D models never reach the demuxer: it would fail to decode them and
          // report a broken import. They are stored as bytes and read by the
          // scene renderer, which is the only thing that knows what they are.
          if (MODEL_FILE_PATTERN.test(file.name)) {
            const modelItem: MediaItem = {
              id: itemId,
              ...keptAs,
              name: file.name,
              type: "model",
              fileHandle: null,
              blob: file,
              metadata: {
                duration: 0,
                width: 0,
                height: 0,
                frameRate: 0,
                codec: file.name.split(".").pop()?.toLowerCase() ?? "glb",
                sampleRate: 0,
                channels: 0,
                fileSize: file.size,
              },
              thumbnailUrl: null,
              waveformData: null,
              sourceFile: {
                name: file.name,
                size: file.size,
                lastModified: file.lastModified,
              },
            };

            const projectWithModel = {
              ...project,
              mediaLibrary: {
                ...project.mediaLibrary,
                items: [...project.mediaLibrary.items, modelItem],
              },
              modifiedAt: Date.now(),
            };
            set({ project: projectWithModel });

            if (writeBytes) {
              try {
                await saveMediaBlob(
                  projectWithModel.id,
                  modelItem.id,
                  file,
                  modelItem.metadata,
                );
              } catch (err) {
                console.error("[ProjectStore] Failed to persist model blob:", err);
              }
            }

            get().actionHistory.push(
              {
                type: "media/import",
                id: uuidv4(),
                timestamp: Date.now(),
                params: { mediaItem: modelItem },
              },
              {
                type: "media/delete",
                id: uuidv4(),
                timestamp: Date.now(),
                params: { mediaId: modelItem.id },
              },
            );

            return { success: true, actionId: modelItem.id };
          }

          const mediaBridge = getMediaBridge();
          if (!mediaBridge.isInitialized()) {
            await initializeMediaBridge();
          }

          const isLargeFile = file.size > 50 * 1024 * 1024;
          const importResult = await mediaBridge.importFile(file, true, isLargeFile);

          if (!importResult.success || !importResult.media) {
            return {
              success: false,
              error: {
                code: "DECODE_ERROR" as const,
                message: importResult.error || "Failed to import media",
              },
            };
          }

          // Create a MediaItem from the processed media
          const processedMedia = importResult.media;

          // Get thumbnail URL from the first thumbnail if available
          // Also collect all thumbnails for filmstrip display
          let thumbnailUrl: string | null = null;
          const filmstripThumbnails: { timestamp: number; url: string }[] = [];

          if (
            processedMedia.thumbnails &&
            processedMedia.thumbnails.length > 0
          ) {
            // Process all thumbnails for filmstrip display
            for (const thumb of processedMedia.thumbnails) {
              let thumbUrl: string | null = null;

              // Check if dataUrl already exists
              if (thumb.dataUrl) {
                thumbUrl = thumb.dataUrl;
              } else if (thumb.canvas) {
                // Convert canvas to dataUrl
                try {
                  if (thumb.canvas instanceof OffscreenCanvas) {
                    const blob = await thumb.canvas.convertToBlob({
                      type: "image/jpeg",
                      quality: 0.7,
                    });
                    thumbUrl = URL.createObjectURL(blob);
                  } else if (thumb.canvas instanceof HTMLCanvasElement) {
                    thumbUrl = thumb.canvas.toDataURL("image/jpeg", 0.7);
                  }
                } catch (e) {
                  console.warn("Failed to convert thumbnail canvas to URL:", e);
                }
              }

              if (thumbUrl) {
                filmstripThumbnails.push({
                  timestamp: thumb.timestamp,
                  url: thumbUrl,
                });
              }
            }

            // Use first thumbnail as the main thumbnail
            if (filmstripThumbnails.length > 0) {
              thumbnailUrl = filmstripThumbnails[0].url;
            }
          }

          // Determine media type - check file MIME type first for images
          let mediaType: "video" | "audio" | "image";
          if (file.type.startsWith("image/")) {
            mediaType = "image";
          } else if (processedMedia.metadata.hasVideo) {
            mediaType = "video";
          } else if (processedMedia.metadata.hasAudio) {
            mediaType = "audio";
          } else {
            mediaType = "image";
          }

          const newMediaItem: MediaItem = {
            id: itemId,
            ...keptAs,
            name: file.name,
            type: mediaType,
            fileHandle: null,
            blob: file,
            metadata: {
              // Images have no inherent duration (like graphics), duration is set on the clip
              duration: processedMedia.metadata.duration || 0,
              width: processedMedia.metadata.width || 0,
              height: processedMedia.metadata.height || 0,
              frameRate: processedMedia.metadata.frameRate || 0,
              codec: processedMedia.metadata.codec || "",
              sampleRate: processedMedia.metadata.sampleRate || 0,
              channels: processedMedia.metadata.channels || 0,
              fileSize: file.size,
            },
            thumbnailUrl,
            waveformData: processedMedia.waveformData?.peaks || null,
            filmstripThumbnails:
              filmstripThumbnails.length > 0 ? filmstripThumbnails : undefined,
            sourceFile: { name: file.name, size: file.size, lastModified: file.lastModified },
          };

          const updatedProject = {
            ...project,
            mediaLibrary: {
              ...project.mediaLibrary,
              items: [...project.mediaLibrary.items, newMediaItem],
            },
            modifiedAt: Date.now(),
          };

          set({ project: updatedProject });

          // The preflight above catches the common case, but a parallel import or
          // another tab can still consume the last of the quota between the check
          // and the write. The import stays — the media is decoded and usable this
          // session — but the user is told, because the difference only shows up
          // after a reload, when the file is gone and there is nothing to explain
          // it. A relink from the recorded sourceFile recovers it.
          const warnings: string[] = [];
          try {
            if (writeBytes) {
              await saveMediaBlob(
                updatedProject.id,
                newMediaItem.id,
                file,
                newMediaItem.metadata,
              );
            }
          } catch (err) {
            console.error("[ProjectStore] Failed to persist media blob:", err);
            warnings.push(
              (err as { code?: string })?.code === "QUOTA_EXCEEDED"
                ? `${file.name} is usable now but could not be saved to this browser — storage is full, so you will be asked to relink it after a reload. Free up disk space to keep it.`
                : `${file.name} is usable now but could not be saved to this browser, so you may be asked to relink it after a reload.`,
            );
          }

          // Record the finished item rather than the raw file so that redo puts back
          // this same id: the timeline's clips reference it, and the blob saved above
          // is keyed on it. Undo removes the library entry and leaves the stored blob
          // alone, which is what makes redo free.
          get().actionHistory.push(
            {
              type: "media/import",
              id: uuidv4(),
              timestamp: Date.now(),
              params: { mediaItem: newMediaItem },
            },
            {
              type: "media/delete",
              id: uuidv4(),
              timestamp: Date.now(),
              params: { mediaId: newMediaItem.id },
            },
          );

          if (isLargeFile && !thumbnailUrl) {
            setTimeout(async () => {
              try {
                const thumbs = await mediaBridge.generateThumbnailsForMedia(
                  file,
                  mediaType,
                );
                if (thumbs.length > 0) {
                  const currentProject = get().project;
                  const mediaIndex = currentProject.mediaLibrary.items.findIndex(
                    (m) => m.id === newMediaItem.id,
                  );
                  if (mediaIndex !== -1) {
                    const updatedItems = [...currentProject.mediaLibrary.items];
                    updatedItems[mediaIndex] = {
                      ...updatedItems[mediaIndex],
                      thumbnailUrl: thumbs[0].dataUrl,
                      filmstripThumbnails: thumbs.map((t) => ({
                        timestamp: t.timestamp,
                        url: t.dataUrl,
                      })),
                    };
                    set({
                      project: {
                        ...currentProject,
                        mediaLibrary: {
                          ...currentProject.mediaLibrary,
                          items: updatedItems,
                        },
                      },
                    });
                  }
                }
              } catch {
                // Background thumbnail generation is best-effort
              }
            }, 100);
          }

          return {
            success: true,
            actionId: newMediaItem.id,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        } catch (error) {
          const storageError = error as { code?: string };
          if (storageError?.code === "QUOTA_EXCEEDED") {
            return {
              success: false,
              error: {
                code: "STORAGE_FULL" as const,
                message:
                  error instanceof Error
                    ? error.message
                    : "Out of browser storage space.",
                suggestion:
                  "Free up disk space, or delete unused projects and media from this editor, then import again.",
              },
            };
          }
          return {
            success: false,
            error: {
              code: "DECODE_ERROR" as const,
              message:
                error instanceof Error ? error.message : "Unknown import error",
            },
          };
        }
      },

      deleteMedia: async (mediaId: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "media/delete",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { mediaId },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project } });
          // A file under This computer made of this blob, or another project
          // saved on this device, still needs it; the item leaves only the library.
          blobsKeptOnThisComputer(project.id)
            .then((kept) => (kept === null || kept.has(mediaId) ? undefined : deleteMediaBlob(mediaId)))
            .catch((err) =>
              console.warn("[ProjectStore] Failed to delete media blob:", err),
            );
        }
        return result;
      },

      replaceMediaAsset: async (
        mediaId: string,
        file: File,
        sourceFolder?: string,
        options?: ReplaceMediaAssetOptions,
      ) => {
        const { project } = get();
        const previous = project.mediaLibrary.items.find((m) => m.id === mediaId);
        const sameAsset = options?.relink === true;
        const inheritedLineage =
          options?.sourceLineage ?? (sameAsset ? previous?.sourceLineage : undefined);

        try {
          const mediaBridge = getMediaBridge();
          if (!mediaBridge.isInitialized()) {
            await initializeMediaBridge();
          }

          const importResult = await mediaBridge.importFile(file, true);

          if (!importResult.success || !importResult.media) {
            return {
              success: false,
              error: {
                code: "DECODE_ERROR" as const,
                message: importResult.error || "Failed to import media",
              },
            };
          }

          const processedMedia = importResult.media;

          let thumbnailUrl: string | null = null;
          const filmstripThumbnails: { timestamp: number; url: string }[] = [];

          if (
            processedMedia.thumbnails &&
            processedMedia.thumbnails.length > 0
          ) {
            for (const thumb of processedMedia.thumbnails) {
              let thumbUrl: string | null = null;

              if (thumb.dataUrl) {
                thumbUrl = thumb.dataUrl;
              } else if (thumb.canvas) {
                try {
                  if (thumb.canvas instanceof OffscreenCanvas) {
                    const blob = await thumb.canvas.convertToBlob({
                      type: "image/jpeg",
                      quality: 0.7,
                    });
                    thumbUrl = URL.createObjectURL(blob);
                  } else if (thumb.canvas instanceof HTMLCanvasElement) {
                    thumbUrl = thumb.canvas.toDataURL("image/jpeg", 0.7);
                  }
                } catch (e) {
                  console.warn("Failed to convert thumbnail canvas to URL:", e);
                }
              }

              if (thumbUrl) {
                filmstripThumbnails.push({
                  timestamp: thumb.timestamp,
                  url: thumbUrl,
                });
              }
            }

            if (filmstripThumbnails.length > 0) {
              thumbnailUrl = filmstripThumbnails[0].url;
            }
          }

          const updatedItem: MediaItem = {
            id: mediaId,
            name: file.name,
            type: processedMedia.metadata.hasVideo
              ? "video"
              : processedMedia.metadata.hasAudio
                ? "audio"
                : "image",
            fileHandle: null,
            blob: file,
            metadata: {
              duration: processedMedia.metadata.duration || 0,
              width: processedMedia.metadata.width || 0,
              height: processedMedia.metadata.height || 0,
              frameRate: processedMedia.metadata.frameRate || 0,
              codec: processedMedia.metadata.codec || "",
              sampleRate: processedMedia.metadata.sampleRate || 0,
              channels: processedMedia.metadata.channels || 0,
              fileSize: file.size,
            },
            thumbnailUrl,
            waveformData: processedMedia.waveformData?.peaks || null,
            filmstripThumbnails:
              filmstripThumbnails.length > 0 ? filmstripThumbnails : undefined,
            isPlaceholder: false,
            sourceFile: { name: file.name, size: file.size, lastModified: file.lastModified, folder: sourceFolder },
            // Identity, not pixels — so it survives a re-probe of the same
            // asset and must not survive a swap to different footage. Export
            // prepare states its lineage outright; a relink says "same asset,
            // new bytes" and inherits. A user picking an arbitrary file in
            // Replace gets neither: inherited lineage would point at a parent
            // that is not this footage, and the export scan would trust it and
            // skip an upscale the new footage needs.
            ...(inheritedLineage ? { sourceLineage: inheritedLineage } : {}),
            ...(options?.originalUrl ?? (sameAsset ? previous?.originalUrl : undefined)
              ? { originalUrl: options?.originalUrl ?? previous?.originalUrl }
              : {}),
            ...(sameAsset && previous?.alphaPacking
              ? { alphaPacking: previous.alphaPacking }
              : {}),
          };

          const existingIndex = project.mediaLibrary.items.findIndex((item) => item.id === mediaId);
          const updatedItems = existingIndex !== -1
            ? project.mediaLibrary.items.map((item) => item.id === mediaId ? updatedItem : item)
            : [...project.mediaLibrary.items, updatedItem];

          set({
            project: {
              ...project,
              mediaLibrary: {
                items: updatedItems,
              },
              modifiedAt: Date.now(),
            },
          });

          // Different bytes under the same media id: store them, or the blob
          // saved for this id stays the old file and a reload of a local or
          // guest project brings the old picture back. A relink is the same
          // asset, whose stored blob is already right.
          if (!sameAsset) {
            try {
              await saveMediaBlob(project.id, mediaId, file, updatedItem.metadata);
            } catch (err) {
              console.warn("[ProjectStore] Failed to persist replaced blob:", err);
            }
          }

          return {
            success: true,
            actionId: uuidv4(),
          };
        } catch (error) {
          return {
            success: false,
            error: {
              code: "DECODE_ERROR" as const,
              message:
                error instanceof Error ? error.message : "Unknown import error",
            },
          };
        }
      },

      renameMedia: async (mediaId: string, name: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "media/rename",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { mediaId, name },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      getMediaItem: (mediaId: string) => {
        const { project } = get();
        return project.mediaLibrary.items.find((item) => item.id === mediaId);
      },

      retargetClipMedia: (
        clipId: string,
        mediaId: string,
        inPoint: number,
        outPoint: number,
      ) => {
        const { project } = get();
        if (!project.mediaLibrary.items.some((m) => m.id === mediaId)) {
          return false;
        }
        let found = false;
        const tracks = project.timeline.tracks.map((track) => {
          if (!track.clips.some((c) => c.id === clipId)) return track;
          found = true;
          return {
            ...track,
            clips: track.clips.map((clip) => {
              if (clip.id !== clipId) return clip;
              const nextIn = Math.max(0, inPoint);
              const nextOut = Math.max(nextIn, outPoint);
              return {
                ...clip,
                mediaId,
                inPoint: nextIn,
                outPoint: nextOut,
                // `duration` is timeline length after speed; the source window
                // changed but the clip must not jump or restretch.
                duration: clip.duration,
              };
            }),
          };
        });
        if (!found) return false;
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks },
            modifiedAt: Date.now(),
          },
        });
        return true;
      },

      setMediaSourceLineage: (mediaId: string, lineage: SourceLineage | null) => {
        const { project } = get();
        let found = false;
        const items = project.mediaLibrary.items.map((item) => {
          if (item.id !== mediaId) return item;
          found = true;
          if (!lineage) {
            const { sourceLineage: _dropped, ...rest } = item;
            return rest as MediaItem;
          }
          return { ...item, sourceLineage: lineage };
        });
        if (!found) return;
        set({
          project: {
            ...project,
            mediaLibrary: { ...project.mediaLibrary, items },
            modifiedAt: Date.now(),
          },
        });
      },

      planExtendTrim: (clipId: string, inPoint: number, outPoint: number) => {
        const local: ExtendTrimPlan = { kind: "local", inPoint, outPoint };
        const { project } = get();
        const clip = project.timeline.tracks
          .flatMap((t) => t.clips)
          .find((c) => c.id === clipId);
        if (!clip) return local;
        const media = project.mediaLibrary.items.find(
          (m) => m.id === clip.mediaId,
        );
        const lineage = media?.sourceLineage;
        if (!lineage) return local;
        if (!trimEscapesLineage(lineage, inPoint, outPoint)) return local;

        const parent = project.mediaLibrary.items.find(
          (m) => m.id === lineage.parentMediaId,
        );
        const window = parentWindowForTrim(
          lineage,
          inPoint,
          outPoint,
          parent?.metadata.duration ?? 0,
        );
        return {
          kind: "rematerialize",
          parentMediaId: lineage.parentMediaId,
          ...window,
        };
      },

      addMediaItem: (item: MediaItem) => {
        const { project } = get();
        const exists = project.mediaLibrary.items.some((m) => m.id === item.id);
        set({
          project: {
            ...project,
            mediaLibrary: {
              ...project.mediaLibrary,
              items: exists
                ? project.mediaLibrary.items.map((m) =>
                    m.id === item.id ? item : m,
                  )
                : [...project.mediaLibrary.items, item],
            },
            modifiedAt: Date.now(),
          },
        });
      },

      addPlaceholderMedia: (item: MediaItem) => {
        const { project } = get();
        set({
          project: {
            ...project,
            mediaLibrary: {
              ...project.mediaLibrary,
              items: [...project.mediaLibrary.items, item],
            },
            modifiedAt: Date.now(),
          },
        });
      },

      setGeneratedItemState: (
        mediaId: string,
        isPending: boolean,
        generationError: boolean,
      ) => {
        const { project } = get();
        const updatedItems = project.mediaLibrary.items.map((item) =>
          item.id === mediaId ? { ...item, isPending, generationError } : item,
        );
        set({
          project: {
            ...project,
            mediaLibrary: { ...project.mediaLibrary, items: updatedItems },
            modifiedAt: Date.now(),
          },
        });
      },

      replacePlaceholderMedia: async (mediaId: string, blob: Blob, name: string) => {
        const { project } = get();
        if (!project) return;

        const mime = blob.type || (name.match(/\.webm$/i) ? "video/webm" : name.match(/\.(mp4|mov)$/i) ? "video/mp4" : name.match(/\.(wav|mp3|m4a|ogg)$/i) ? "audio/wav" : "image/png");
        const isVideo = mime.startsWith("video/");
        const isAudio = mime.startsWith("audio/");
        const mediaType: MediaItem["type"] = isVideo ? "video" : isAudio ? "audio" : "image";

        let thumbnailUrl: string | null = null;
        let width = 0;
        let height = 0;
        let duration = 0;
        let frameRate = 0;

        if (blob.size > 0 && mime.startsWith("image/")) {
          try {
            const bitmap = await createImageBitmap(blob);
            width = bitmap.width;
            height = bitmap.height;

            const THUMB_SIZE = 320;
            const scale = Math.min(THUMB_SIZE / bitmap.width, THUMB_SIZE / bitmap.height, 1);
            const tw = Math.round(bitmap.width * scale);
            const th = Math.round(bitmap.height * scale);

            const canvas = new OffscreenCanvas(tw, th);
            const ctx = canvas.getContext("2d")!;
            ctx.drawImage(bitmap, 0, 0, tw, th);
            bitmap.close();

            const thumbBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.75 });
            thumbnailUrl = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result as string);
              reader.onerror = () => reject(reader.error);
              reader.readAsDataURL(thumbBlob);
            });
          } catch (thumbErr) {
            console.warn("[ProjectStore] Placeholder image thumbnail failed:", thumbErr);
          }
        } else if (blob.size > 0 && isVideo) {
          try {
            const { videoBlobThumbnail } = await import("../services/browser-ai/mux-frames");
            const meta = await videoBlobThumbnail(blob);
            thumbnailUrl = meta.thumbnailUrl;
            width = meta.width;
            height = meta.height;
            duration = meta.duration;
            frameRate = 8;
          } catch (thumbErr) {
            console.warn("[ProjectStore] Placeholder video thumbnail failed:", thumbErr);
          }
        } else if (blob.size > 0 && isAudio) {
          // Audio has no frame to sample, but it does have a length, and the
          // caller trims the clip to it — leaving this at 0 makes a landed
          // voiceover un-trimmable past its placeholder duration.
          const audioCtx = new AudioContext();
          try {
            const decoded = await audioCtx.decodeAudioData(await blob.arrayBuffer());
            duration = decoded.duration;
          } catch (durErr) {
            console.warn("[ProjectStore] Placeholder audio duration failed:", durErr);
          } finally {
            audioCtx.close().catch(() => {});
          }
        }

        const file = new File([blob], name, { type: mime });

        // The placeholder may already know where its bytes live (an imported
        // hop records the URL before fetching). Dropping it here saved the clip
        // with no src, and the next open asked the user to relink.
        const previous = get().project?.mediaLibrary.items.find((item) => item.id === mediaId);

        const updatedItem: MediaItem = {
          ...(previous?.originalUrl ? { originalUrl: previous.originalUrl } : {}),
          ...(previous?.sourceLineage ? { sourceLineage: previous.sourceLineage } : {}),
          id: mediaId,
          name,
          type: mediaType,
          fileHandle: null,
          blob: file,
          metadata: {
            duration,
            width,
            height,
            frameRate,
            codec: isVideo ? "vp9" : "",
            sampleRate: 0,
            channels: 0,
            fileSize: file.size,
          },
          thumbnailUrl,
          waveformData: null,
          isPlaceholder: false,
          isPending: false,
          generationError: false,
        };

        // The project as it is now, not as it was before the decode above: an
        // edit made meanwhile (a recipe patch, another clip moved) would be lost.
        const current = get().project ?? project;
        const updatedItems = current.mediaLibrary.items.map((item) =>
          item.id === mediaId ? updatedItem : item,
        );

        set({
          project: {
            ...current,
            mediaLibrary: { ...current.mediaLibrary, items: updatedItems },
            modifiedAt: Date.now(),
          },
        });

        try {
          await saveMediaBlob(project.id, mediaId, file, updatedItem.metadata);
        } catch (err) {
          console.error("[ProjectStore] Failed to persist placeholder result blob:", err);
        }
      },

      // Track actions
      addTrack: async (
        trackType: Track["type"],
        position?: number,
      ) => {
        const { project, actionExecutor } = get();

        // IMPORTANT: Deep clone the project BEFORE mutation
        const projectCopy = structuredClone(project);

        const action: Action = {
          type: "track/add",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackType, position },
        };
        const result = await actionExecutor.execute(action, projectCopy);
        if (result.success) {
          const finalProject: Project = {
            ...projectCopy,
            modifiedAt: Date.now(),
          };

          commitProject(finalProject);
        }
        return result;
      },

      removeTrack: async (trackId: string) => {
        /** The row itself, without what the engines hold on it. */
        const removeRow = async () => {
          const { project, actionExecutor, clipUndoStack } = get();
          // Check if this is a captions track — if so, clear all subtitles
          const removedTrack = project.timeline.tracks.find((t) => t.id === trackId);
          const isCaptionsTrack = removedTrack?.type === "captions";
          // Save subtitles for undo before clearing
          const savedSubtitles = isCaptionsTrack ? [...project.timeline.subtitles] : [];
          // And the track as it stood, which undo puts back itself when the removal
          // is not on the action stack (a step back from the saved history).
          const removedFrom = isCaptionsTrack ? recordStepTrack(project.timeline.tracks, trackId) : {};

          const action: Action = {
            type: "track/remove",
            id: uuidv4(),
            timestamp: Date.now(),
            params: { trackId },
          };
          const result = await actionExecutor.execute(action, project);
          if (result.success) {
            const updatedState: Record<string, unknown> = {
              // Losing a track usually shortens the video, so the backdrop is
              // re-fitted here rather than left at the old length.
              project: syncBackgroundTrackLength(
                {
                  ...project,
                  timeline: {
                    ...project.timeline,
                    // Clear subtitles when their parent captions track is removed
                    subtitles: isCaptionsTrack ? [] : project.timeline.subtitles,
                  },
                  modifiedAt: Date.now(),
                },
                engineContentEnd(),
              ),
            };

            // Push a subtitle undo entry so subtitles are restored when the track is undone
            if (isCaptionsTrack && savedSubtitles.length > 0) {
              const entry: ClipHistoryEntry = {
                type: "subtitle",
                action: "delete",
                clipId: `captions-track-subtitles-${trackId}`,
                trackId,
                clipData: savedSubtitles as any,
                // Store the full subtitles array in beforeSnapshot for restoration
                beforeSnapshot: savedSubtitles,
                timestamp: Date.now(),
                ...removedFrom,
              };
              updatedState.clipUndoStack = [...clipUndoStack, entry];
              updatedState.clipRedoStack = [];
            }

            set(updatedState as any);
          }
          return result;
        };
        // Titles, shapes, SVGs, stickers, Lottie and 3D clips are held by their
        // engines and name their row; the row's own list is empty for them.
        // Removing the row alone left them behind, still drawn and still saved,
        // on a row that no longer existed. They go with it, as one undo step.
        const onRow = engineClipsOnTrack(trackId);
        if (onRow.length === 0) return removeRow();
        commitPendingClipHistory();
        const history = get().actionHistory;
        history.beginGroup("Remove track");
        try {
          for (const gone of onRow) {
            if (gone.kind === "text") get().deleteTextClip(gone.id);
            else if (gone.kind === "shape") get().deleteShapeClip(gone.id);
            else if (gone.kind === "svg") get().deleteSVGClip(gone.id);
            else if (gone.kind === "sticker") get().deleteStickerClip(gone.id);
            else if (gone.kind === "lottie") get().deleteLottieClip(gone.id);
            else if (gone.kind === "plugin") get().deletePluginClip(gone.id);
            else if (gone.kind === "scene3d") get().deleteSceneClip(gone.id);
            else get().deleteObject3DClip(gone.id);
          }
          return await removeRow();
        } finally {
          history.endGroup();
        }
      },

      renameTrack: (trackId: string, name: string) => {
        const { project, actionExecutor } = get();
        const trimmed = name.trim();
        if (!trimmed) return;
        set({
          project: {
            ...project,
            timeline: {
              ...project.timeline,
              tracks: project.timeline.tracks.map((t) =>
                t.id === trackId ? { ...t, name: trimmed } : t
              ),
            },
            modifiedAt: Date.now(),
          },
        });
        actionExecutor.recordApplied(
          {
            type: "track/rename",
            id: uuidv4(),
            timestamp: Date.now(),
            params: { trackId, name: trimmed },
          },
          project,
        );
      },

      reorderTrack: async (trackId: string, newPosition: number) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/reorder",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, newPosition },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return result;
      },

      lockTrack: async (trackId: string, locked: boolean) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/lock",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, locked },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      hideTrack: async (trackId: string, hidden: boolean) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/hide",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, hidden },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      muteTrack: async (trackId: string, muted: boolean) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/mute",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, muted },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      soloTrack: async (trackId: string, solo: boolean) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "track/solo",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, solo },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      /**
       * The mixer's faders. Recorded rather than executed because the action is
       * applied here; consecutive events during a drag land in one auto-group, so
       * a whole fader move is a single Ctrl+Z.
       */
      setTrackVolume: (trackId: string, volume: number) => {
        const clamped = Math.max(0, Math.min(4, volume));
        const before = get().project;
        const applied = updateTrackInPlace(get, set, trackId, (track) => ({
          ...track,
          volume: clamped,
        }));
        if (applied) {
          get().actionExecutor.recordApplied(
            {
              type: "track/setVolume",
              id: uuidv4(),
              timestamp: Date.now(),
              params: { trackId, volume: clamped },
            },
            before,
          );
        }
        return applied;
      },

      setTrackPan: (trackId: string, pan: number) => {
        const clamped = Math.max(-1, Math.min(1, pan));
        const before = get().project;
        const applied = updateTrackInPlace(get, set, trackId, (track) => ({
          ...track,
          pan: clamped,
        }));
        if (applied) {
          get().actionExecutor.recordApplied(
            {
              type: "track/setPan",
              id: uuidv4(),
              timestamp: Date.now(),
              params: { trackId, pan: clamped },
            },
            before,
          );
        }
        return applied;
      },

      getTrack: (trackId: string) => {
        const { project } = get();
        return project.timeline.tracks.find((track) => track.id === trackId);
      },

      syncBackgroundTrack: () => {
        const { project } = get();
        const synced = syncBackgroundTrackLength(project, engineContentEnd());
        if (synced !== project) set({ project: synced });
      },

      // Clip actions
      addClip: async (trackId: string, mediaId: string, startTime: number) => {
        const { project, actionExecutor } = get();

        // IMPORTANT: Deep clone the project BEFORE mutation
        // actionExecutor mutates the project directly, so we need a fresh copy
        // to ensure Zustand detects the state change
        const projectCopy = structuredClone(project);

        const action: Action = {
          type: "clip/add",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId, mediaId, startTime },
        };

        const result = await actionExecutor.execute(action, projectCopy);

        if (result.success) {
          const finalProject: Project = {
            ...projectCopy,
            modifiedAt: Date.now(),
          };

          commitProject(finalProject);
        }
        return result;
      },

      addClipToNewTrack: async (mediaId: string, startTime?: number) => {
        const { project, addTrack, getMediaItem } = get();

        const mediaItem = getMediaItem(mediaId);
        if (!mediaItem) {
          return {
            success: false,
            error: {
              code: "MEDIA_NOT_FOUND" as const,
              message: "Media item not found",
            },
          };
        }

        let trackType: "video" | "audio" | "image" | "text" | "graphics";
        if (mediaItem.type === "video") {
          trackType = "video";
        } else if (mediaItem.type === "audio") {
          trackType = "audio";
        } else if (mediaItem.type === "image") {
          trackType = "image";
        } else {
          trackType = "video";
        }

        const clipStartTime =
          startTime !== undefined
            ? startTime
            : calculateTimelineDuration(project);

        // A dropped picture goes in front of the footage: appended, it sat
        // behind everything and the drop looked like it had done nothing.
        const trackResult = await addTrack(
          trackType,
          contentRowInsertIndex(project.timeline.tracks, trackType),
        );
        if (!trackResult.success) {
          return trackResult;
        }

        // The new row by id; the first empty row of the type could be an older one.
        const { project: updatedProject, actionExecutor: exec } = get();
        const newTrack = updatedProject.timeline.tracks.find(
          (t) => !project.timeline.tracks.some((old) => old.id === t.id),
        );

        if (!newTrack) {
          return {
            success: false,
            error: {
              code: "TRACK_NOT_FOUND" as const,
              message: "Could not find newly created track",
            },
          };
        }

        const projectCopy = structuredClone(updatedProject);
        const action: Action = {
          type: "clip/add",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { trackId: newTrack.id, mediaId, startTime: clipStartTime },
        };

        const result = await exec.execute(action, projectCopy);

        if (result.success) {
          const finalProject: Project = {
            ...projectCopy,
            modifiedAt: Date.now(),
          };
          commitProject(finalProject);
        }
        return result;
      },

      separateAudio: async (clipId: string) => {
        const { project, actionExecutor, addTrack } = get();

        const videoClip = project.timeline.tracks
          .flatMap((t) => t.clips)
          .find((c) => c.id === clipId);

        if (!videoClip) {
          return {
            success: false,
            error: { code: "CLIP_NOT_FOUND" as const, message: "Clip not found" },
          };
        }

        const mediaItem = project.mediaLibrary.items.find(
          (m) => m.id === videoClip.mediaId,
        );

        if (
          !mediaItem ||
          mediaItem.type !== "video" ||
          !mediaItem.metadata?.channels ||
          mediaItem.metadata.channels === 0
        ) {
          return {
            success: false,
            error: {
              code: "MEDIA_NOT_FOUND" as const,
              message: "Media has no audio to separate",
            },
          };
        }

        // The sound goes to its own clip and the video clip goes quiet. Before,
        // the video kept its own sound: deleting the separated clip left the
        // audio playing and exported, and until then it was heard twice. The
        // new clip takes the video clip's trim, volume and speed, so it covers
        // exactly what the picture plays, on an audio row free over that span
        // (a new one when none is). One gesture, one Ctrl+Z.
        const start = videoClip.startTime;
        const end = start + videoClip.duration;
        const freeOver = (track: Track) =>
          track.clips.every(
            (c) => c.startTime + c.duration <= start + 1e-3 || c.startTime >= end - 1e-3,
          );

        commitPendingClipHistory();
        const history = get().actionHistory;
        history.beginGroup("Separate audio");
        try {
          let audioTrack = project.timeline.tracks.find(
            (t) => t.type === "audio" && freeOver(t),
          );
          if (!audioTrack) {
            const before = new Set(get().project.timeline.tracks.map((t) => t.id));
            const trackResult = await addTrack("audio");
            if (!trackResult.success) {
              return {
                success: false,
                error: {
                  code: "TRACK_NOT_FOUND" as const,
                  message: "Failed to create audio track",
                },
              };
            }
            audioTrack = get().project.timeline.tracks.find(
              (t) => t.type === "audio" && !before.has(t.id),
            );
          }

          if (!audioTrack) {
            return {
              success: false,
              error: {
                code: "TRACK_NOT_FOUND" as const,
                message: "Could not find or create audio track",
              },
            };
          }

          const projectCopy = structuredClone(get().project);
          const add: Action = {
            type: "clip/add",
            id: uuidv4(),
            timestamp: Date.now(),
            params: {
              trackId: audioTrack.id,
              mediaId: videoClip.mediaId,
              startTime: start,
              duration: videoClip.duration,
              inPoint: videoClip.inPoint,
              outPoint: videoClip.outPoint,
              volume: videoClip.volume ?? 1,
            } as Action["params"],
          };
          const result = await actionExecutor.execute(add, projectCopy);
          if (!result.success) return result;

          const mute: Action = {
            type: "audio/setVolume",
            id: uuidv4(),
            timestamp: Date.now(),
            params: { clipId: videoClip.id, volume: 0 },
          };
          const muted = await actionExecutor.execute(mute, projectCopy);
          commitProject({ ...projectCopy, modifiedAt: Date.now() });
          if (!muted.success) return muted;

          // A retimed clip: the same speed again carries it to the new audio
          // clip, which setClipSpeed treats as this clip's linked sound.
          const { speed, reversed } = readClipSpeed(videoClip);
          if (speed !== 1 || reversed) {
            get().setClipSpeed(videoClip.id, { speed, reversed });
          }

          return result;
        } finally {
          history.endGroup();
        }
      },

      removeClip: async (clipId: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/remove",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        } else {
          console.warn("[ProjectStore] removeClip failed:", result.error);
        }
        return result;
      },

      insertClips: (clips: Clip[]) => {
        if (clips.length === 0) return false;
        const { project } = get();

        const byTrack = new Map<string, Clip[]>();
        for (const clip of clips) {
          if (!clip?.trackId) continue;
          const existing = byTrack.get(clip.trackId);
          if (existing) existing.push(clip);
          else byTrack.set(clip.trackId, [clip]);
        }
        if (byTrack.size === 0) return false;

        let inserted = false;
        const tracks = project.timeline.tracks.map((track) => {
          const additions = byTrack.get(track.id);
          if (!additions) return track;
          inserted = true;
          return {
            ...track,
            clips: [...track.clips, ...additions].sort(
              (a, b) => a.startTime - b.startTime,
            ),
          };
        });
        if (!inserted) return false;

        const withClips: Project = {
          ...project,
          timeline: { ...project.timeline, tracks },
          modifiedAt: Date.now(),
        };
        commitProject({
          ...withClips,
          timeline: {
            ...withClips.timeline,
            duration: calculateTimelineDuration(withClips),
          },
        });
        return true;
      },

      moveClip: async (clipId: string, startTime: number, trackId?: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/move",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, startTime, trackId },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      trimClip: async (clipId: string, inPoint?: number, outPoint?: number) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/trim",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, inPoint, outPoint },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      splitClip: async (clipId: string, time: number) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/split",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, time },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      rippleDeleteClip: async (clipId: string) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/rippleDelete",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      rippleDeleteRange: async (start, end, options) => {
        // Edits still inside the debounce window belong to the step before this one.
        commitPendingClipHistory();
        const { project, actionExecutor, actionHistory } = get();
        const titleEngine = useEngineStore.getState().getTitleEngine();
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();

        const engineClips: RippleEngineClip[] = [];
        const collect = (
          kind: string,
          clips: ReadonlyArray<{
            id: string;
            trackId: string;
            startTime: number;
            duration: number;
            keyframes?: readonly Keyframe[];
          }>,
          keyframeTimes: "clip" | "timeline" = "clip",
        ) => {
          for (const c of clips) {
            engineClips.push({
              id: c.id,
              trackId: c.trackId,
              kind,
              startTime: c.startTime,
              duration: c.duration,
              keyframes: c.keyframes ?? [],
              keyframeTimes,
            });
          }
        };
        try {
          collect("text", titleEngine?.getAllTextClips() ?? []);
          collect("shape", graphicsEngine?.getAllShapeClips() ?? []);
          collect("svg", graphicsEngine?.getAllSVGClips() ?? []);
          collect("sticker", graphicsEngine?.getAllStickerClips() ?? []);
          collect("lottie", graphicsEngine?.getAllLottieClips() ?? []);
          collect("plugin", graphicsEngine?.getAllPluginClips() ?? []);
          // 3D keyframes are held in timeline seconds, not seconds into the clip.
          collect("scene3d", sceneEngine.getAllSceneClips(), "timeline");
          collect("object3d", sceneEngine.getAllObjectClips(), "timeline");
        } catch {
          // Engines not up (headless render, early boot): the tracks still ripple.
        }
        try {
          collect("adjustment", getAdjustmentLayerEngine().getAllLayers());
          // A particle effect plays over a clip, in timeline seconds; it goes
          // with that clip's track.
          const ownerTrack = new Map<string, string>();
          for (const t of project.timeline.tracks) {
            for (const c of t.clips) ownerTrack.set(c.id, t.id);
          }
          for (const c of engineClips) ownerTrack.set(c.id, c.trackId);
          collect(
            "particles",
            getParticleEngine()
              .getAllEffects()
              .flatMap((e) => {
                const trackId = ownerTrack.get(e.clipId);
                return trackId
                  ? [{ id: e.id, trackId, startTime: e.startTime, duration: e.duration }]
                  : [];
              }),
          );
        } catch {
          // As above.
        }

        const mediaType = new Map(
          project.mediaLibrary.items.map((m) => [m.id, m.type as string]),
        );
        const plan = planRippleRange({
          tracks: project.timeline.tracks,
          subtitles: project.timeline.subtitles,
          markers: project.timeline.markers,
          engineClips,
          start,
          end,
          trackIds: options?.trackIds,
          hasSourceTime: (clip, track) => {
            const type = mediaType.get(clip.mediaId);
            if (type) return type === "video" || type === "audio";
            return track.type === "video" || track.type === "audio";
          },
          speedOf: (clip) => readClipSpeed(clip),
          newClipId: () => `clip-${Date.now()}-r${++rippleTailCounter}`,
        });
        if (!plan.ok) {
          return {
            success: false,
            error: plan.error,
            ...(plan.lockedTracks ? { lockedTracks: plan.lockedTracks } : {}),
          };
        }

        const nothing =
          plan.tracks.length === 0 &&
          plan.engineRemoved.length === 0 &&
          plan.engineUpdated.length === 0 &&
          !plan.subtitles &&
          !plan.markers;
        const summary = {
          success: true as const,
          start: plan.start,
          end: plan.end,
          delta: plan.delta,
          removed: plan.removed,
          cut: plan.cut,
          shifted: plan.shifted.length,
          captions: plan.captions,
          markers: plan.markerCounts,
          transitionsRemoved: plan.transitionsRemoved,
          engineUpdated: plan.engineUpdated.map((u) => ({
            id: u.id,
            kind: u.kind,
            startTime: u.startTime,
            duration: u.duration,
          })),
          engineRemoved: plan.engineRemoved.map((r) => ({ id: r.id, kind: r.kind })),
        };
        if (nothing) return summary;

        // One gesture, one Ctrl+Z: the group spans the track action on
        // ActionHistory and the caption, marker and engine entries on the clip
        // stack (see undo).
        actionHistory.beginGroup("Ripple delete range");
        try {
          if (plan.tracks.length > 0) {
            const action: Action = {
              type: "clip/setTrackContents",
              id: uuidv4(),
              timestamp: Date.now(),
              params: { tracks: plan.tracks },
            };
            const result = await actionExecutor.execute(action, project);
            if (!result.success) {
              return {
                success: false,
                error: result.error?.message ?? "Could not apply the ripple delete.",
              };
            }
            // Not commitProject: its background re-stretch would land outside
            // any action, and undo would leave the background short. The
            // background gets its own action below, inside this group.
            set({ project: { ...project, modifiedAt: Date.now() } });

            // The speed engine measures a clip's playback against its source
            // span (a reversed clip plays from the span's end), so every piece
            // that lost source time gets its new span, and a tail piece plays
            // at the rate of the clip it was cut from. Each change is recorded
            // on the clip stack: undo puts the old span back and takes a tail
            // piece's speed away again.
            const speedEngine = getSpeedEngine();
            const pieces = new Map(
              plan.tracks.flatMap((t) => t.clips).map((c) => [c.id, c]),
            );
            const span = (c: Clip) =>
              Math.max(0, Math.round((c.outPoint - c.inPoint) * 1e6) / 1e6);
            for (const piece of plan.cut) {
              const data = speedEngine.getClipSpeedData(piece.clipId);
              const head = pieces.get(piece.clipId);
              if (!data || !head) continue;
              beginSpeedSnapshot(head.id);
              speedEngine.replaceSpeedData(head.id, {
                ...structuredClone(data),
                originalDuration: span(head),
              });
              const tail = piece.newClipId ? pieces.get(piece.newClipId) : undefined;
              if (!tail) continue;
              beginSpeedSnapshot(tail.id);
              // Ramps and freeze frames are placed in the source of the whole
              // clip; they stay with the head.
              speedEngine.replaceSpeedData(tail.id, {
                ...structuredClone(data),
                clipId: tail.id,
                keyframes: [],
                freezeFrames: [],
                originalDuration: span(tail),
              });
            }
          }

          for (const gone of plan.engineRemoved) {
            if (gone.kind === "text") get().deleteTextClip(gone.id);
            else if (gone.kind === "shape") get().deleteShapeClip(gone.id);
            else if (gone.kind === "svg") get().deleteSVGClip(gone.id);
            else if (gone.kind === "sticker") get().deleteStickerClip(gone.id);
            else if (gone.kind === "lottie") get().deleteLottieClip(gone.id);
            else if (gone.kind === "plugin") get().deletePluginClip(gone.id);
            else if (gone.kind === "scene3d") get().deleteSceneClip(gone.id);
            else if (gone.kind === "object3d") get().deleteObject3DClip(gone.id);
            else if (gone.kind === "adjustment") getAdjustmentLayerEngine().deleteLayer(gone.id);
            else if (gone.kind === "particles") getParticleEngine().removeEffect(gone.id);
          }
          for (const next of plan.engineUpdated) {
            const updates = {
              startTime: next.startTime,
              duration: next.duration,
              ...(next.keyframes ? { keyframes: next.keyframes } : {}),
            };
            if (next.kind === "adjustment") {
              getAdjustmentLayerEngine().updateLayer(next.id, {
                startTime: next.startTime,
                duration: next.duration,
              });
            } else if (next.kind === "particles") {
              getParticleEngine().updateEffectTiming(next.id, next.startTime, next.duration);
            } else if (next.kind === "scene3d") {
              get().updateSceneClip(next.id, updates);
            } else if (next.kind === "object3d") {
              get().updateObject3DClip(next.id, updates);
            } else if (next.kind === "lottie") {
              get().updateLottieClip(next.id, updates);
            } else if (next.kind === "plugin") {
              get().updatePluginClip(next.id, updates);
            } else {
              beginPropertySnapshot(next.id);
              if (next.kind === "text") titleEngine?.updateTextClip(next.id, updates);
              else if (next.kind === "shape") graphicsEngine?.updateShapeClip(next.id, updates);
              else if (next.kind === "svg") graphicsEngine?.updateSVGClip(next.id, updates);
              else if (next.kind === "sticker") graphicsEngine?.updateStickerClip(next.id, updates);
            }
          }

          if (plan.subtitles) {
            const before = get().project.timeline.subtitles;
            const subtitles = plan.subtitles;
            set((state) => ({
              project: {
                ...state.project,
                timeline: { ...state.project.timeline, subtitles },
                modifiedAt: Date.now(),
              },
            }));
            pushTimelineListEntry("subtitles", before);
          }
          if (plan.markers) {
            const before = get().project.timeline.markers;
            const markers = plan.markers;
            set((state) => ({
              project: {
                ...state.project,
                timeline: { ...state.project.timeline, markers },
                modifiedAt: Date.now(),
              },
            }));
            pushTimelineListEntry("markers", before);
          }

          // The engine edits above sit in a debounce window; land them while the
          // group is still open so they are stamped as part of this step.
          commitPendingClipHistory();

          // Re-stretch the background to the shorter video, as an action of its
          // own inside the group, so undo gives the background its old length
          // back with everything else.
          const current = get().project;
          const synced = syncBackgroundTrackLength(current, engineContentEnd());
          if (synced !== current) {
            const fitted = synced.timeline.tracks.filter(
              (t, i) => t !== current.timeline.tracks[i],
            );
            const restretch: Action = {
              type: "clip/setTrackContents",
              id: uuidv4(),
              timestamp: Date.now(),
              params: {
                tracks: fitted.map((t) => ({ trackId: t.id, clips: t.clips })),
              },
            };
            const fit = await actionExecutor.execute(restretch, current);
            set({ project: fit.success ? { ...current } : synced });
          }

          // The timeline's own length comes down with the content (a background
          // re-stretch only ever raises it).
          const after = get().project;
          const hasBackground = after.timeline.tracks.some(
            (t) => t.type === "background" && t.clips.length > 0,
          );
          const content = calculateContentDuration(after, engineContentEnd());
          const duration = Math.max(
            content,
            hasBackground ? MIN_BACKGROUND_DURATION_SEC : 0,
          );
          set({
            project: {
              ...after,
              timeline: {
                ...after.timeline,
                duration: duration > 0 ? duration : after.timeline.duration,
              },
              modifiedAt: Date.now(),
            },
          });
        } finally {
          actionHistory.endGroup();
        }
        // The preview draws effects and transitions from maps keyed by clip:
        // a tail piece is a new clip, and a transition may now name one.
        syncEffectsBridgeFromProject();
        syncTransitionBridgeFromProject();
        return summary;
      },

      slipClip: async (clipId: string, delta: number) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/slip",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, delta },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      slideClip: async (clipId: string, delta: number) => {
        const { project, actionExecutor, getClip } = get();
        const clip = getClip(clipId);
        if (!clip) {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: "Clip not found",
            },
          };
        }

        const track = project.timeline.tracks.find((t) =>
          t.clips.some((c) => c.id === clipId),
        );
        if (!track) {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: "Track not found",
            },
          };
        }

        const sortedClips = [...track.clips].sort(
          (a, b) => a.startTime - b.startTime,
        );
        const clipIndex = sortedClips.findIndex((c) => c.id === clipId);
        const prevClip = clipIndex > 0 ? sortedClips[clipIndex - 1] : undefined;
        const nextClip =
          clipIndex < sortedClips.length - 1
            ? sortedClips[clipIndex + 1]
            : undefined;

        const action: Action = {
          type: "clip/slide",
          id: uuidv4(),
          timestamp: Date.now(),
          params: {
            clipId,
            delta,
            prevClipId: prevClip?.id,
            nextClipId: nextClip?.id,
          },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      rollEdit: async (
        leftClipId: string,
        rightClipId: string,
        delta: number,
      ) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/roll",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { leftClipId, rightClipId, delta },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      trimToPlayhead: async (
        clipId: string,
        playheadTime: number,
        trimStart: boolean,
      ) => {
        const { project, actionExecutor } = get();
        const action: Action = {
          type: "clip/trimToPlayhead",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, playheadTime, trimStart },
        };
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      getClip: (clipId: string) => {
        const { project } = get();
        for (const track of project.timeline.tracks) {
          const clip = track.clips.find((c) => c.id === clipId);
          if (clip) return clip;
        }
        return undefined;
      },

      copyClips: (clipIds: string[]) => {
        const { getClip } = get();
        const clips = clipIds
          .map(getClip)
          .filter((c): c is Clip => c !== undefined);
        const copiedClips = clips.map((clip) => ({
          ...JSON.parse(JSON.stringify(clip)),
        }));
        set({ clipboard: copiedClips });
      },

      pasteClips: async (trackId: string, startTime: number) => {
        const { clipboard, project, actionExecutor } = get();
        const results: ActionResult[] = [];

        if (clipboard.length === 0) {
          return [
            {
              success: false,
              error: {
                code: "INVALID_PARAMS" as const,
                message: "Clipboard is empty",
              },
            },
          ];
        }

        const minStartTime = Math.min(...clipboard.map((c) => c.startTime));

        // One paste is one edit, however many clips were on the clipboard.
        // Ungrouped, pasting a five-clip selection cost five Ctrl+Z presses and
        // the intermediate states showed a half-pasted selection.
        const { actionHistory } = get();
        actionHistory.beginGroup(
          clipboard.length === 1 ? "Paste clip" : `Paste ${clipboard.length} clips`,
        );
        try {
          for (const clip of clipboard) {
            const offset = clip.startTime - minStartTime;
            const newStartTime = startTime + offset;

            const action: Action = {
              type: "clip/add",
              id: uuidv4(),
              timestamp: Date.now(),
              params: {
                trackId,
                mediaId: clip.mediaId,
                startTime: newStartTime,
                duration: clip.duration,
                inPoint: clip.inPoint,
                outPoint: clip.outPoint,
                volume: clip.volume,
                effects: clip.effects,
              },
            };
            const result = await actionExecutor.execute(action, project);
            results.push(result);
          }
        } finally {
          actionHistory.endGroup();
        }

        set({ project: { ...project } });
        return results;
      },

      duplicateClip: async (clipId: string) => {
        const { getClip, project, addTrack } = get();
        const clip = getClip(clipId);
        if (!clip) {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: "Clip not found",
            },
          };
        }

        const track = project.timeline.tracks.find((t) =>
          t.clips.some((c) => c.id === clipId),
        );
        if (!track) {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: "Track not found",
            },
          };
        }

        // The copy goes on a new row directly above its original (in front of
        // it), where the user looks for it. Appended, it sat behind the
        // original and every other row, so it could not be seen. Audio does
        // not stack and keeps going to the bottom.
        const trackResult = await addTrack(
          track.type,
          track.type === "audio"
            ? undefined
            : project.timeline.tracks.indexOf(track),
        );
        if (!trackResult.success) {
          return trackResult;
        }

        // The new row by id; the first empty row of the type could be an older one.
        const { project: updatedProject, actionExecutor } = get();
        const newTrack = updatedProject.timeline.tracks.find(
          (t) => !project.timeline.tracks.some((old) => old.id === t.id),
        );

        if (!newTrack) {
          return {
            success: false,
            error: {
              code: "TRACK_NOT_FOUND" as const,
              message: "Could not find newly created track",
            },
          };
        }

        const projectCopy = structuredClone(updatedProject);
        const action: Action = {
          type: "clip/add",
          id: uuidv4(),
          timestamp: Date.now(),
          params: {
            trackId: newTrack.id,
            mediaId: clip.mediaId,
            startTime: clip.startTime,
            duration: clip.duration,
            inPoint: clip.inPoint,
            outPoint: clip.outPoint,
            volume: clip.volume,
            effects: structuredClone(clip.effects),
            keyframes: clip.keyframes ? structuredClone(clip.keyframes) : undefined,
            transform: clip.transform ? structuredClone(clip.transform) : undefined,
          },
        };

        const result = await actionExecutor.execute(action, projectCopy);
        if (result.success) {
          const finalProject: Project = {
            ...projectCopy,
            modifiedAt: Date.now(),
          };
          commitProject(finalProject);
        }
        return result;
      },

      copyEffects: (clipId: string) => {
        const { getClip } = get();
        const clip = getClip(clipId);
        if (clip) {
          const copiedEffects = JSON.parse(JSON.stringify(clip.effects));
          set({ copiedEffects });
        }
      },

      pasteEffects: async (clipId: string) => {
        const { copiedEffects, project, actionExecutor } = get();
        if (copiedEffects.length === 0) {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: "No effects in clipboard",
            },
          };
        }

        const results: ActionResult[] = [];
        for (const effect of copiedEffects) {
          const action: Action = {
            type: "effect/add",
            id: uuidv4(),
            timestamp: Date.now(),
            params: {
              clipId,
              effectType: effect.type,
              params: effect.params,
            },
          };
          const result = await actionExecutor.execute(action, project);
          results.push(result);
        }

        set({ project: { ...project } });
        return (
          results[0] || {
            success: false,
            error: { code: "UNKNOWN" as const, message: "No results" },
          }
        );
      },

      updateClipTransform: (
        clipId: string,
        transformUpdate: Partial<Transform>,
      ) => {
        beginPropertySnapshot(clipId);
        const { project } = get();

        // Try timeline clips first
        let found = false;
        const newTracks = project.timeline.tracks.map((track) => {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) return track;

          found = true;
          const clip = track.clips[clipIndex];
          const newTransform = {
            ...clip.transform,
            ...transformUpdate,
            position: {
              ...clip.transform.position,
              ...(transformUpdate.position || {}),
            },
            scale: {
              ...clip.transform.scale,
              ...(transformUpdate.scale || {}),
            },
            anchor: {
              ...clip.transform.anchor,
              ...(transformUpdate.anchor || {}),
            },
          };

          const newClips = [...track.clips];
          newClips[clipIndex] = { ...clip, transform: newTransform };

          return { ...track, clips: newClips };
        });

        if (found) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: newTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }

        // Try text clips
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (titleEngine) {
          const textClip = titleEngine.getTextClip(clipId);
          if (textClip) {
            const newTransform = {
              ...textClip.transform,
              ...transformUpdate,
              position: {
                ...textClip.transform.position,
                ...(transformUpdate.position || {}),
              },
              scale: {
                ...textClip.transform.scale,
                ...(transformUpdate.scale || {}),
              },
              anchor: {
                ...textClip.transform.anchor,
                ...(transformUpdate.anchor || {}),
              },
            };
            titleEngine.updateTextClip(clipId, { transform: newTransform });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        // Try shape/SVG clips
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (graphicsEngine) {
          const shapeClip = graphicsEngine.getShapeClip(clipId);
          if (shapeClip) {
            const newTransform = {
              ...shapeClip.transform,
              ...transformUpdate,
              position: {
                ...shapeClip.transform.position,
                ...(transformUpdate.position || {}),
              },
              scale: {
                ...shapeClip.transform.scale,
                ...(transformUpdate.scale || {}),
              },
              anchor: {
                ...shapeClip.transform.anchor,
                ...(transformUpdate.anchor || {}),
              },
            };
            graphicsEngine.updateShapeClip(clipId, { transform: newTransform });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const svgClip = graphicsEngine.getSVGClip(clipId);
          if (svgClip) {
            const newTransform = {
              ...svgClip.transform,
              ...transformUpdate,
              position: {
                ...svgClip.transform.position,
                ...(transformUpdate.position || {}),
              },
              scale: {
                ...svgClip.transform.scale,
                ...(transformUpdate.scale || {}),
              },
              anchor: {
                ...svgClip.transform.anchor,
                ...(transformUpdate.anchor || {}),
              },
            };
            graphicsEngine.updateSVGClip(clipId, { transform: newTransform });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const pluginClip = graphicsEngine.getPluginClip(clipId);
          if (pluginClip) {
            const newTransform = {
              ...pluginClip.transform,
              ...transformUpdate,
              position: {
                ...pluginClip.transform.position,
                ...(transformUpdate.position || {}),
              },
              scale: {
                ...pluginClip.transform.scale,
                ...(transformUpdate.scale || {}),
              },
              anchor: {
                ...pluginClip.transform.anchor,
                ...(transformUpdate.anchor || {}),
              },
            };
            graphicsEngine.updatePluginClip(clipId, { transform: newTransform });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          // Stickers and Lottie live only in the graphics engine too; without
          // these the inspector's position and size controls did nothing to them.
          const engineClip = graphicsEngine.getStickerClip(clipId) ?? graphicsEngine.getLottieClip(clipId);
          if (engineClip) {
            const newTransform = {
              ...engineClip.transform,
              ...transformUpdate,
              position: {
                ...engineClip.transform.position,
                ...(transformUpdate.position || {}),
              },
              scale: {
                ...engineClip.transform.scale,
                ...(transformUpdate.scale || {}),
              },
              anchor: {
                ...engineClip.transform.anchor,
                ...(transformUpdate.anchor || {}),
              },
            };
            if (engineClip.type === "lottie") {
              graphicsEngine.updateLottieClip(clipId, { transform: newTransform });
            } else {
              graphicsEngine.updateStickerClip(clipId, { transform: newTransform });
            }
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        return false;
      },

      updateClipBlendMode: (clipId: string, blendMode) => {
        const { project } = get();

        // One call covers all four clip kinds below: the snapshot finds the clip
        // wherever it lives (timeline, TitleEngine, GraphicsEngine) and clones it
        // whole.
        beginPropertySnapshot(clipId);

        // Try regular timeline clips first
        let found = false;
        const newTracks = project.timeline.tracks.map((track) => {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) return track;

          found = true;
          const clip = track.clips[clipIndex];
          const newClips = [...track.clips];
          newClips[clipIndex] = { ...clip, blendMode };

          return { ...track, clips: newClips };
        });

        if (found) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: newTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }

        // Try text clips
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (titleEngine) {
          const textClip = titleEngine.getTextClip(clipId);
          if (textClip) {
            titleEngine.updateTextClip(clipId, { blendMode });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        // Try graphics clips
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (graphicsEngine) {
          const shapeClip = graphicsEngine.getShapeClip(clipId);
          if (shapeClip) {
            graphicsEngine.updateShapeClip(clipId, { blendMode });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
          const svgClip = graphicsEngine.getSVGClip(clipId);
          if (svgClip) {
            graphicsEngine.updateSVGClip(clipId, { blendMode });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        return false;
      },

      updateClipBlendOpacity: (clipId: string, opacity: number) => {
        const { project } = get();

        if (opacity < 0 || opacity > 100) {
          console.error("Blend opacity must be between 0 and 100");
          return false;
        }

        beginPropertySnapshot(clipId);

        let found = false;
        const newTracks = project.timeline.tracks.map((track) => {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) return track;

          found = true;
          const clip = track.clips[clipIndex];
          const newClips = [...track.clips];
          newClips[clipIndex] = { ...clip, blendOpacity: opacity };

          return { ...track, clips: newClips };
        });

        if (found) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: newTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }

        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (titleEngine) {
          const textClip = titleEngine.getTextClip(clipId);
          if (textClip) {
            titleEngine.updateTextClip(clipId, { blendOpacity: opacity });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (graphicsEngine) {
          const shapeClip = graphicsEngine.getShapeClip(clipId);
          if (shapeClip) {
            graphicsEngine.updateShapeClip(clipId, { blendOpacity: opacity });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const svgClip = graphicsEngine.getSVGClip(clipId);
          if (svgClip) {
            graphicsEngine.updateSVGClip(clipId, { blendOpacity: opacity });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        return false;
      },

      updateClipEmphasisAnimation: (clipId: string, emphasisAnimation) => {
        const { project } = get();

        beginPropertySnapshot(clipId);

        let found = false;
        const newTracks = project.timeline.tracks.map((track) => {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) return track;

          found = true;
          const clip = track.clips[clipIndex];
          const newClips = [...track.clips];
          newClips[clipIndex] = { ...clip, emphasisAnimation };

          return { ...track, clips: newClips };
        });

        if (found) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: newTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }

        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (titleEngine) {
          const textClip = titleEngine.getTextClip(clipId);
          if (textClip) {
            titleEngine.updateTextClip(clipId, { emphasisAnimation });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (graphicsEngine) {
          const shapeClip = graphicsEngine.getShapeClip(clipId);
          if (shapeClip) {
            graphicsEngine.updateShapeClip(clipId, { emphasisAnimation });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const svgClip = graphicsEngine.getSVGClip(clipId);
          if (svgClip) {
            graphicsEngine.updateSVGClip(clipId, { emphasisAnimation });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const stickerClip = graphicsEngine.getStickerClip(clipId);
          if (stickerClip) {
            graphicsEngine.updateStickerClip(clipId, { emphasisAnimation });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          // A Lottie and a clip-kind clip keep emphasis on the clip itself; the
          // preview and export both fold it in (graphicTransformAt).
          if (graphicsEngine.getLottieClip(clipId)) {
            graphicsEngine.updateLottieClip(clipId, { emphasisAnimation });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
          if (graphicsEngine.getPluginClip(clipId)) {
            graphicsEngine.updatePluginClip(clipId, { emphasisAnimation });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        return false;
      },

      updateClipRotate3D: (
        clipId: string,
        rotate3d: { x: number; y: number; z: number },
      ) => {
        const { project } = get();

        // Dragged, so the debounce is what keeps one gesture to one undo step.
        beginPropertySnapshot(clipId);

        let found = false;
        const newTracks = project.timeline.tracks.map((track) => {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) return track;

          found = true;
          const clip = track.clips[clipIndex];
          const newClips = [...track.clips];
          newClips[clipIndex] = {
            ...clip,
            transform: { ...clip.transform, rotate3d },
          };

          return { ...track, clips: newClips };
        });

        if (found) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: newTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }

        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (titleEngine) {
          const textClip = titleEngine.getTextClip(clipId);
          if (textClip) {
            titleEngine.updateTextClip(clipId, {
              transform: { ...textClip.transform, rotate3d },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (graphicsEngine) {
          const shapeClip = graphicsEngine.getShapeClip(clipId);
          if (shapeClip) {
            graphicsEngine.updateShapeClip(clipId, {
              transform: { ...shapeClip.transform, rotate3d },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const svgClip = graphicsEngine.getSVGClip(clipId);
          if (svgClip) {
            graphicsEngine.updateSVGClip(clipId, {
              transform: { ...svgClip.transform, rotate3d },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        return false;
      },

      updateClipPerspective: (clipId: string, perspective: number) => {
        const { project } = get();

        if (perspective < 0) {
          console.error("Perspective must be non-negative");
          return false;
        }

        beginPropertySnapshot(clipId);

        let found = false;
        const newTracks = project.timeline.tracks.map((track) => {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) return track;

          found = true;
          const clip = track.clips[clipIndex];
          const newClips = [...track.clips];
          newClips[clipIndex] = {
            ...clip,
            transform: { ...clip.transform, perspective },
          };

          return { ...track, clips: newClips };
        });

        if (found) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: newTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }

        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (titleEngine) {
          const textClip = titleEngine.getTextClip(clipId);
          if (textClip) {
            titleEngine.updateTextClip(clipId, {
              transform: { ...textClip.transform, perspective },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (graphicsEngine) {
          const shapeClip = graphicsEngine.getShapeClip(clipId);
          if (shapeClip) {
            graphicsEngine.updateShapeClip(clipId, {
              transform: { ...shapeClip.transform, perspective },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const svgClip = graphicsEngine.getSVGClip(clipId);
          if (svgClip) {
            graphicsEngine.updateSVGClip(clipId, {
              transform: { ...svgClip.transform, perspective },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        return false;
      },

      updateClipTransformStyle: (
        clipId: string,
        transformStyle: "flat" | "preserve-3d",
      ) => {
        beginPropertySnapshot(clipId);
        const { project } = get();

        let found = false;
        const newTracks = project.timeline.tracks.map((track) => {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) return track;

          found = true;
          const clip = track.clips[clipIndex];
          const newClips = [...track.clips];
          newClips[clipIndex] = {
            ...clip,
            transform: { ...clip.transform, transformStyle },
          };

          return { ...track, clips: newClips };
        });

        if (found) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: newTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }

        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (titleEngine) {
          const textClip = titleEngine.getTextClip(clipId);
          if (textClip) {
            titleEngine.updateTextClip(clipId, {
              transform: { ...textClip.transform, transformStyle },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (graphicsEngine) {
          const shapeClip = graphicsEngine.getShapeClip(clipId);
          if (shapeClip) {
            graphicsEngine.updateShapeClip(clipId, {
              transform: { ...shapeClip.transform, transformStyle },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }

          const svgClip = graphicsEngine.getSVGClip(clipId);
          if (svgClip) {
            graphicsEngine.updateSVGClip(clipId, {
              transform: { ...svgClip.transform, transformStyle },
            });
            set({ project: { ...project, modifiedAt: Date.now() } });
            return true;
          }
        }

        return false;
      },

      swapClipMedia: (clipId: string, newMediaId: string) => {
        const { project } = get();

        // Verify new media exists
        const newMedia = project.mediaLibrary.items.find((m) => m.id === newMediaId);
        if (!newMedia) return false;

        // The snapshot holds the old mediaId, so undo puts the original footage
        // back rather than leaving the clip pointing at the replacement.
        beginPropertySnapshot(clipId);

        let found = false;
        const newTracks = project.timeline.tracks.map((track) => {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) return track;

          found = true;
          const clip = track.clips[clipIndex];
          const newClips = [...track.clips];
          newClips[clipIndex] = {
            ...clip,
            mediaId: newMediaId,
          };

          return { ...track, clips: newClips };
        });

        if (found) {
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: newTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }
        return false;
      },

      getClipMergeInfo: (clipId: string) => readClipMergeInfo(get(), clipId),

      bindClipMergeField: (clipId: string, key: string) => {
        const normKey = normalizeMergeKey(key);
        if (!normKey) return null;

        const info = readClipMergeInfo(get(), clipId);
        if (!info) return null;
        // Re-binding to the same key is a no-op, but still report the fallback so
        // the caller can (re)register the merge entry.
        if (info.key === normKey) return info;

        // The clip keeps its authored content — that content *is* the fallback, so
        // the canvas stays readable and editing it later updates the default. Only
        // the binding is recorded here; save turns it into a `{{ TOKEN }}`.
        if (!setClipMergeKey(get, set, clipId, info.kind, normKey)) return null;
        return { ...info, key: normKey, fallback: info.fallback };
      },

      unbindClipMergeField: (clipId: string, fallback?: string) => {
        const info = readClipMergeInfo(get(), clipId);
        if (!info?.key) return null;
        // Nothing to restore: the clip has been showing its fallback all along, so
        // dropping the binding is all it takes to make it static again.
        if (!setClipMergeKey(get, set, clipId, info.kind, null)) return null;
        return { ...info, key: null, fallback: fallback ?? info.fallback };
      },

      renameClipMergeKeys: (from: string, to: string) => {
        const fromKey = normalizeMergeKey(from);
        const toKey = normalizeMergeKey(to);
        if (!fromKey || !toKey || fromKey === toKey) return 0;
        let count = 0;

        const titleEngine = useEngineStore.getState().getTitleEngine();
        for (const tc of titleEngine?.getAllTextClips() ?? []) {
          if (tc.mergeKey && normalizeMergeKey(tc.mergeKey) === fromKey) {
            titleEngine?.updateTextClip(tc.id, { mergeKey: toKey });
            count++;
          }
          // Mixed copy ("Hi {{ FIRST_NAME }}") carries the token inline, so the
          // string needs rewriting too.
          const next = renameTokensInString(tc.text ?? "", fromKey, toKey);
          if (next !== tc.text) {
            titleEngine?.updateText(tc.id, next);
            count++;
          }
        }

        const { project } = get();
        let changed = false;
        const tracks = project.timeline.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((c) => {
            if (!c.mergeKey || normalizeMergeKey(c.mergeKey) !== fromKey) return c;
            changed = true;
            count++;
            return { ...c, mergeKey: toKey };
          }),
        }));

        // A hand-authored token can also sit directly on a library URL.
        let mediaChanged = false;
        const items = project.mediaLibrary.items.map((m) => {
          const next = renameTokensInString(m.originalUrl ?? "", fromKey, toKey);
          if (!m.originalUrl || next === m.originalUrl) return m;
          mediaChanged = true;
          count++;
          return { ...m, originalUrl: next };
        });

        if (changed || mediaChanged) {
          set({
            project: {
              ...project,
              ...(changed ? { timeline: { ...project.timeline, tracks } } : {}),
              ...(mediaChanged
                ? { mediaLibrary: { ...project.mediaLibrary, items } }
                : {}),
              modifiedAt: Date.now(),
            },
          });
        }
        return count;
      },

      updateClipTiming: (clipId: string, timing: ClipTimingPolicy | null) => {
        // Titles are the most common `fill` / end-anchored clips there are, and
        // they live in the title engine rather than on a timeline track.
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (titleEngine?.getTextClip(clipId)) {
          titleEngine.updateTextClip(clipId, { timing: timing ?? null });
          set({ project: { ...get().project, modifiedAt: Date.now() } });
          return true;
        }

        const { project } = get();
        let found = false;
        const tracks = project.timeline.tracks.map((track) => {
          const idx = track.clips.findIndex((c) => c.id === clipId);
          if (idx === -1) return track;
          found = true;
          const clips = [...track.clips];
          const { timing: _prev, ...rest } = clips[idx];
          clips[idx] = timing ? { ...rest, timing } : rest;
          return { ...track, clips };
        });
        if (!found) return false;
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks },
            modifiedAt: Date.now(),
          },
        });
        return true;
      },

      // Undo/Redo
      // A group spans both stacks: a graphic insert records its shape clips on
      // the clip stack and its tracks and keyframes on ActionHistory, all under
      // one group id. ActionHistory already undoes its side of a group in one
      // go; this walks the clip side too, so the gesture is one Ctrl+Z.
      undo: async () => {
        commitPendingClipHistory();
        const group = nextHistoryGroup(get, "undo");
        const first = await get().undoStep();
        if (!first.success || !group) return first;
        while (nextHistoryGroup(get, "undo") === group) {
          const step = await get().undoStep();
          if (!step.success) return step;
        }
        return first;
      },

      redo: async () => {
        commitPendingClipHistory();
        const group = nextHistoryGroup(get, "redo");
        const before = get();
        const clipBefore = before.clipRedoStack[before.clipRedoStack.length - 1];
        const pairedClip = redoPairsTrackWithClip(clipBefore, before.actionHistory.peekRedo())
          ? clipBefore
          : null;
        const first = await get().redoStep();
        if (!first.success) return first;
        if (pairedClip) {
          const after = get();
          if (
            after.clipRedoStack[after.clipRedoStack.length - 1] === pairedClip &&
            shouldRedoClipEntry(pairedClip, after.actionHistory.peekRedo())
          ) {
            const step = await get().redoStep();
            if (!step.success) return step;
          }
          return first;
        }
        if (!group) return first;
        while (nextHistoryGroup(get, "redo") === group) {
          const step = await get().redoStep();
          if (!step.success) return step;
        }
        return first;
      },

      undoStep: async () => {
        // Land any edit still inside the debounce window first. Otherwise the
        // in-flight edit is invisible to this undo and then pushes onto the
        // stack *after* it, so the next undo replays the wrong step.
        commitPendingClipHistory();
        const { project, actionExecutor, actionHistory, clipUndoStack, clipRedoStack } = get();

        // Dual-stack undo/redo: clipUndoStack holds edits to engine-owned clips
        // (graphics/text/svg/sticker) and lists, ActionHistory holds timeline
        // actions. Take whichever holds the more recent edit — see
        // shouldUndoClipEntry.
        if (
          shouldUndoClipEntry(
            clipUndoStack[clipUndoStack.length - 1],
            actionHistory.peekUndo(),
          )
        ) {
          const entry = clipUndoStack[clipUndoStack.length - 1];

          // Undo 'property-change' = restore the beforeSnapshot
          // `!== undefined`, not truthiness: a null snapshot is a real state —
          // the clip having had no speed data, the engine having been empty — and
          // treating it as "nothing recorded" left those edits un-undoable.
          if (entry.action === 'property-change' && entry.beforeSnapshot !== undefined) {
            const restored = restoreClipFromSnapshot(entry.clipId, entry.type, entry.beforeSnapshot, entry.afterSnapshot);
            if (restored) {
              set({
                project: { ...get().project, modifiedAt: Date.now() },
                clipUndoStack: clipUndoStack.slice(0, -1),
                clipRedoStack: [...clipRedoStack, entry],
              });
              return { success: true };
            }
            // A member of a group whose clip the group's own undo already removed,
            // such as a sound on an inserted graphic. It has nothing left to restore;
            // falling through would undo an older, unrelated action in its place.
            if (entry.groupId) {
              set({
                clipUndoStack: clipUndoStack.slice(0, -1),
                clipRedoStack: [...clipRedoStack, entry],
              });
              return { success: true };
            }
          }
          // A property change that did not apply never goes on to the create path
          // below, which would delete its clip as if undoing the clip's creation.
          if (entry.action === 'property-change') {
            return unappliedStep(entry, "undo", "Its clip is no longer in this project.");
          }

          // Undo 'delete' = restore the clip from saved data (same ID, position, style, etc.)
          if (entry.action === 'delete') {
            let restored = false;
            if (entry.type === 'subtitle') {
              // Restore subtitle(s): beforeSnapshot = full array (captions track delete), clipData = single subtitle.
              // They go back with a captions track to show them, put back first when it
              // is gone: a save writes no captions track without captions.
              const currentProject = get().project;
              if (entry.beforeSnapshot && Array.isArray(entry.beforeSnapshot)) {
                // Captions track deletion — restore all subtitles and the track. In this
                // session the track's removal is the action stack's next undo. A step
                // back from the saved history has none (that stack is not saved), and
                // undoing whatever action was next there undid an unrelated edit: the
                // track is put back from the step instead.
                const pending = actionHistory.peekUndo()?.action;
                if (
                  !currentProject.timeline.tracks.some((t) => t.id === entry.trackId) &&
                  pending?.type === "track/remove" &&
                  (pending.params as { trackId?: string } | undefined)?.trackId === entry.trackId
                ) {
                  await actionExecutor.undo(currentProject);
                }
                const afterTrackRestore = get().project;
                const placed = tracksWithStepTrack(afterTrackRestore.timeline.tracks, entry);
                set({
                  project: {
                    ...afterTrackRestore,
                    timeline: {
                      ...afterTrackRestore.timeline,
                      ...(placed?.rebuilt ? { tracks: placed.tracks } : {}),
                      subtitles: entry.beforeSnapshot as any,
                    },
                    modifiedAt: Date.now(),
                  },
                  clipUndoStack: clipUndoStack.slice(0, -1),
                  clipRedoStack: [...clipRedoStack, entry],
                });
              } else {
                // Single subtitle deletion — restore it, and the captions track it was
                // shown on when there is none now (the last caption was deleted and saved).
                const tracks = currentProject.timeline.tracks;
                const placed = tracks.some((t) => t.type === "captions")
                  ? null
                  : tracksWithStepTrack(tracks, {
                      type: "subtitle",
                      trackId: entry.track?.id ?? `track-captions-${Date.now()}`,
                      track: entry.track,
                    });
                set({
                  project: {
                    ...currentProject,
                    timeline: {
                      ...currentProject.timeline,
                      ...(placed?.rebuilt ? { tracks: placed.tracks } : {}),
                      subtitles: [...currentProject.timeline.subtitles, entry.clipData as any],
                    },
                    modifiedAt: Date.now(),
                  },
                  clipUndoStack: clipUndoStack.slice(0, -1),
                  clipRedoStack: [...clipRedoStack, entry],
                });
              }
              return { success: true };
            }
            // The clip goes back on the track it was taken from, put back first when it
            // is gone (history-track.ts). Restored onto a missing track, a title was in
            // the engine but on no row, and the next save left it out.
            // A row removed with its clips (removeTrack) is one group, and its
            // removal is the action stack's next undo. A tie in time puts this
            // clip first; rebuilding the row here and then undoing the removal
            // left the row twice. The removal is undone first, as for captions.
            {
              const pending = actionHistory.peekUndo()?.action;
              const gone = entry.trackId || (entry.clipData as { trackId?: string } | undefined)?.trackId;
              if (
                gone &&
                !get().project.timeline.tracks.some((t) => t.id === gone) &&
                pending?.type === "track/remove" &&
                (pending.params as { trackId?: string } | undefined)?.trackId === gone
              ) {
                await actionExecutor.undo(get().project);
              }
            }
            const placed = tracksWithStepTrack(get().project.timeline.tracks, entry);
            if (!placed) {
              return unappliedStep(entry, "undo", "It does not say which track its clip was on.");
            }
            if (entry.type === 'shape') {
              const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
              if (graphicsEngine) {
                graphicsEngine.restoreShapeClip(entry.clipData as any);
                restored = true;
              }
            } else if (entry.type === 'text') {
              const titleEngine = useEngineStore.getState().getTitleEngine();
              if (titleEngine) {
                titleEngine.restoreTextClip(entry.clipData as any);
                restored = true;
              }
            } else if (entry.type === 'svg') {
              const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
              if (graphicsEngine) {
                graphicsEngine.restoreSVGClip(entry.clipData as any);
                restored = true;
              }
            } else if (entry.type === 'sticker') {
              const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
              if (graphicsEngine) {
                graphicsEngine.restoreStickerClip(entry.clipData as any);
                restored = true;
              }
            } else if (entry.type === 'lottie') {
              const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
              if (graphicsEngine) {
                graphicsEngine.restoreLottieClip(entry.clipData as any);
                restored = true;
              }
            } else if (entry.type === 'plugin') {
              const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
              if (graphicsEngine) {
                graphicsEngine.restorePluginClip(entry.clipData as any);
                restored = true;
              }
            }

            if (restored) {
              const now = get().project;
              set({
                // With the side-band record and blob entries the delete took, and
                // its track if that had to be put back.
                project: putEngineClipSideband(
                  {
                    ...now,
                    ...(placed.rebuilt ? { timeline: { ...now.timeline, tracks: placed.tracks } } : {}),
                    modifiedAt: Date.now(),
                  },
                  entry.clipId,
                  entry.sideband,
                ),
                clipUndoStack: clipUndoStack.slice(0, -1),
                clipRedoStack: [...clipRedoStack, entry],
              });
              return { success: true };
            }
            // Not on to the create path below: that would try to delete the clip.
            return unappliedStep(entry, "undo", "The part of the editor that holds its clip is not available.");
          }

          // Undo 'create' = delete the clip (original behavior)
          let deleted = false;

          // Dispatch to appropriate engine based on clip type, then remove from engines' internal state
          if (entry.type === "shape") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              deleted = graphicsEngine.deleteShapeClip(entry.clipId);
            }
          } else if (entry.type === "text") {
            const titleEngine = useEngineStore.getState().getTitleEngine();
            if (titleEngine) {
              deleted = titleEngine.deleteTextClip(entry.clipId);
            }
          } else if (entry.type === "svg") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              deleted = graphicsEngine.deleteSVGClip(entry.clipId);
            }
          } else if (entry.type === "sticker") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              deleted = graphicsEngine.deleteStickerClip(entry.clipId);
            }
          } else if (entry.type === "lottie") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              deleted = graphicsEngine.deleteLottieClip(entry.clipId);
            }
          } else if (entry.type === "plugin") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              deleted = graphicsEngine.deletePluginClip(entry.clipId);
            }
          }

          if (deleted) {
            // An undone create is a delete: a shape's record (made when it was
            // drawn) or one a save made goes too, and redo puts it back.
            const { project: pruned, taken: sideband } = takeEngineClipSideband(project, entry.clipId);
            // Move entry from undo to redo stack for redo support, pop from undo
            set({
              project: { ...pruned, modifiedAt: Date.now() },
              clipUndoStack: clipUndoStack.slice(0, -1),
              clipRedoStack: [...clipRedoStack, { ...entry, hadEmptyTrackUndo: false, sideband }],
            });

            // Check if the track is now empty and should also be undone
            const trackId = entry.trackId;
            const updatedProject = get().project;
            const track = updatedProject.timeline.tracks.find(t => t.id === trackId);

            if (track) {
              // Check if track has any remaining clips based on track type
              let trackHasClips = false;

              if (track.type === "text") {
                const titleEngine = useEngineStore.getState().getTitleEngine();
                const textClips = titleEngine?.getAllTextClips() || [];
                trackHasClips = textClips.some(c => c.trackId === trackId);
              } else if (track.type === "graphics") {
                const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
                const shapeClips = graphicsEngine?.getAllShapeClips() || [];
                const svgClips = graphicsEngine?.getAllSVGClips() || [];
                const stickerClips = graphicsEngine?.getAllStickerClips() || [];
                const pluginClips = graphicsEngine?.getAllPluginClips() || [];
                trackHasClips = [...shapeClips, ...svgClips, ...stickerClips, ...pluginClips].some(c => c.trackId === trackId);
              } else if (track.type === "video" || track.type === "audio" || track.type === "image") {
                // For video/audio/image tracks, check clips array directly
                trackHasClips = track.clips.length > 0;
              }

              // If track is empty, check if previous action was creating this track.
              // Not for a group member: the check goes by track type, so with the
              // group's own actions already undone it would take an older edit's
              // track/add, outside the group, and leave redo stuck on it.
              if (!trackHasClips && !entry.groupId) {
                const { actionHistory } = get();
                const lastEntry = actionHistory.peekUndo();
                const lastAction = lastEntry?.action;

                // Map clip entry type to track type
                type TrackType = "video" | "audio" | "image" | "text" | "graphics";
                const clipTypeToTrackType: Record<string, TrackType> = {
                  text: "text",
                  shape: "graphics",
                  svg: "graphics",
                  sticker: "graphics",
                };
                const expectedTrackType: TrackType = clipTypeToTrackType[entry.type] || (track.type as TrackType);
                const actionTrackType = lastAction?.params?.trackType as string | undefined;

                if (lastAction &&
                    lastAction.type === "track/add" &&
                    actionTrackType === expectedTrackType) {
                  // Also undo the track creation
                  const trackUndoResult = await actionExecutor.undo(get().project);
                  if (trackUndoResult.success) {
                    // Update the redo entry to indicate track was also undone
                    const updatedRedoStack = get().clipRedoStack;
                    if (updatedRedoStack.length > 0) {
                      const lastRedoEntry = updatedRedoStack[updatedRedoStack.length - 1];
                      set({
                        project: { ...get().project },
                        clipRedoStack: [
                          ...updatedRedoStack.slice(0, -1),
                          { ...lastRedoEntry, hadEmptyTrackUndo: true, trackType: expectedTrackType },
                        ],
                      });
                    }
                  }
                }
              }
            }

            return { success: true };
          }

          // A group member whose clip the group's own undo already took has nothing
          // left to delete, as for a property change above. Any other create whose
          // clip is gone cannot be undone; falling through to the action stack
          // would undo an older, unrelated edit in its place.
          if (entry.groupId) {
            set({
              clipUndoStack: clipUndoStack.slice(0, -1),
              clipRedoStack: [...clipRedoStack, entry],
            });
            return { success: true };
          }
          return unappliedStep(entry, "undo", "Its clip is no longer in this project.");
        }

        // Fall back to action executor for timeline operations, track changes, media operations, etc.
        const result = await actionExecutor.undo(project);
        if (result.success) {
          set({ project: { ...project } });
          syncEffectsBridgeFromProject();
          syncTransitionBridgeFromProject();
        }
        return result;
      },

      redoStep: async () => {
        // Same reasoning as undo: a pending edit would otherwise clear the redo
        // stack out from under this call.
        commitPendingClipHistory();
        const { project, actionExecutor, actionHistory, clipUndoStack, clipRedoStack } = get();

        // Inverse of undo: restore the clip from the redo stack by recreating it
        // with the saved clipData. Stack choice mirrors undo — see
        // shouldRedoClipEntry.
        if (
          shouldRedoClipEntry(
            clipRedoStack[clipRedoStack.length - 1],
            actionHistory.peekRedo(),
          )
        ) {
          const entry = clipRedoStack[clipRedoStack.length - 1];

          // Redo for 'property-change' = restore the afterSnapshot
          // See the undo side: `!== undefined` because null is a real state.
          if (entry.action === 'property-change' && entry.afterSnapshot !== undefined) {
            const restored = restoreClipFromSnapshot(entry.clipId, entry.type, entry.afterSnapshot, entry.beforeSnapshot);
            if (restored) {
              set({
                project: { ...get().project, modifiedAt: Date.now() },
                clipRedoStack: clipRedoStack.slice(0, -1),
                clipUndoStack: [...clipUndoStack, entry],
              });
              return { success: true };
            }
            // The redo side of a group member with no clip to restore: see undoStep.
            if (entry.groupId) {
              set({
                clipRedoStack: clipRedoStack.slice(0, -1),
                clipUndoStack: [...clipUndoStack, entry],
              });
              return { success: true };
            }
          }

          // Redo for 'delete' action = delete again
          if (entry.action === 'delete') {
            let deleted = false;
            if (entry.type === 'subtitle') {
              const currentProject = get().project;
              if (entry.beforeSnapshot && Array.isArray(entry.beforeSnapshot)) {
                // Redo captions track deletion — re-remove track and clear subtitles.
                // Through the action stack only when the track's removal is next there;
                // when undo put the track back from the step itself (see undoStep),
                // redoing whatever was next replayed an unrelated edit.
                const pending = actionHistory.peekRedo()?.action;
                if (
                  pending?.type === "track/remove" &&
                  (pending.params as { trackId?: string } | undefined)?.trackId === entry.trackId
                ) {
                  await actionExecutor.redo(currentProject);
                }
                const afterTrackRemove = get().project;
                set({
                  project: {
                    ...afterTrackRemove,
                    timeline: {
                      ...afterTrackRemove.timeline,
                      tracks: afterTrackRemove.timeline.tracks.filter((t) => t.id !== entry.trackId),
                      subtitles: [],
                    },
                    modifiedAt: Date.now(),
                  },
                  clipUndoStack: [...clipUndoStack, entry],
                  clipRedoStack: clipRedoStack.slice(0, -1),
                });
              } else {
                // Redo single subtitle deletion
                set({
                  project: {
                    ...currentProject,
                    timeline: {
                      ...currentProject.timeline,
                      subtitles: currentProject.timeline.subtitles.filter((s) => s.id !== entry.clipId),
                    },
                    modifiedAt: Date.now(),
                  },
                  clipUndoStack: [...clipUndoStack, entry],
                  clipRedoStack: clipRedoStack.slice(0, -1),
                });
              }
              return { success: true };
            } else if (entry.type === 'shape') {
              const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
              if (graphicsEngine) { deleted = graphicsEngine.deleteShapeClip(entry.clipId); }
            } else if (entry.type === 'text') {
              const titleEngine = useEngineStore.getState().getTitleEngine();
              if (titleEngine) { deleted = titleEngine.deleteTextClip(entry.clipId); }
            } else if (entry.type === 'svg') {
              const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
              if (graphicsEngine) { deleted = graphicsEngine.deleteSVGClip(entry.clipId); }
            } else if (entry.type === 'sticker') {
              const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
              if (graphicsEngine) { deleted = graphicsEngine.deleteStickerClip(entry.clipId); }
            } else if (entry.type === 'lottie') {
              const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
              if (graphicsEngine) { deleted = graphicsEngine.deleteLottieClip(entry.clipId); }
            } else if (entry.type === 'plugin') {
              const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
              if (graphicsEngine) { deleted = graphicsEngine.deletePluginClip(entry.clipId); }
            }
            if (deleted) {
              // The record and blob entries go again, as the delete took them.
              const { project: pruned, taken: sideband } = takeEngineClipSideband(get().project, entry.clipId);
              set({
                project: { ...pruned, modifiedAt: Date.now() },
                clipUndoStack: [...clipUndoStack, { ...entry, sideband }],
                clipRedoStack: clipRedoStack.slice(0, -1),
              });
              return { success: true };
            }
          }

          // Redo for 'create' action = recreate (original behavior)
          let restored = false;
          let newTrackId: string | undefined;

          // Only a create is replayed by putting the clip back. A property-change
          // that reached here failed its own restore, and the create path would
          // resurrect it from `clipData` — which for those entries is the state
          // *before* the edit, so redo would have moved the clip backwards.
          if (entry.action !== "create") {
            return unappliedStep(
              entry,
              "redo",
              "It no longer applies to this project.",
              `Could not redo "${describeClipHistoryEntry(entry.type, entry.action)}" (clip ${entry.clipId}) — it no longer applies to this project.`,
            );
          }

          // If the track was also undone, put it back before the clip — but only
          // if it is actually still gone. The track's own action entry is older
          // than this one, so a redo walk replays it as its own step first, and
          // redoing the action stack again here either consumed an unrelated
          // entry or, on an empty stack, returned "Nothing to redo" while this
          // clip was still sitting in clipRedoStack. That is what made redo look
          // broken after every editor_add_shape: canRedo stayed true, redoCount
          // stayed above zero, and no further step would ever apply.
          if (entry.hadEmptyTrackUndo && entry.trackType) {
            const trackIsBack = () =>
              get().project.timeline.tracks.some((t) => t.id === entry.trackId);

            if (!trackIsBack()) {
              const pending = actionHistory.peekRedo()?.action;
              const pendingTrackType = pending?.params?.trackType as
                | string
                | undefined;
              if (
                pending?.type === "track/add" &&
                pendingTrackType === entry.trackType
              ) {
                const trackRedoResult = await actionExecutor.redo(get().project);
                if (!trackRedoResult.success) {
                  return trackRedoResult;
                }
                set({ project: { ...get().project } });
              }
            }

            if (!trackIsBack()) {
              // The track add is not where this entry expected it. Fall back to
              // the newest track of the right type rather than restoring the
              // clip onto a track id that matches nothing.
              const tracksOfType = get().project.timeline.tracks.filter(
                (t) => t.type === entry.trackType,
              );
              // With none, the track itself is put back, below.
              newTrackId = tracksOfType[tracksOfType.length - 1]?.id;
            }
          }

          // Use the new track ID if track was recreated, otherwise use original
          const targetTrackId = newTrackId || entry.trackId;
          // A track still gone is put back as the step knows it, under the same id
          // (history-track.ts), so the clip does not land on a track id that matches
          // nothing: out of the timeline and out of the next save. A create's step
          // back from the saved history names the track the clip was made on, which
          // a save leaves out once nothing is on it.
          const placed = tracksWithStepTrack(get().project.timeline.tracks, {
            ...entry,
            trackId: targetTrackId,
            clipData: { ...(entry.clipData as object), trackId: targetTrackId },
          });
          if (!placed) {
            return unappliedStep(
              entry,
              "redo",
              "Its track is gone, and the step does not say what it was.",
              `Could not redo "${describeClipHistoryEntry(entry.type, entry.action)}" (clip ${entry.clipId}) — its track is gone and the step does not say what it was.`,
            );
          }

          // Put the clip back under its ORIGINAL id, via the same restore path
          // undo uses for a delete. Re-creating it instead minted a fresh id, so
          // this entry — and every later entry naming the same clip — pointed at
          // a clip that no longer existed: the next undo could not delete it, and
          // redoing a property change on it failed and reported "Nothing to redo".
          const restoredData = { ...(entry.clipData as object), trackId: targetTrackId };
          if (entry.type === "shape") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              const shapeData = restoredData as ShapeClip;
              graphicsEngine.restoreShapeClip(shapeData);
              // The export reads shapes from the side-band, not the engine, so a
              // redone shape that skipped this rendered as if it were still gone.
              set({ project: withShapeSideband(get().project, shapeData) });
              restored = true;
            }
          } else if (entry.type === "text") {
            const titleEngine = useEngineStore.getState().getTitleEngine();
            if (titleEngine) {
              titleEngine.restoreTextClip(restoredData as TextClip);
              restored = true;
            }
          } else if (entry.type === "svg") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              graphicsEngine.restoreSVGClip(restoredData as SVGClip);
              restored = true;
            }
          } else if (entry.type === "sticker") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              graphicsEngine.restoreStickerClip(restoredData as StickerClip);
              restored = true;
            }
          } else if (entry.type === "lottie") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              graphicsEngine.restoreLottieClip(restoredData as LottieClip);
              restored = true;
            }
          } else if (entry.type === "plugin") {
            const graphicsEngine = useEngineStore
              .getState()
              .getGraphicsEngine();
            if (graphicsEngine) {
              graphicsEngine.restorePluginClip(restoredData as PluginClip);
              restored = true;
            }
          }

          if (restored) {
            // Update the entry with new track ID for future undo/redo
            const updatedEntry = newTrackId
              ? { ...entry, trackId: newTrackId, clipData: { ...entry.clipData, trackId: newTrackId } }
              : entry;

            // Move entry from redo back to undo stack, pop from redo. The
            // record the undo took comes back with the clip, and its track
            // when that had to be put back.
            const now = get().project;
            set({
              project: putEngineClipSideband(
                {
                  ...now,
                  ...(placed.rebuilt ? { timeline: { ...now.timeline, tracks: placed.tracks } } : {}),
                  modifiedAt: Date.now(),
                },
                entry.clipId,
                entry.sideband,
                { trackId: newTrackId },
              ),
              clipUndoStack: [...clipUndoStack, updatedEntry],
              clipRedoStack: clipRedoStack.slice(0, -1),
            });
            return { success: true };
          }

          // The clip stack held the next edit and it could not be replayed. Say
          // so: falling through to the action executor reported "Nothing to redo"
          // from an empty action stack while clipRedoStack was still full, which
          // read as redo being broken rather than this one entry being unusable.
          return unappliedStep(
            entry,
            "redo",
            "The part of the editor that holds its clip is not available.",
            `Could not redo "${describeClipHistoryEntry(entry.type, entry.action)}" (clip ${entry.clipId}). Its clip or engine is no longer available, so the rest of the redo stack cannot be replayed either.`,
          );
        }

        // Fall back to action executor for timeline operations
        const result = await actionExecutor.redo(project);
        if (result.success) {
          set({ project: { ...project } });
          syncEffectsBridgeFromProject();
          syncTransitionBridgeFromProject();
        }
        return result;
      },

      canUndo: () => {
        const { actionHistory, clipUndoStack } = get();
        // Check both undo sources: clip-specific stack takes precedence, then global action history
        return clipUndoStack.length > 0 || actionHistory.canUndo();
      },

      canRedo: () => {
        const { actionHistory, clipRedoStack } = get();
        // Check both redo sources: clip-specific stack takes precedence, then global action history
        return clipRedoStack.length > 0 || actionHistory.canRedo();
      },

      getHistoryTimeline: () => {
        const { actionHistory, clipUndoStack, clipRedoStack } = get();
        const openLineage = getOpenTemplateLineage();
        const undone = new Set(openLineage.undoneKeys);
        const prefix = lineageHistoryPrefix(openLineage.lineage).map((row, index) => ({
          index,
          timestamp: row.timestamp,
          description: row.description,
          source: "lineage" as const,
          kind: row.kind,
          parentTemplateId: row.parentTemplateId,
          mergeKey: row.key,
          mergeFrom: row.from,
          mergeValue: row.value,
          applied: row.kind !== "merge-apply" || !undone.has(row.key ?? ""),
          isCurrent: false,
        }));
        const fromClip = (entries: readonly ClipHistoryEntry[]) =>
          entries.map((entry) => ({
            timestamp: entry.timestamp,
            description: describeClipHistoryEntry(entry.type, entry.action),
            kind: entry.type,
            groupId: entry.groupId,
            groupLabel: entry.groupId
              ? actionHistory.getGroupDescription(entry.groupId)
              : undefined,
          }));
        const fromAction = (entries: readonly HistoryEntry[]) =>
          entries.map((entry) => ({
            timestamp: entry.timestamp,
            description: entry.description,
            kind: entry.action.type,
            groupId: entry.groupId,
            groupLabel: entry.groupId
              ? actionHistory.getGroupDescription(entry.groupId)
              : undefined,
          }));

        const tail = mergeHistoryTimeline({
          clipApplied: fromClip(clipUndoStack),
          // A redo stack is ordered by when each edit was UNDONE, so it runs
          // newest-first; ActionHistory hands its undone side over oldest-first.
          // Reversed here so both arrive in the same order and the merge's
          // same-millisecond tie-break has a true chronology to preserve —
          // otherwise an undone create/edit pair listed the edit first, and
          // "restore index" walked into replaying the edit before the create.
          clipUndone: fromClip([...clipRedoStack].reverse()),
          actionApplied: fromAction(
            actionHistory.getDisplayHistory().map((row) => row.entry),
          ),
          actionUndone: fromAction(actionHistory.getDisplayRedoHistory()),
        }).map((entry, i) => ({
          ...entry,
          index: prefix.length + i,
          isCurrent: entry.isCurrent,
        }));
        if (prefix.length > 0 && tail.every((e) => !e.isCurrent)) {
          prefix[prefix.length - 1] = { ...prefix[prefix.length - 1]!, isCurrent: true };
        }
        return [...prefix, ...tail];
      },

      jumpToHistoryIndex: async (index: number) => {
        // A pending debounced edit is not on any stack yet, so it would neither be
        // reverted by the walk nor land in the right place afterwards.
        commitPendingClipHistory();
        const timeline = get().getHistoryTimeline();
        const target = timeline[index];
        if (!target) {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: `No history entry at index ${index} (history holds ${timeline.length})`,
            },
          };
        }
        if (target.source === "lineage") {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message:
                "Lineage rows are not undo-stack jumps. Open the parent, unfork the row, or undo a merge-apply on this fork.",
            },
          };
        }
        return walkHistoryTo(get, target.timestamp, timeline.length);
      },

      restoreHistorySnapshot: async (snapshotId: string) => {
        commitPendingClipHistory();
        const snapshot = get().actionHistory.getSnapshot(snapshotId);
        if (!snapshot) {
          return {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: `No snapshot ${snapshotId}`,
            },
          };
        }
        return walkHistoryTo(
          get,
          snapshot.timestamp,
          get().getHistoryTimeline().length,
        );
      },

      // Execute arbitrary action
      executeAction: async (action: Action) => {
        const { project, actionExecutor } = get();
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
        }
        return result;
      },

      // Computed values
      getTimelineDuration: () => {
        const { project } = get();
        return calculateTimelineDuration(project);
      },

      // Auto-save methods
      initializeAutoSave: async () => {
        await initializeAutoSave();

        // Also the point where an editor session begins on a project that was
        // never loaded from disk (a new project), which sees no hydrate call.
        startEngineHistory();

        // Idempotent: both EditorInterface's mount and an MCP editor_begin call
        // this, and a second call must not register a second dirty subscriber (or
        // a second settings subscriber) for every mount.
        if (autoSaveWired) {
          autoSaveManager.start(getAutoSaveProject);
          return;
        }
        autoSaveWired = true;

        // Settings → General owns the toggle and the interval. Apply them before
        // starting, and follow later changes: the panel used to write both to a
        // store nothing read, so switching auto-save off changed nothing.
        const applyAutoSaveSettings = (s: {
          autoSave: boolean;
          autoSaveInterval: number;
        }) => {
          autoSaveManager.configure({
            enabled: s.autoSave,
            interval: Math.max(1, s.autoSaveInterval) * 60_000,
          });
        };
        applyAutoSaveSettings(useSettingsStore.getState());
        useSettingsStore.subscribe(
          (s) => ({ autoSave: s.autoSave, autoSaveInterval: s.autoSaveInterval }),
          applyAutoSaveSettings,
          {
            equalityFn: (a, b) =>
              a.autoSave === b.autoSave &&
              a.autoSaveInterval === b.autoSaveInterval,
          },
        );

        autoSaveManager.start(getAutoSaveProject);

        // Subscribe to project state changes to mark as dirty for auto-save
        // Uses Zustand's subscribeWithSelector middleware to detect changes to project object only
        // Trigger auto-save when any project field changes (timeline, media, settings, etc.)
        useProjectStore.subscribe(
          (state) => state.project,
          () => {
            autoSaveManager.markDirty();
          },
        );
      },

      checkForRecovery: async () => {
        const { project } = get();
        return autoSaveManager.checkForRecovery(project.id);
      },

      recoverFromAutoSave: async (saveId: string) => {
        const recoveredProject = await autoSaveManager.recover(saveId);
        if (recoveredProject) {
          const storedMedia = await loadProjectMedia(recoveredProject.id);
          const blobMap = new Map(storedMedia.map((m) => [m.id, m.blob]));

          const restoredItems = await Promise.all(
            recoveredProject.mediaLibrary.items.map((item) =>
              restoreMediaItem(item, blobMap.get(item.id)),
            ),
          );

          const projectWithMedia: Project = {
            ...recoveredProject,
            mediaLibrary: {
              ...recoveredProject.mediaLibrary,
              items: restoredItems,
            },
          };

          const titleEngine = useEngineStore.getState().getTitleEngine();
          const graphicsEngine = useEngineStore.getState().getGraphicsEngine();

          if (titleEngine && recoveredProject.textClips) {
            titleEngine.loadTextClips(recoveredProject.textClips);
          }
          if (graphicsEngine) {
            if (recoveredProject.shapeClips) {
              graphicsEngine.loadShapeClips(recoveredProject.shapeClips);
            }
            if (recoveredProject.svgClips) {
              graphicsEngine.loadSVGClips(recoveredProject.svgClips);
            }
            if (recoveredProject.stickerClips) {
              graphicsEngine.loadStickerClips(recoveredProject.stickerClips);
            }
            if (recoveredProject.lottieClips) {
              graphicsEngine.loadLottieClips(recoveredProject.lottieClips);
            }
            if (recoveredProject.pluginClips) {
              graphicsEngine.loadPluginClips(recoveredProject.pluginClips);
            }
          }

          hydrateEnginesFromProject(recoveredProject);
          clearLayerBitmapCache();
          adoptPhotoProjectsFromEngine();
          startEngineHistory();

          const newHistory = new ActionHistory();
          const newExecutor = new ActionExecutor(newHistory);
          wireHistory(newHistory);
          set({
            project: projectWithMedia,
            actionHistory: newHistory,
            actionExecutor: newExecutor,
            clipUndoStack: [],
            clipRedoStack: [],
            error: null,
          });

          await projectManager.addToRecent(projectWithMedia);
          return true;
        }
        return false;
      },

      forceSave: async () => {
        const { project } = get();
        const titleEngine = useEngineStore.getState().getTitleEngine();
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();

        const fullProject: Project = {
          ...project,
          textClips: titleEngine?.getAllTextClips() || [],
          shapeClips: graphicsEngine?.getAllShapeClips() || [],
          svgClips: graphicsEngine?.getAllSVGClips() || [],
          stickerClips: graphicsEngine?.getAllStickerClips() || [],
          lottieClips: graphicsEngine?.getAllLottieClips() || [],
          pluginClips: graphicsEngine?.getAllPluginClips() || [],
          ...collectEngineProjectState(),
        };
        await autoSaveManager.forceSave(fullProject);
      },

      getFullProject: (): Project => {
        const { project } = get();
        const titleEngine = useEngineStore.getState().getTitleEngine();
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();

        return {
          ...project,
          textClips: titleEngine?.getAllTextClips() || [],
          shapeClips: graphicsEngine?.getAllShapeClips() || [],
          svgClips: graphicsEngine?.getAllSVGClips() || [],
          stickerClips: graphicsEngine?.getAllStickerClips() || [],
          lottieClips: graphicsEngine?.getAllLottieClips() || [],
          pluginClips: graphicsEngine?.getAllPluginClips() || [],
          ...collectEngineProjectState(),
        };
      },

      // Text clip actions

      /**
       * Create a new text clip with default styling
       * Create text clips using TitleEngine with default styling
       */
      createTextClip: (
        trackId: string,
        startTime: number,
        text: string,
        duration: number = 5,
        style?: Partial<TextStyle>,
      ) => {
        const titleEngine = useEngineStore.getState().titleEngine;
        if (!titleEngine) {
          console.error("TitleEngine not available yet");
          return null;
        }

        const { project } = get();
        const track = project.timeline.tracks.find((t) => t.id === trackId);
        if (!track) {
          console.error(`Track ${trackId} not found`);
          return null;
        }

        const textClip = titleEngine.createTextClip({
          trackId,
          startTime,
          text,
          duration,
          style,
        });

        // Push to undo stack for undo support (separate from main timeline undo/redo)
        // This prevents text clip creation from being conflated with timeline operations
        const { clipUndoStack } = get();
        const historyEntry: ClipHistoryEntry = {
          type: "text",
          action: "create",
          clipId: textClip.id,
          trackId,
          clipData: { ...textClip }, // Store full clip data for redo reconstruction
          timestamp: Date.now(),
        };

        set({
          project: {
            ...project,
            modifiedAt: Date.now(), // Mark project as modified
          },
          clipUndoStack: [...clipUndoStack, historyEntry], // Push entry to undo stack
          clipRedoStack: [], // Clear redo stack since new action clears future history
        });

        return textClip;
      },

      /**
       * Update text content in real-time
       * Update text content and style
       */
      updateTextContent: (clipId: string, text: string) => {
        beginPropertySnapshot(clipId);
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          console.error("TitleEngine not initialized");
          return null;
        }

        const updatedClip = titleEngine.updateText(clipId, text);
        if (updatedClip) {
          set({ project: { ...get().project, modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      /**
       * Update text style
       * Update text content and style
       */
      updateTextStyle: (clipId: string, style: Partial<TextStyle>) => {
        beginPropertySnapshot(clipId);
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          console.error("TitleEngine not initialized");
          return null;
        }

        const updatedClip = titleEngine.updateStyle(clipId, style);
        if (updatedClip) {
          set({ project: { ...get().project, modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      updateTextRuns: (clipId, styledRuns) => {
        beginPropertySnapshot(clipId);
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          console.error("TitleEngine not initialized");
          return null;
        }
        const updatedClip = titleEngine.updateTextClip(clipId, { styledRuns });
        if (updatedClip) {
          set({ project: { ...get().project, modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      /**
       * Update text animation preset
       * Apply text animation presets
       */
      updateTextAnimation: (clipId: string, animation: TextAnimation) => {
        beginPropertySnapshot(clipId);
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          console.error("TitleEngine not initialized");
          return null;
        }

        const updatedClip = titleEngine.updateTextClip(clipId, { animation });
        if (updatedClip) {
          // Trigger re-render by updating project state
          set({ project: { ...get().project } });
        }
        return updatedClip || null;
      },

      /**
       * Update text clip transform (position, scale, rotation)
       * Text Overlay System
       */
      updateTextTransform: (clipId: string, transform: Partial<Transform>) => {
        beginPropertySnapshot(clipId);
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          console.error("TitleEngine not initialized");
          return null;
        }

        const updatedClip = titleEngine.updateTextClip(clipId, { transform });
        if (updatedClip) {
          set({ project: { ...get().project, modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      /**
       * Get a text clip by ID
       */
      getTextClip: (clipId: string) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          return undefined;
        }
        return titleEngine.getTextClip(clipId);
      },

      /**
       * Get all text clips
       */
      getAllTextClips: () => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          return [];
        }
        return titleEngine.getAllTextClips();
      },

      /**
       * Update text clip keyframes for entry/exit transitions
       */
      updateTextClipKeyframes: (clipId: string, keyframes: Keyframe[]) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          console.error("TitleEngine not initialized");
          return null;
        }

        // A text clip lives in the TitleEngine, not on the timeline, so the
        // executor's keyframe actions cannot reach it. The clip snapshot can:
        // it clones the engine's clip whole, keyframes included.
        beginPropertySnapshot(clipId);
        const updatedClip = titleEngine.updateTextClip(clipId, { keyframes });
        if (updatedClip) {
          set({ project: { ...get().project, modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      /**
       * Same story as text: these clips live in the GraphicsEngine. The Entry/Exit
       * panel used to reach in and assign `keyframes` on the engine's own object,
       * which recorded nothing and left the animation un-undoable.
       */
      updateGraphicClipKeyframes: (clipId: string, keyframes: Keyframe[]) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return false;
        }

        beginPropertySnapshot(clipId);
        const updated = graphicsEngine.getShapeClip(clipId)
          ? graphicsEngine.updateShapeClip(clipId, { keyframes })
          : graphicsEngine.getSVGClip(clipId)
            ? graphicsEngine.updateSVGClip(clipId, { keyframes })
            : graphicsEngine.getStickerClip(clipId)
              ? graphicsEngine.updateStickerClip(clipId, { keyframes })
              : graphicsEngine.getPluginClip(clipId)
                ? graphicsEngine.updatePluginClip(clipId, { keyframes })
                : graphicsEngine.getLottieClip(clipId)
                  ? graphicsEngine.updateLottieClip(clipId, { keyframes })
                  : undefined;
        if (!updated) return false;

        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return true;
      },

      updateEngineClipTiming: (
        clipId: string,
        timing: { startTime?: number; duration?: number },
      ) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        const titleEngine = useEngineStore.getState().getTitleEngine();

        beginPropertySnapshot(clipId);
        const updated = titleEngine?.getTextClip(clipId)
          ? titleEngine.updateTextClip(clipId, timing)
          : graphicsEngine?.getShapeClip(clipId)
            ? graphicsEngine.updateShapeClip(clipId, timing)
            : graphicsEngine?.getSVGClip(clipId)
              ? graphicsEngine.updateSVGClip(clipId, timing)
              : graphicsEngine?.getStickerClip(clipId)
                ? graphicsEngine.updateStickerClip(clipId, timing)
                : graphicsEngine?.getPluginClip(clipId)
                  ? graphicsEngine.updatePluginClip(clipId, timing)
                  : graphicsEngine?.getLottieClip(clipId)
                    ? graphicsEngine.updateLottieClip(clipId, timing)
                    : undefined;
        if (!updated) return false;

        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return true;
      },

      // Text animation actions

      /**
       * Apply text animation preset to a text clip
       * Apply text animation presets (typewriter, fade, slide, bounce, scale, rotate, wave)
       */
      applyTextAnimationPreset: (
        clipId: string,
        preset: import("@actioneditor/core").TextAnimationId,
        inDuration: number = 0.5,
        outDuration: number = 0.5,
        params?: Partial<TextAnimationParams>,
      ) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          return null;
        }

        const animation = textAnimationEngine.createAnimationPreset(
          preset,
          inDuration,
          outDuration,
          params,
        );

        // Undo restores the previous preset, or none at all if the clip had none.
        beginPropertySnapshot(clipId);
        const updatedClip = titleEngine.updateTextClip(clipId, { animation });

        if (updatedClip) {
          const { project } = get();
          set({ project: { ...project, modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      /**
       * Get available animation presets
       * Text animation presets
       */
      getAvailableAnimationPresets: () => {
        return textAnimationEngine.getAvailablePresets();
      },

      // Subtitle actions - subtitles live on dedicated "captions" tracks

      /**
       * Add a subtitle to the timeline on a dedicated Captions track
       */
      addSubtitle: async (subtitle) => {
        const { project, addTrack } = get();

        // Find or create a captions track
        let captionsTrack = project.timeline.tracks.find(
          (t) => t.type === "captions"
        );

        if (!captionsTrack) {
          const result = await addTrack("captions");
          if (!result?.success) return;

          const updatedProject = get().project;
          captionsTrack = updatedProject.timeline.tracks.find(
            (t) => t.type === "captions"
          );
        }

        if (!captionsTrack) return;

        const before = get().project.timeline.subtitles;
        // Add to the subtitles array (canonical store for subtitle data)
        set((state) => ({
          project: addSubtitleToProject(state.project, subtitle),
        }));
        pushTimelineListEntry("subtitles", before);
      },

      addSubtitles: async (subtitles) => {
        if (subtitles.length === 0) return;

        // The track has to exist before the batch, since creating it is itself a
        // recorded action and would land in the middle of the cues.
        const { addTrack } = get();
        if (!get().project.timeline.tracks.some((t) => t.type === "captions")) {
          const result = await addTrack("captions");
          if (!result?.success) return;
        }

        const before = get().project.timeline.subtitles;
        set((state) => ({
          project: subtitles.reduce(
            (project, subtitle) => addSubtitleToProject(project, subtitle),
            state.project,
          ),
        }));
        // One entry for the whole batch, holding the list either side of it.
        pushTimelineListEntry("subtitles", before);
      },

      /**
       * Remove a subtitle from the timeline
       */
      removeSubtitle: (subtitleId) => {
        const { project, clipUndoStack } = get();
        // Save the subtitle data for undo before removing
        const removedSubtitle = project.timeline.subtitles.find((s) => s.id === subtitleId);
        if (removedSubtitle) {
          const entry: ClipHistoryEntry = {
            type: "subtitle",
            action: "delete",
            clipId: subtitleId,
            trackId: "subtitles",
            clipData: removedSubtitle as any,
            timestamp: Date.now(),
            // The captions track it showed on, for undo to put back if the last
            // caption's delete was saved (a save writes no empty captions track).
            ...recordStepTrack(
              project.timeline.tracks,
              project.timeline.tracks.find((t) => t.type === "captions")?.id,
            ),
          };
          set({
            project: {
              ...project,
              timeline: {
                ...project.timeline,
                subtitles: project.timeline.subtitles.filter((s) => s.id !== subtitleId),
              },
            },
            clipUndoStack: [...clipUndoStack, entry],
            clipRedoStack: [],
          });
        } else {
          set((state) => ({
            project: {
              ...state.project,
              timeline: {
                ...state.project.timeline,
                subtitles: state.project.timeline.subtitles.filter((s) => s.id !== subtitleId),
              },
            },
          }));
        }
      },

      removeSubtitles: (subtitleIds) => {
        if (subtitleIds.length === 0) return;
        const ids = new Set(subtitleIds);
        const before = get().project.timeline.subtitles;
        if (!before.some((s) => ids.has(s.id))) return;
        set((state) => ({
          project: {
            ...state.project,
            timeline: {
              ...state.project.timeline,
              subtitles: state.project.timeline.subtitles.filter(
                (s) => !ids.has(s.id),
              ),
            },
            modifiedAt: Date.now(),
          },
        }));
        pushTimelineListEntry("subtitles", before);
      },

      /**
       * Update a subtitle
       */
      updateSubtitle: (subtitleId, updates) => {
        // Snapshot for undo before mutation
        beginPropertySnapshot(subtitleId);
        set((state) => ({
          project: {
            ...state.project,
            timeline: {
              ...state.project.timeline,
              subtitles: state.project.timeline.subtitles.map((s) =>
                s.id === subtitleId ? { ...s, ...updates } : s,
              ),
            },
          },
        }));
      },

      /**
       * Update every subtitle in a caption block (all chunks sharing the anchor
       * subtitle's captionGroupId). When the anchor has no group id, only that
       * subtitle is updated. Block-level edits (e.g. free-drag placement) use this
       * so the whole caption moves together and regroups into one clip on export.
       */
      updateCaptionGroup: (anchorSubtitleId, updates) => {
        beginPropertySnapshot(anchorSubtitleId);
        set((state) => {
          const anchor = state.project.timeline.subtitles.find(
            (s) => s.id === anchorSubtitleId,
          );
          const groupId = anchor?.captionGroupId;
          const inGroup = (s: import("@actioneditor/core").Subtitle) =>
            groupId ? s.captionGroupId === groupId : s.id === anchorSubtitleId;
          return {
            project: {
              ...state.project,
              timeline: {
                ...state.project.timeline,
                subtitles: state.project.timeline.subtitles.map((s) =>
                  inGroup(s) ? { ...s, ...updates } : s,
                ),
              },
            },
          };
        });
      },

      /**
       * Get a subtitle by ID
       */
      getSubtitle: (subtitleId) => {
        return get().project.timeline.subtitles.find(
          (s) => s.id === subtitleId,
        );
      },

      importSRT: async (srtContent: string) => {
        const subtitleEngine = await useEngineStore
          .getState()
          .getSubtitleEngine();

        const { project } = get();
        const before = project.timeline.subtitles;
        const { timeline, result } = subtitleEngine.importSRT(
          project.timeline,
          srtContent,
        );

        if (result.success) {
          // Auto-create a captions track if none exists
          const hasCaptionsTrack = timeline.tracks.some(
            (t: { type: string }) => t.type === "captions",
          );
          const tracks = hasCaptionsTrack
            ? timeline.tracks
            : [
                ...timeline.tracks,
                {
                  id: `captions-track-${Date.now()}`,
                  name: "Captions 1",
                  type: "captions" as const,
                  clips: [],
                  transitions: [],
                  locked: false,
                  hidden: false,
                  muted: false,
                  solo: false,
                },
              ];
          set({
            project: {
              ...project,
              timeline: { ...timeline, tracks },
              modifiedAt: Date.now(),
            },
          });
          // An import replaces the whole cue list, so it is recorded as one
          // list-level step rather than one per cue.
          pushTimelineListEntry("subtitles", before);
          return { success: true, errors: [] };
        } else {
          const errorMessages = result.errors.map(
            (err: { line: number; message: string }) =>
              `Line ${err.line}: ${err.message}`,
          );
          return { success: false, errors: errorMessages };
        }
      },

      exportSRT: async () => {
        const subtitleEngine = await useEngineStore
          .getState()
          .getSubtitleEngine();
        const { project } = get();
        return subtitleEngine.exportSRT(project.timeline);
      },

      applySubtitleStylePreset: async (presetName: string) => {
        const subtitleEngine = await useEngineStore
          .getState()
          .getSubtitleEngine();

        const { project } = get();
        const before = project.timeline.subtitles;
        const result = subtitleEngine.applyStylePreset(
          project.timeline,
          presetName,
        );

        if ("error" in result) {
          console.error(result.error);
          return false;
        }

        set({
          project: {
            ...project,
            timeline: result.timeline,
            modifiedAt: Date.now(),
          },
        });
        pushTimelineListEntry("subtitles", before);
        return true;
      },

      getSubtitleStylePresets: async () => {
        const subtitleEngine = await useEngineStore
          .getState()
          .getSubtitleEngine();
        return subtitleEngine.getStylePresets();
      },

      // Marker actions

      addMarker: (time, label = "Marker", color = "#3b82f6") => {
        const before = get().project.timeline.markers;
        const newMarker: import("@actioneditor/core").Marker = {
          id: `marker-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
          time,
          label,
          color,
        };
        set((state) => ({
          project: {
            ...state.project,
            timeline: {
              ...state.project.timeline,
              markers: [...state.project.timeline.markers, newMarker],
            },
            // Markers are part of the saved project, so an added marker has to mark
            // it dirty or autosave will not pick the change up.
            modifiedAt: Date.now(),
          },
        }));
        pushTimelineListEntry("markers", before);
        return newMarker;
      },

      removeMarker: (markerId) => {
        const before = get().project.timeline.markers;
        set((state) => ({
          project: {
            ...state.project,
            timeline: {
              ...state.project.timeline,
              markers: state.project.timeline.markers.filter(
                (m) => m.id !== markerId,
              ),
            },
            modifiedAt: Date.now(),
          },
        }));
        pushTimelineListEntry("markers", before);
      },

      updateMarker: (markerId, updates) => {
        const before = get().project.timeline.markers;
        set((state) => ({
          project: {
            ...state.project,
            timeline: {
              ...state.project.timeline,
              markers: state.project.timeline.markers.map((m) =>
                m.id === markerId ? { ...m, ...updates } : m,
              ),
            },
            modifiedAt: Date.now(),
          },
        }));
        pushTimelineListEntry("markers", before);
      },

      getMarker: (markerId) => {
        const state = get();
        return state.project.timeline.markers.find((m) => m.id === markerId);
      },

      getMarkers: () => {
        const state = get();
        return state.project.timeline.markers;
      },

      // 3D scene actions

      addScene3DTrack: async (position?: number) => {
        const before = new Set(get().project.timeline.tracks.map((t) => t.id));
        const result = await get().addTrack("scene3d", position);
        if (!result.success) return null;

        // The new row by id: with a position it is not the last one, and the
        // last empty scene row could be an older one.
        const { project } = get();
        const track = project.timeline.tracks.find((t) => !before.has(t.id));
        if (!track) return null;

        return get().createSceneClip(track.id, {
          duration: Math.max(1, project.timeline.duration || 10),
          name: track.name,
        });
      },

      addObject3DTrack: async () => {
        const scenes = sceneEngine.getAllSceneClips();
        const result = await get().addTrack("object3d");
        if (!result.success) return null;

        const { project } = get();
        const track = [...project.timeline.tracks]
          .reverse()
          .find(
            (t) =>
              t.type === "object3d" &&
              sceneEngine.getObjectClipsForTrack(t.id).length === 0,
          );
        if (!track) return null;

        const scene = scenes.length === 1 ? scenes[0] : undefined;
        return get().createObject3DClip(
          track.id,
          scene?.id ?? "",
          { kind: "primitive", primitive: "box", color: "#4f9cf9" },
          {
            startTime: scene?.startTime ?? 0,
            duration: scene?.duration ?? Math.max(1, project.timeline.duration || 10),
            name: track.name,
          },
        );
      },

      addObject3DClipFromMedia: async (mediaId, name, startTime) => {
        // `.vrm` carries a humanoid rig and mouth shapes, so it goes in as an
        // avatar — that is what makes it lip-syncable rather than scenery.
        const source: Object3DClip["source"] = /\.vrm$/i.test(name)
          ? { kind: "avatar", mediaId }
          : { kind: "glb", mediaId };

        let scene = sceneEngine.getAllSceneClips()[0];
        if (!scene) {
          // In front of the footage, or the model is hidden behind it: a new
          // scene is transparent but for its objects.
          const created = await get().addScene3DTrack(
            contentRowInsertIndex(get().project.timeline.tracks, "scene3d"),
          );
          if (!created) return null;
          scene = created;
        }

        const result = await get().addTrack("object3d");
        if (!result.success) return null;

        const track = [...get().project.timeline.tracks]
          .reverse()
          .find(
            (t) =>
              t.type === "object3d" &&
              sceneEngine.getObjectClipsForTrack(t.id).length === 0,
          );
        if (!track) return null;

        // A drop at a time: the object starts there, and the scene, which
        // draws nothing but its objects, widens to hold at least five seconds
        // of it (timeline/timeline-drops.ts).
        let start = scene.startTime;
        let end = scene.startTime + scene.duration;
        if (startTime !== undefined) {
          start = Math.max(0, startTime);
          const sceneStart = Math.min(scene.startTime, start);
          const sceneEnd = Math.max(end, start + 5);
          if (sceneStart !== scene.startTime || sceneEnd !== end) {
            get().updateSceneClip(scene.id, { startTime: sceneStart, duration: sceneEnd - sceneStart });
          }
          end = sceneEnd;
        }

        return get().createObject3DClip(
          track.id,
          scene.id,
          source,
          {
            startTime: start,
            duration: end - start,
            name: name.replace(/\.(glb|gltf|vrm)$/i, ""),
          },
        );
      },

      createSceneClip: (trackId, params) => {
        const { project } = get();
        if (!project.timeline.tracks.some((t) => t.id === trackId)) {
          console.error(`[project-store] Track ${trackId} not found`);
          return null;
        }
        const clip = sceneEngine.createSceneClip({ trackId, ...params });
        set({ project: { ...project, modifiedAt: Date.now() } });
        return clip;
      },

      createObject3DClip: (trackId, sceneId, source, params) => {
        const { project } = get();
        if (!project.timeline.tracks.some((t) => t.id === trackId)) {
          console.error(`[project-store] Track ${trackId} not found`);
          return null;
        }
        const clip = sceneEngine.createObjectClip({
          trackId,
          sceneId,
          source,
          ...params,
        });
        set({ project: { ...project, modifiedAt: Date.now() } });
        return clip;
      },

      updateSceneClip: (clipId, updates) => {
        const updated = sceneEngine.updateSceneClip(clipId, updates);
        if (!updated) return null;
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return updated;
      },

      updateObject3DClip: (clipId, updates) => {
        const updated = sceneEngine.updateObjectClip(clipId, updates);
        if (!updated) return null;
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return updated;
      },

      deleteSceneClip: (clipId) => {
        if (!sceneEngine.getSceneClip(clipId)) return false;
        sceneEngine.removeSceneClip(clipId);
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return true;
      },

      deleteObject3DClip: (clipId) => {
        if (!sceneEngine.getObjectClip(clipId)) return false;
        sceneEngine.removeObjectClip(clipId);
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return true;
      },

      /**
       * One entry point for both kinds of 3D clip: `transform.*` paths land on
       * an object, `camera.*` paths on the scene, so callers (inspector, MCP)
       * pass a dotted property and a time without caring which map holds it.
       */
      setScene3DKeyframe: (clipId, property, time, value) => {
        beginPropertySnapshot(clipId);
        const updated = sceneEngine.getObjectClip(clipId)
          ? sceneEngine.setObjectKeyframe(clipId, property, time, value)
          : sceneEngine.setSceneKeyframe(clipId, property, time, value);
        if (!updated) return false;
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return true;
      },

      removeScene3DKeyframe: (clipId, keyframeId) => {
        beginPropertySnapshot(clipId);
        const updated = sceneEngine.getObjectClip(clipId)
          ? sceneEngine.removeObjectKeyframe(clipId, keyframeId)
          : sceneEngine.removeSceneKeyframe(clipId, keyframeId);
        if (!updated) return false;
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return true;
      },

      addObject3DAction: (clipId, action) => {
        beginPropertySnapshot(clipId);
        const updated = sceneEngine.addObjectAction(clipId, action);
        if (!updated) return null;
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return updated;
      },

      removeObject3DAction: (clipId, actionId) => {
        beginPropertySnapshot(clipId);
        if (!sceneEngine.removeObjectAction(clipId, actionId)) return false;
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return true;
      },

      // Graphics actions

      /**
       * Create a shape clip
       * Create shape clips using GraphicsEngine
       */
      createShapeClip: (
        trackId: string,
        startTime: number,
        shapeType: ShapeType,
        duration: number = 5,
        style?: Partial<ShapeStyle>,
      ) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return null;
        }

        // Verify track exists
        const { project } = get();
        const track = project.timeline.tracks.find((t) => t.id === trackId);
        if (!track) {
          console.error(`Track ${trackId} not found`);
          return null;
        }

        // Create shape clip using GraphicsEngine
        // The GraphicsEngine stores the clip internally in its own state
        const shapeClip = graphicsEngine.createShape(
          {
            shapeType,
            width: 200,
            height: 200,
            style,
          },
          trackId,
          startTime,
          duration,
        );

        // Push to clip-specific undo stack (separate from timeline undo/redo)
        // This keeps graphics operations isolated from timeline operations in history
        const { clipUndoStack } = get();
        const historyEntry: ClipHistoryEntry = {
          type: "shape",
          action: "create",
          clipId: shapeClip.id,
          trackId,
          clipData: { ...shapeClip }, // Store full clip data for redo reconstruction
          timestamp: Date.now(),
        };

        // Trigger re-render by updating project state
        // Zustand subscribers will react to project object reference change.
        // The shape also needs a ShotStack side-band entry, or the template writer
        // cannot see it and the shape is dropped from every save — see
        // withShapeSideband.
        set({
          project: withShapeSideband(
            {
              ...project,
              modifiedAt: Date.now(),
            },
            shapeClip,
          ),
          clipUndoStack: [...clipUndoStack, historyEntry], // Add to undo stack
          clipRedoStack: [], // Clear redo stack since new action clears future history
        });

        return shapeClip;
      },

      /**
       * Update shape style properties
       * Update shape properties
       */
      updateShapeStyle: (clipId: string, style: Partial<ShapeStyle>) => {
        beginPropertySnapshot(clipId);
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return null;
        }

        // Get the shape clip from GraphicsEngine
        const shapeClip = graphicsEngine.getShapeClip(clipId);
        if (!shapeClip) {
          console.error(`Shape clip ${clipId} not found`);
          return null;
        }

        // Update the shape style in GraphicsEngine's internal state
        const updatedClip = graphicsEngine.updateShapeStyle(shapeClip, style);

        // Trigger re-render by updating project state reference (doesn't need full project clone)
        // This notifies Zustand subscribers that state has changed via modifiedAt timestamp change.
        // The side-band carries the colours into the export; nothing else syncs
        // them, so a restyle without this renders in the old colour.
        const { project } = get();
        const bumped = { ...project, modifiedAt: Date.now() };
        set({
          project: updatedClip
            ? withShapeSideband(bumped, updatedClip)
            : bumped,
        });

        return updatedClip;
      },

      updateShapeTransform: (clipId: string, transform: Partial<Transform>) => {
        beginPropertySnapshot(clipId);

        // A scene's viewport is an ordinary 2D Transform, so the Preview's
        // existing move/resize handles drive it through this same call rather
        // than needing a second interaction path.
        const sceneClip = sceneEngine.getSceneClip(clipId);
        if (sceneClip) {
          const updated = sceneEngine.updateSceneClip(clipId, {
            viewport: { ...sceneClip.viewport, ...transform },
          });
          set({ project: { ...get().project, modifiedAt: Date.now() } });
          return (updated as unknown as ShapeClip) ?? null;
        }

        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return null;
        }

        const shapeClip = graphicsEngine.getShapeClip(clipId);
        if (shapeClip) {
          const updatedClip = graphicsEngine.updateShapeClip(clipId, {
            transform,
          });
          const { project } = get();
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
          });
          return updatedClip || null;
        }

        const svgClip = graphicsEngine.getSVGClip(clipId);
        if (svgClip) {
          const updatedClip = graphicsEngine.updateSVGClip(clipId, {
            transform,
          });
          const { project } = get();
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
          });
          return updatedClip || null;
        }

        const stickerClip = graphicsEngine.getStickerClip(clipId);
        if (stickerClip) {
          const updatedClip = graphicsEngine.updateStickerClip(clipId, {
            transform,
          });
          const { project } = get();
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
          });
          return updatedClip || null;
        }

        const pluginClip = graphicsEngine.getPluginClip(clipId);
        if (pluginClip) {
          const updatedClip = graphicsEngine.updatePluginClip(clipId, {
            transform: { ...pluginClip.transform, ...transform },
          });
          set({ project: { ...get().project, modifiedAt: Date.now() } });
          return (updatedClip as unknown as ShapeClip) ?? null;
        }

        // Lottie: dragging it on the canvas used to fall through to "not found".
        const lottieClip = graphicsEngine.getLottieClip(clipId);
        if (lottieClip) {
          const updatedClip = graphicsEngine.updateLottieClip(clipId, {
            transform: { ...lottieClip.transform, ...transform },
          });
          set({ project: { ...get().project, modifiedAt: Date.now() } });
          return (updatedClip as unknown as ShapeClip) ?? null;
        }

        console.error(`Graphic clip ${clipId} not found`);
        return null;
      },

      /**
       * Import SVG and create SVG clip
       * Parse and render SVG content
       */
      importSVG: (
        svgContent: string,
        trackId: string,
        startTime: number,
        duration: number = 5,
      ) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return null;
        }

        // Verify track exists
        const { project } = get();
        const track = project.timeline.tracks.find((t) => t.id === trackId);
        if (!track) {
          console.error(`Track ${trackId} not found`);
          return null;
        }

        try {
          // Import SVG using GraphicsEngine
          // The GraphicsEngine parses SVG content and stores the clip internally
          const svgClip = graphicsEngine.importSVG(
            svgContent,
            trackId,
            startTime,
            duration,
          );

          // Push to clip-specific undo stack for separate undo/redo handling
          const { clipUndoStack } = get();
          const historyEntry: ClipHistoryEntry = {
            type: "svg",
            action: "create",
            clipId: svgClip.id,
            trackId,
            clipData: { ...svgClip }, // Store full SVG clip including svgContent for redo
            timestamp: Date.now(),
          };

          // Trigger re-render by updating project state
          // Update project reference to notify subscribers of change
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
            clipUndoStack: [...clipUndoStack, historyEntry], // Add to undo stack
            clipRedoStack: [], // Clear redo when new action occurs
          });

          return svgClip;
        } catch (error) {
          console.error("Failed to import SVG:", error);
          return null;
        }
      },

      /**
       * Get a shape clip by ID
       */
      getShapeClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          return undefined;
        }
        return graphicsEngine.getShapeClip(clipId);
      },

      /**
       * Get an SVG clip by ID
       */
      getSVGClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          return undefined;
        }
        return graphicsEngine.getSVGClip(clipId);
      },

      getSVGClipById: (clipId: string) => {
        return get().getSVGClip(clipId);
      },

      updateSVGClip: (clipId: string, updates) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("[ProjectStore] GraphicsEngine not initialized");
          return null;
        }

        // Entry/exit animations and recolours both land here, and both were
        // unreachable by undo without this.
        beginPropertySnapshot(clipId);
        const updatedClip = graphicsEngine.updateSVGClip(clipId, updates);
        if (updatedClip) {
          const { project } = get();
          set({
            project: {
              ...project,
              modifiedAt: Date.now(),
            },
          });
        } else {
          console.error(`[ProjectStore] Failed to update SVG clip ${clipId}`);
        }
        return updatedClip || null;
      },

      createStickerClip: (clip: StickerClip) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return null;
        }

        const { project } = get();
        const track = project.timeline.tracks.find(
          (t) => t.id === clip.trackId,
        );
        if (!track) {
          console.error(`Track ${clip.trackId} not found`);
          return null;
        }

        graphicsEngine.addStickerClip(clip);

        // The same `create` entry a shape gets. Without it, adding an emoji was
        // the one insertion in the editor that Ctrl+Z stepped straight over.
        const { clipUndoStack } = get();
        set({
          project: {
            ...project,
            modifiedAt: Date.now(),
          },
          clipUndoStack: [
            ...clipUndoStack,
            {
              type: "sticker",
              action: "create",
              clipId: clip.id,
              trackId: clip.trackId,
              clipData: { ...clip },
              timestamp: Date.now(),
            } as ClipHistoryEntry,
          ],
          clipRedoStack: [],
        });

        return clip;
      },

      getStickerClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          return undefined;
        }
        return graphicsEngine.getStickerClip(clipId);
      },

      updateStickerClip: (clipId: string, updates) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return null;
        }
        beginPropertySnapshot(clipId);
        const updatedClip = graphicsEngine.updateStickerClip(clipId, updates);
        if (updatedClip) {
          set({ project: { ...get().project, modifiedAt: Date.now() } });
        }
        return updatedClip || null;
      },

      convertGraphicClip: (
        clipId: string,
        target: GraphicConversionTarget,
        payload?: GraphicConversionPayload,
      ) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          console.error("GraphicsEngine not initialized");
          return null;
        }

        // A conversion is its own undo step, so any styling edit still inside
        // its debounce window is committed first rather than being swallowed
        // into the before-state of the conversion.
        commitPropertySnapshot(clipId);
        beginPropertySnapshot(clipId);

        const converted = graphicsEngine.convertGraphicClip(
          clipId,
          target,
          payload,
        );
        if (!converted) {
          console.error(`Graphic clip ${clipId} not found`);
          return null;
        }

        // The side-band is what carries a shape through a save. A clip that just
        // became a shape needs an entry; one that just stopped being a shape has
        // to lose its old entry, or the next load rebuilds the shape alongside
        // whatever it was converted into.
        const bumped = { ...get().project, modifiedAt: Date.now() };
        set({
          project:
            converted.type === "shape"
              ? withShapeSideband(bumped, converted)
              : withoutShapeSideband(bumped, clipId),
        });

        return converted;
      },

      deleteShapeClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          return false;
        }
        // Save clip data for undo before deleting
        const clipData = graphicsEngine.getShapeClip(clipId);
        const deleted = graphicsEngine.deleteShapeClip(clipId);
        if (deleted) {
          // The save writes a shape from its side-band record, so the record goes
          // with it, or the shape was back on the next open. Undo puts it back.
          const { project: pruned, taken: sideband } = takeEngineClipSideband(get().project, clipId);
          const { clipUndoStack } = get();
          // Check if the track is now empty after deletion
          const trackId = clipData?.trackId;
          const hadEmptyTrack = trackId ? !graphicsEngine.getAllShapeClips().some(c => c.trackId === trackId) : false;
          if (clipData) {
            set({
              project: {
                ...pruned,
                modifiedAt: Date.now(),
              },
              clipUndoStack: [...clipUndoStack, {
                type: 'shape' as const,
                action: 'delete' as const,
                clipId,
                trackId: clipData.trackId || '',
                clipData: clipData as any,
                hadEmptyTrackUndo: hadEmptyTrack,
                timestamp: Date.now(),
                sideband,
                // For undo to put back if a save left it out (history-track.ts).
                ...recordStepTrack(pruned.timeline.tracks, clipData.trackId),
              }],
              clipRedoStack: [],
            });
          } else {
            set({
              project: {
                ...pruned,
                modifiedAt: Date.now(),
              },
            });
          }
        }
        return deleted;
      },

      deleteSVGClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          return false;
        }
        const clipData = graphicsEngine.getSVGClip(clipId);
        const deleted = graphicsEngine.deleteSVGClip(clipId);
        if (deleted) {
          // As for a shape: the record goes with the clip, and undo puts it back.
          const { project: pruned, taken: sideband } = takeEngineClipSideband(get().project, clipId);
          const { clipUndoStack } = get();
          if (clipData) {
            set({
              project: {
                ...pruned,
                modifiedAt: Date.now(),
              },
              clipUndoStack: [...clipUndoStack, {
                type: 'svg' as const,
                action: 'delete' as const,
                clipId,
                trackId: clipData.trackId || '',
                clipData: clipData as any,
                timestamp: Date.now(),
                sideband,
                ...recordStepTrack(pruned.timeline.tracks, clipData.trackId),
              }],
              clipRedoStack: [],
            });
          } else {
            set({
              project: {
                ...pruned,
                modifiedAt: Date.now(),
              },
            });
          }
        }
        return deleted;
      },

      deleteStickerClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) {
          return false;
        }
        const clipData = graphicsEngine.getStickerClip(clipId);
        const deleted = graphicsEngine.deleteStickerClip(clipId);
        if (deleted) {
          const { project, clipUndoStack } = get();
          if (clipData) {
            set({
              project: {
                ...project,
                modifiedAt: Date.now(),
              },
              clipUndoStack: [...clipUndoStack, {
                type: 'sticker' as const,
                action: 'delete' as const,
                clipId,
                trackId: clipData.trackId || '',
                clipData: clipData as any,
                timestamp: Date.now(),
                ...recordStepTrack(project.timeline.tracks, clipData.trackId),
              }],
              clipRedoStack: [],
            });
          } else {
            set({
              project: {
                ...project,
                modifiedAt: Date.now(),
              },
            });
          }
        }
        return deleted;
      },

      createLottieClip: async (params) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) return null;
        if (!params.animationJson && !params.url && !params.mediaId) {
          console.error("[project-store] Lottie clip needs JSON, a URL or a mediaId");
          return null;
        }
        // A media id, or a URL that dies with the tab, is read now and the
        // document kept on the clip, so a save carries it: no library item holds
        // a Lottie, so after a reopen the id named nothing (lib/media/lottie-source.ts).
        const source = await lottieSourceForNewClip(params, (id) => get().getMediaItem(id));
        if (!source) {
          console.error(
            `[project-store] No Lottie document at ${params.mediaId ? `media id "${params.mediaId}"` : params.url}`,
          );
          return null;
        }

        let trackId = params.trackId;
        if (!trackId) {
          // A Lottie is a graphic, so it shares the lane with shapes and SVGs
          // rather than getting a track type of its own.
          const existing = get().project.timeline.tracks.find(
            (t) => t.type === "graphics",
          );
          if (existing) {
            trackId = existing.id;
          } else {
            // In front, as the other graphics come in: appended, the
            // animation played behind the footage.
            const result = await get().addTrack(
              "graphics",
              contentRowInsertIndex(get().project.timeline.tracks, "graphics"),
            );
            if (!result.success) return null;
            trackId = [...get().project.timeline.tracks]
              .reverse()
              .find((t) => t.type === "graphics")?.id;
          }
        }
        if (!trackId) return null;

        // The document's own frame count is the honest default: a 2-second
        // animation stretched to a 10-second clip just freezes for 8 seconds.
        const json = source.animationJson as
          | { fr?: number; ip?: number; op?: number }
          | undefined;
        const nativeDuration =
          json?.op && json.fr ? (json.op - (json.ip ?? 0)) / json.fr : undefined;

        const clip: LottieClip = {
          id: `lottie-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
          type: "lottie",
          trackId,
          startTime: Math.max(0, params.startTime ?? 0),
          duration: Math.max(0.1, params.duration ?? nativeDuration ?? 5),
          transform: { ...DEFAULT_GRAPHIC_TRANSFORM, ...params.transform },
          keyframes: [],
          loop: params.loop ?? true,
          playbackRate: params.playbackRate ?? 1,
          ...(source.mediaId ? { mediaId: source.mediaId } : {}),
          ...(source.url ? { url: source.url } : {}),
          ...(source.animationJson
            ? { animationJson: source.animationJson as unknown as LottieClip["animationJson"] }
            : {}),
        };

        graphicsEngine.addLottieClip(clip);
        set({
          project: { ...get().project, modifiedAt: Date.now() },
          clipUndoStack: [
            ...get().clipUndoStack,
            {
              type: "lottie",
              action: "create",
              clipId: clip.id,
              trackId: clip.trackId,
              clipData: { ...clip },
              timestamp: Date.now(),
            } as ClipHistoryEntry,
          ],
          clipRedoStack: [],
        });
        return clip;
      },

      updateLottieClip: (clipId, updates) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) return null;
        beginPropertySnapshot(clipId);
        const updated = graphicsEngine.updateLottieClip(clipId, updates);
        if (!updated) return null;
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return updated;
      },

      deleteLottieClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) return false;
        const clipData = graphicsEngine.getLottieClip(clipId);
        if (!graphicsEngine.deleteLottieClip(clipId)) return false;
        set({
          project: { ...get().project, modifiedAt: Date.now() },
          ...(clipData
            ? {
                clipUndoStack: [
                  ...get().clipUndoStack,
                  {
                    type: "lottie",
                    action: "delete",
                    clipId,
                    trackId: clipData.trackId ?? "",
                    clipData: { ...clipData },
                    timestamp: Date.now(),
                    ...recordStepTrack(get().project.timeline.tracks, clipData.trackId),
                  } as ClipHistoryEntry,
                ],
                clipRedoStack: [],
              }
            : {}),
        });
        return true;
      },

      createPluginClip: async (params) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) return null;
        const kind = getClipKind(params.kind);
        if (!kind) {
          console.error(`[project-store] No clip kind "${params.kind}" is registered.`);
          return null;
        }
        const data = normalizeClipData(kind, params.data ?? {});
        const problem = clipDataProblem(kind, data);
        if (problem) {
          console.error(`[project-store] ${problem}`);
          return null;
        }

        let trackId = params.trackId;
        if (!trackId) {
          // A graphic, so it shares the lane with shapes, SVGs and Lottie.
          const existing = get().project.timeline.tracks.find((t) => t.type === "graphics");
          if (existing) {
            trackId = existing.id;
          } else {
            const result = await get().addTrack(
              "graphics",
              contentRowInsertIndex(get().project.timeline.tracks, "graphics"),
            );
            if (!result.success) return null;
            trackId = [...get().project.timeline.tracks].reverse().find((t) => t.type === "graphics")?.id;
          }
        }
        if (!trackId) return null;

        const natural = kind.naturalDuration?.(data);
        const clip: PluginClip = {
          id: `plugin-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
          type: "plugin",
          kind: kind.kind,
          v: kind.version,
          data,
          trackId,
          startTime: Math.max(0, params.startTime ?? 0),
          duration: Math.max(0.1, params.duration ?? natural ?? 5),
          transform: {
            ...DEFAULT_GRAPHIC_TRANSFORM,
            ...(kind.defaultScale ? { scale: { ...kind.defaultScale } } : {}),
            ...params.transform,
          },
          keyframes: [],
        };

        graphicsEngine.addPluginClip(clip);
        set({
          project: { ...get().project, modifiedAt: Date.now() },
          clipUndoStack: [
            ...get().clipUndoStack,
            {
              type: "plugin",
              action: "create",
              clipId: clip.id,
              trackId: clip.trackId,
              clipData: { ...clip },
              timestamp: Date.now(),
            } as ClipHistoryEntry,
          ],
          clipRedoStack: [],
        });
        return clip;
      },

      updatePluginClip: (clipId, updates) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) return null;
        const existing = graphicsEngine.getPluginClip(clipId);
        if (!existing) return null;
        const { data: dataUpdates, ...envelope } = updates;
        let next: Partial<PluginClip> = envelope;
        if (dataUpdates) {
          // A clip whose kind is not here is locked: its data is not ours to change.
          const kind = getClipKind(existing.kind);
          if (!kind) return null;
          const current = upgradeClipData(kind, existing);
          const data = normalizeClipData(kind, {
            ...(current.data as Record<string, unknown>),
            ...dataUpdates,
          });
          const problem = clipDataProblem(kind, data);
          if (problem) {
            console.error(`[project-store] ${problem}`);
            return null;
          }
          next = { ...envelope, data, v: kind.version };
        }
        beginPropertySnapshot(clipId);
        const updated = graphicsEngine.updatePluginClip(clipId, next);
        if (!updated) return null;
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return updated;
      },

      deletePluginClip: (clipId: string) => {
        const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
        if (!graphicsEngine) return false;
        const clipData = graphicsEngine.getPluginClip(clipId);
        if (!graphicsEngine.deletePluginClip(clipId)) return false;
        if (clipData) getClipKind(clipData.kind)?.dispose?.(clipId);
        set({
          project: { ...get().project, modifiedAt: Date.now() },
          ...(clipData
            ? {
                clipUndoStack: [
                  ...get().clipUndoStack,
                  {
                    type: "plugin",
                    action: "delete",
                    clipId,
                    trackId: clipData.trackId ?? "",
                    clipData: { ...clipData },
                    timestamp: Date.now(),
                    ...recordStepTrack(get().project.timeline.tracks, clipData.trackId),
                  } as ClipHistoryEntry,
                ],
                clipRedoStack: [],
              }
            : {}),
        });
        return true;
      },

      deleteTextClip: (clipId: string) => {
        const titleEngine = useEngineStore.getState().getTitleEngine();
        if (!titleEngine) {
          return false;
        }
        const clipData = titleEngine.getTextClip(clipId);
        const deleted = titleEngine.deleteTextClip(clipId);
        if (deleted) {
          // As for a shape: the record goes with the title, and undo puts it back.
          const { project: pruned, taken: sideband } = takeEngineClipSideband(get().project, clipId);
          const { clipUndoStack } = get();
          if (clipData) {
            set({
              project: {
                ...pruned,
                modifiedAt: Date.now(),
              },
              clipUndoStack: [...clipUndoStack, {
                type: 'text' as const,
                action: 'delete' as const,
                clipId,
                trackId: clipData.trackId || '',
                clipData: clipData as any,
                timestamp: Date.now(),
                sideband,
                ...recordStepTrack(pruned.timeline.tracks, clipData.trackId),
              }],
              clipRedoStack: [],
            });
          } else {
            set({
              project: {
                ...pruned,
                modifiedAt: Date.now(),
              },
            });
          }
        }
        return deleted;
      },

      // Photo editing actions
      //
      // The PhotoEngine owns the open projects, the same way the mask and
      // particle engines own theirs — that is what lets one capture serve save,
      // undo, and the panel. `photoProjects` here is a mirror of that state, so
      // React re-renders; `mutatePhoto` keeps the two in step and is the only
      // way these actions write.

      createPhotoProject: (width?: number, height?: number, name?: string) => {
        const photoEngine = requirePhotoEngine();
        if (!photoEngine) return null;
        const created = photoEngine.setProject(
          photoEngine.createProject(width, height, name),
        );
        mirrorPhotoProjects(set, photoEngine);
        return created;
      },

      importPhotoForEditing: (image: ImageBitmap, name?: string) => {
        const photoEngine = requirePhotoEngine();
        if (!photoEngine) return null;

        const blank = photoEngine.createProject(
          image.width,
          image.height,
          name || "Photo Edit",
        );
        const withPhoto = photoEngine.importPhoto(blank, image, name);
        photoEngine.setProject(withPhoto);
        mirrorPhotoProjects(set, photoEngine);
        // Store the pixels behind the base layer, so the project is reloadable
        // from the moment it exists rather than from the first retouch.
        void commitPhotoLayerPixels(
          set,
          get,
          withPhoto.id,
          withPhoto.layers[0]?.id,
          image,
        );
        return withPhoto;
      },

      /**
       * Open a media-library image as a layered photo project.
       *
       * The entry point that matters in practice: an image is already on the
       * timeline, and editing it means layers over those pixels.
       */
      editMediaAsPhoto: async (mediaId: string) => {
        const engine = requirePhotoEngine();
        // Reopening the same image returns the stack already on it, so a second
        // click doesn't silently start a parallel edit.
        const existing = engine
          ?.getAllProjects()
          .find((p) => p.sourceMediaId === mediaId);
        if (existing) return existing;

        const item = get().project.mediaLibrary.items.find(
          (i) => i.id === mediaId,
        );
        if (!item?.blob) {
          console.error(`[ProjectStore] No pixels for media ${mediaId}`);
          return null;
        }
        try {
          const bitmap = await createImageBitmap(item.blob);
          const opened = get().importPhotoForEditing(bitmap, item.name);
          if (!opened || !engine) return opened;
          const linked = engine.setProject({
            ...engine.getProject(opened.id)!,
            sourceMediaId: mediaId,
          });
          mirrorPhotoProjects(set, engine);
          return linked;
        } catch (err) {
          console.error("[ProjectStore] Could not decode image", err);
          return null;
        }
      },

      addPhotoLayer: (projectId: string, options?: CreateLayerOptions) =>
        mutatePhoto(set, projectId, (engine, project) =>
          engine.addLayer(project, options),
        ),

      /**
       * Add a layer whose pixels come from an image.
       *
       * The pixels are stored as they are added, because a layer added with
       * `content` alone has no `contentMediaId` and would come back empty after
       * a reload — the same trap `importPhotoForEditing` closes for the base
       * layer.
       */
      addPhotoLayerFromImage: async (
        projectId: string,
        image: ImageBitmap,
        options?: Omit<CreateLayerOptions, "content" | "contentMediaId">,
      ) => {
        const photoEngine = requirePhotoEngine();
        if (!photoEngine) return null;
        const project = photoEngine.getProject(projectId);
        if (!project) return null;

        const before = new Set(project.layers.map((l) => l.id));
        const updated = photoEngine.setProject(
          photoEngine.addLayer(project, {
            ...options,
            name: options?.name ?? "Layer",
            type: "image",
            content: image,
          }),
        );
        mirrorPhotoProjects(set, photoEngine);
        const added = updated.layers.find((l) => !before.has(l.id));
        if (added) {
          void commitPhotoLayerPixels(set, get, projectId, added.id, image);
        }
        return updated;
      },

      removePhotoLayer: (projectId: string, layerId: string) =>
        mutatePhoto(set, projectId, (engine, project) =>
          engine.removeLayer(project, layerId),
        ),

      reorderPhotoLayers: (
        projectId: string,
        fromIndex: number,
        toIndex: number,
      ) =>
        mutatePhoto(set, projectId, (engine, project) => {
          const result = engine.reorderLayers(project, fromIndex, toIndex);
          if (!result.success) {
            console.error(`Failed to reorder layers: ${result.error}`);
            return null;
          }
          return { ...project, layers: result.layers };
        }),

      setPhotoLayerVisibility: (
        projectId: string,
        layerId: string,
        visible?: boolean,
      ) =>
        mutatePhoto(set, projectId, (engine, project) =>
          engine.setLayerVisibility(project, layerId, visible),
        ),

      setPhotoLayerOpacity: (
        projectId: string,
        layerId: string,
        opacity: number,
      ) =>
        mutatePhoto(set, projectId, (engine, project) =>
          engine.setLayerOpacity(project, layerId, opacity),
        ),

      setPhotoLayerBlendMode: (
        projectId: string,
        layerId: string,
        blendMode: PhotoBlendMode,
      ) =>
        mutatePhoto(set, projectId, (engine, project) =>
          engine.setLayerBlendMode(project, layerId, blendMode),
        ),

      selectPhotoLayer: (projectId: string, layerId: string) =>
        mutatePhoto(set, projectId, (engine, project) =>
          engine.selectLayer(project, layerId),
        ),

      duplicatePhotoLayer: (projectId: string, layerId: string) =>
        mutatePhoto(set, projectId, (engine, project) =>
          engine.duplicateLayer(project, layerId),
        ),

      renamePhotoLayer: (projectId: string, layerId: string, name: string) =>
        mutatePhoto(set, projectId, (engine, project) =>
          engine.renameLayer(project, layerId, name),
        ),

      setPhotoLayerLocked: (
        projectId: string,
        layerId: string,
        locked: boolean,
      ) =>
        mutatePhoto(set, projectId, (engine, project) =>
          engine.setLayerLocked(project, layerId, locked),
        ),

      /**
       * Run a retouch tool and write the result back onto the layer.
       *
       * The engines returned a new `ImageBitmap` that nothing consumed, so spot
       * heal, clone stamp and red-eye all "worked" and changed nothing. The
       * write-back is this action.
       */
      applyPhotoRetouch: async (
        projectId: string,
        layerId: string,
        tool: RetouchingTool,
        point: { x: number; y: number },
        radius?: number,
      ) => {
        const photoEngine = requirePhotoEngine();
        if (!photoEngine) return null;
        const project = photoEngine.getProject(projectId);
        const layer = project?.layers.find((l) => l.id === layerId);
        if (!project || !layer) {
          console.error(`[ProjectStore] No photo layer ${layerId}`);
          return null;
        }
        if (layer.locked) return project;
        if (!layer.content) {
          console.error("[ProjectStore] Cannot retouch a layer with no pixels");
          return null;
        }

        const retouching = getRetouchingEngine();
        const size = radius ?? retouching.getBrushConfig().size / 2;
        let retouched: ImageBitmap;
        try {
          if (tool === "spotHeal") {
            retouched = await retouching.spotHeal(
              layer.content,
              point.x,
              point.y,
              size,
            );
          } else if (tool === "cloneStamp") {
            retouched = await retouching.cloneStamp(
              layer.content,
              point.x,
              point.y,
              size,
            );
          } else {
            retouched = await retouching.removeRedEye(
              layer.content,
              point.x,
              point.y,
              size,
            );
          }
        } catch (err) {
          console.error("[ProjectStore] Retouch failed", err);
          return null;
        }

        const updated = photoEngine.setProject(
          photoEngine.setLayerContent(project, layerId, retouched, null),
        );
        mirrorPhotoProjects(set, photoEngine);
        // New pixels, so a new stored id: undo steps back to the previous one.
        void commitPhotoLayerPixels(set, get, projectId, layerId, retouched);
        return updated;
      },

      addPhotoAdjustment: (
        projectId: string,
        layerId: string,
        type: AdjustmentType,
        params: AdjustmentParams[AdjustmentType],
      ) =>
        mutatePhoto(set, projectId, (_engine, project) => {
          const adjustments = getPhotoAdjustmentEngine();
          return adjustments.addAdjustmentToLayer(
            project,
            layerId,
            adjustments.createAdjustment(type, params),
          );
        }),

      updatePhotoAdjustment: (
        projectId: string,
        layerId: string,
        adjustmentId: string,
        params: Record<string, unknown>,
      ) =>
        mutatePhoto(set, projectId, (_engine, project) =>
          getPhotoAdjustmentEngine().updateAdjustment(
            project,
            layerId,
            adjustmentId,
            params,
          ),
        ),

      removePhotoAdjustment: (
        projectId: string,
        layerId: string,
        adjustmentId: string,
      ) =>
        mutatePhoto(set, projectId, (_engine, project) =>
          getPhotoAdjustmentEngine().removeAdjustmentFromLayer(
            project,
            layerId,
            adjustmentId,
          ),
        ),

      flattenPhotoProject: async (projectId: string) => {
        const photoEngine = requirePhotoEngine();
        if (!photoEngine) return null;
        const project = photoEngine.getProject(projectId);
        if (!project) return null;

        const flattened = photoEngine.setProject(
          await photoEngine.flattenLayers(project),
        );
        mirrorPhotoProjects(set, photoEngine);
        const baked = flattened.layers[0];
        if (baked?.content) {
          void commitPhotoLayerPixels(
            set,
            get,
            projectId,
            baked.id,
            baked.content,
          );
        }
        return flattened;
      },

      /**
       * Render the composite into the media library.
       *
       * This is the output path the feature never had: layers and retouching
       * only reach a rendered frame once the composite is a normal image media
       * item that can go on a track.
       */
      exportPhotoToMediaLibrary: async (projectId: string) => {
        const photoEngine = requirePhotoEngine();
        if (!photoEngine) return null;
        const project = photoEngine.getProject(projectId);
        if (!project) return null;

        try {
          const blob = await photoEngine.renderCompositeBlob(project);
          const file = new File([blob], photoExportName(project.name), {
            type: blob.type || "image/png",
          });
          const before = new Set(
            get().project.mediaLibrary.items.map((i) => i.id),
          );
          await get().importMedia(file);
          return (
            get().project.mediaLibrary.items.find((i) => !before.has(i.id)) ??
            null
          );
        } catch (err) {
          console.error("[ProjectStore] Could not export the composite", err);
          return null;
        }
      },

      getPhotoProject: (projectId: string) => {
        const { photoProjects } = get();
        return photoProjects.get(projectId) || null;
      },

      // Video effects actions

      /**
       * Add a video effect to a clip
       * Apply video effect within 200ms
       */
      addVideoEffect: (
        clipId: string,
        effectType: VideoEffectType,
        params?: Record<string, unknown>,
      ) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return null;
        }

        const result = effectsBridge.applyVideoEffect(
          clipId,
          effectType,
          params,
        );
        if (!result.success || !result.effectId) {
          console.error("Failed to add video effect:", result.error);
          return null;
        }

        const effect = effectsBridge.getEffect(clipId, result.effectId);
        if (effect) {
          const { project, actionExecutor } = get();
          const coreEffect = { id: effect.id, type: effect.type, enabled: effect.enabled, params: effect.params };
          const updatedTracks = project.timeline.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
              clip.id === clipId
                ? { ...clip, effects: [...clip.effects, coreEffect] }
                : clip,
            ),
          }));
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: updatedTracks },
              modifiedAt: Date.now(),
            },
          });
          // Recorded rather than executed: the bridge minted the id and merged the
          // type's defaults, and preview is already holding that exact effect.
          actionExecutor.recordApplied(
            {
              type: "effect/add",
              id: uuidv4(),
              timestamp: Date.now(),
              params: { clipId, effectType, effect: coreEffect },
            },
            project,
            coreEffect.id,
          );
        }
        return effect || null;
      },

      /**
       * Update a video effect's parameters
       * Apply changes within 200ms
       */
      updateVideoEffect: (
        clipId: string,
        effectId: string,
        params: Record<string, unknown>,
      ) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return null;
        }

        const result = effectsBridge.updateVideoEffect(
          clipId,
          effectId,
          params,
        );
        if (!result.success) {
          console.error("Failed to update video effect:", result.error);
          return null;
        }

        const effect = effectsBridge.getEffect(clipId, effectId);
        if (effect) {
          // Debounced clip snapshot rather than one effect/update per event: these
          // params come off sliders, so a drag would otherwise clone the whole
          // project on every frame and leave a history entry per pixel.
          beginPropertySnapshot(clipId);
          const { project } = get();
          const updatedTracks = project.timeline.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) => {
              if (clip.id === clipId) {
                const updatedEffects = clip.effects.map((e) =>
                  e.id === effectId
                    ? { ...e, params: { ...e.params, ...params } }
                    : e,
                );
                return { ...clip, effects: updatedEffects };
              }
              return clip;
            }),
          }));

          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: updatedTracks },
              modifiedAt: Date.now(),
            },
          });
        }
        return effect || null;
      },

      /**
       * Remove a video effect from a clip
       * Restore clip to previous state when effect removed
       */
      removeVideoEffect: (clipId: string, effectId: string) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return false;
        }

        const result = effectsBridge.removeVideoEffect(clipId, effectId);
        if (!result.success) {
          console.error("Failed to remove video effect:", result.error);
          return false;
        }

        const { project, actionExecutor } = get();
        const updatedTracks = project.timeline.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((clip) =>
            clip.id === clipId
              ? { ...clip, effects: clip.effects.filter((e) => e.id !== effectId) }
              : clip,
          ),
        }));
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks: updatedTracks },
            modifiedAt: Date.now(),
          },
        });
        // The inverse reads the effect and its index out of `project`, which is
        // still the state from before the removal.
        actionExecutor.recordApplied(
          {
            type: "effect/remove",
            id: uuidv4(),
            timestamp: Date.now(),
            params: { clipId, effectId },
          },
          project,
        );
        return true;
      },

      /**
       * Reorder the effect chain.
       *
       * The new order has to land on `clip.effects` as well as in the bridge:
       * preview reads the bridge but export reads `clip.effects`, so updating
       * only one made the exported video apply the same effects in a different
       * order than the preview showed. Effects are not commutative — a blur
       * before a sharpen is not a blur after one.
       */
      reorderVideoEffects: (clipId: string, effectIds: string[]) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return false;
        }

        const result = effectsBridge.reorderEffects(clipId, effectIds);
        if (!result.success) {
          console.error("Failed to reorder video effects:", result.error);
          return false;
        }

        const before = get().project;
        const applied = updateClipInPlaceWithoutHistory(get, set, clipId, (clip) => ({
          ...clip,
          effects: reorderEffectChain(clip.effects, effectIds),
        }));
        if (!applied) return false;
        // One discrete step with a name, rather than the debounced clip snapshot:
        // a drop is a single gesture and "Reorder effects" is what the user did.
        get().actionExecutor.recordApplied(
          {
            type: "effect/reorder",
            id: uuidv4(),
            timestamp: Date.now(),
            params: { clipId, effectIds },
          },
          before,
        );
        return true;
      },

      /**
       * Enable or disable one effect.
       *
       * Writes `enabled` onto `clip.effects` too. Without that, turning an
       * effect off removed it from the preview (which reads the bridge) but left
       * it enabled for export (which reads `clip.effects`), so the rendered video
       * still had the effect the user had switched off.
       */
      toggleVideoEffect: (
        clipId: string,
        effectId: string,
        enabled: boolean,
      ) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return null;
        }

        const result = effectsBridge.toggleEffect(clipId, effectId, enabled);
        if (!result.success) {
          console.error("Failed to toggle video effect:", result.error);
          return null;
        }

        const before = get().project;
        if (
          updateClipInPlaceWithoutHistory(get, set, clipId, (clip) => ({
            ...clip,
            effects: setEffectEnabled(clip.effects, effectId, enabled),
          }))
        ) {
          get().actionExecutor.recordApplied(
            {
              type: "effect/setEnabled",
              id: uuidv4(),
              timestamp: Date.now(),
              params: { clipId, effectId, enabled },
            },
            before,
          );
        }

        return effectsBridge.getEffect(clipId, effectId) || null;
      },

      /**
       * Get all video effects for a clip
       */
      getVideoEffects: (clipId: string) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          return [];
        }
        return effectsBridge.getEffects(clipId);
      },

      /**
       * Get a specific video effect by ID
       */
      getVideoEffect: (clipId: string, effectId: string) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          return undefined;
        }
        return effectsBridge.getEffect(clipId, effectId);
      },

      // Color grading actions

      /**
       * Update color grading settings for a clip
       * Apply color grading adjustments
       */
      updateColorGrading: (
        clipId: string,
        settings: Partial<ColorGradingSettings>,
      ) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return false;
        }

        // Apply each setting type
        if (settings.colorWheels) {
          const result = effectsBridge.applyColorWheels(
            clipId,
            settings.colorWheels,
          );
          if (!result.success) {
            console.error("Failed to apply color wheels:", result.error);
            return false;
          }
        }

        if (settings.curves) {
          const result = effectsBridge.applyCurves(clipId, settings.curves);
          if (!result.success) {
            console.error("Failed to apply curves:", result.error);
            return false;
          }
        }

        if (settings.lut) {
          const result = effectsBridge.applyLUT(clipId, settings.lut);
          if (!result.success) {
            console.error("Failed to apply LUT:", result.error);
            return false;
          }
        }

        if (settings.hsl) {
          const result = effectsBridge.applyHSL(clipId, settings.hsl);
          if (!result.success) {
            console.error("Failed to apply HSL:", result.error);
            return false;
          }
        }

        // Trigger re-render by updating project state
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return true;
      },

      /**
       * Get color grading settings for a clip
       */
      getColorGrading: (clipId: string) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          return {};
        }
        return effectsBridge.getColorGrading(clipId);
      },

      /**
       * Reset color grading to defaults for a clip
       */
      resetColorGrading: (clipId: string) => {
        const effectsBridge = getEffectsBridge();
        if (!effectsBridge.isInitialized()) {
          console.error("EffectsBridge not initialized");
          return false;
        }

        const result = effectsBridge.resetColorGrading(clipId);
        if (!result.success) {
          console.error("Failed to reset color grading:", result.error);
          return false;
        }

        // Trigger re-render by updating project state
        set({ project: { ...get().project, modifiedAt: Date.now() } });
        return true;
      },

      // Audio effects actions

      /**
       * Add an audio effect to a clip
       * Apply audio effects
       */
      addAudioEffect: (clipId: string, effect: Effect) => {
        const { project } = get();

        for (const track of project.timeline.tracks) {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex !== -1) {
            beginPropertySnapshot(clipId);
            const clip = track.clips[clipIndex];
            const currentAudioEffects = clip.audioEffects || [];
            const updatedAudioEffects = [...currentAudioEffects, effect];
            const updatedClip = { ...clip, audioEffects: updatedAudioEffects };
            const updatedClips = [...track.clips];
            updatedClips[clipIndex] = updatedClip;
            const updatedTrack = { ...track, clips: updatedClips };
            const updatedTracks = project.timeline.tracks.map((t) =>
              t.id === track.id ? updatedTrack : t,
            );
            const updatedProject = {
              ...project,
              timeline: { ...project.timeline, tracks: updatedTracks },
              modifiedAt: Date.now(),
            };
            set({ project: updatedProject });
            return true;
          }
        }
        return false;
      },

      /**
       * Update an audio effect on a clip
       * Update audio effect parameters
       */
      updateAudioEffect: (
        clipId: string,
        effectId: string,
        params: Record<string, unknown>,
      ) => {
        const { project } = get();

        for (const track of project.timeline.tracks) {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex !== -1) {
            const clip = track.clips[clipIndex];
            const audioEffects = clip.audioEffects || [];
            const effectIndex = audioEffects.findIndex(
              (e) => e.id === effectId,
            );
            if (effectIndex !== -1) {
              beginPropertySnapshot(clipId);
              const effect = audioEffects[effectIndex];
              const updatedEffect = {
                ...effect,
                params: { ...effect.params, ...params },
              };
              const updatedAudioEffects = [...audioEffects];
              updatedAudioEffects[effectIndex] = updatedEffect;
              const updatedClip = {
                ...clip,
                audioEffects: updatedAudioEffects,
              };
              const updatedClips = [...track.clips];
              updatedClips[clipIndex] = updatedClip;
              const updatedTrack = { ...track, clips: updatedClips };
              const updatedTracks = project.timeline.tracks.map((t) =>
                t.id === track.id ? updatedTrack : t,
              );
              const updatedProject = {
                ...project,
                timeline: { ...project.timeline, tracks: updatedTracks },
                modifiedAt: Date.now(),
              };
              set({ project: updatedProject });
              return true;
            }
          }
        }
        return false;
      },

      /**
       * Remove an audio effect from a clip
       */
      removeAudioEffect: (clipId: string, effectId: string) => {
        const { project } = get();

        for (const track of project.timeline.tracks) {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex !== -1) {
            beginPropertySnapshot(clipId);
            const clip = track.clips[clipIndex];
            const audioEffects = clip.audioEffects || [];
            const updatedAudioEffects = audioEffects.filter(
              (e) => e.id !== effectId,
            );
            const updatedClip = { ...clip, audioEffects: updatedAudioEffects };
            const updatedClips = [...track.clips];
            updatedClips[clipIndex] = updatedClip;
            const updatedTrack = { ...track, clips: updatedClips };
            const updatedTracks = project.timeline.tracks.map((t) =>
              t.id === track.id ? updatedTrack : t,
            );
            const updatedProject = {
              ...project,
              timeline: { ...project.timeline, tracks: updatedTracks },
              modifiedAt: Date.now(),
            };
            set({ project: updatedProject });
            return true;
          }
        }
        return false;
      },

      /**
       * Toggle an audio effect's enabled state
       */
      toggleAudioEffect: (
        clipId: string,
        effectId: string,
        enabled: boolean,
      ) => {
        const { project } = get();

        for (const track of project.timeline.tracks) {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex !== -1) {
            const clip = track.clips[clipIndex];
            const audioEffects = clip.audioEffects || [];
            const effectIndex = audioEffects.findIndex(
              (e) => e.id === effectId,
            );
            if (effectIndex !== -1) {
              beginPropertySnapshot(clipId);
              const effect = audioEffects[effectIndex];
              const updatedEffect = { ...effect, enabled };
              const updatedAudioEffects = [...audioEffects];
              updatedAudioEffects[effectIndex] = updatedEffect;
              const updatedClip = {
                ...clip,
                audioEffects: updatedAudioEffects,
              };
              const updatedClips = [...track.clips];
              updatedClips[clipIndex] = updatedClip;
              const updatedTrack = { ...track, clips: updatedClips };
              const updatedTracks = project.timeline.tracks.map((t) =>
                t.id === track.id ? updatedTrack : t,
              );
              const updatedProject = {
                ...project,
                timeline: { ...project.timeline, tracks: updatedTracks },
                modifiedAt: Date.now(),
              };
              set({ project: updatedProject });
              return true;
            }
          }
        }
        return false;
      },

      setClipSpeed: (
        clipId: string,
        options: {
          speed?: number;
          reversed?: boolean;
          affectLinkedAudio?: boolean;
        },
      ) => {
        const { project } = get();
        const speedEngine = getSpeedEngine();

        const owner = project.timeline.tracks.find((t) =>
          t.clips.some((c) => c.id === clipId),
        );
        const target = owner?.clips.find((c) => c.id === clipId);
        if (!owner || !target) return false;

        const current = readClipSpeed(target);
        const speed =
          options.speed !== undefined && Number.isFinite(options.speed) && options.speed > 0
            ? options.speed
            : current.speed;
        const reversed = options.reversed ?? current.reversed;

        // Linked audio is the separate clip carrying the same media — the one
        // "separate audio" produces. Retiming picture without sound desyncs them.
        const linkedIds = new Set<string>([clipId]);
        if (options.affectLinkedAudio !== false) {
          for (const track of project.timeline.tracks) {
            if (track.type !== "audio") continue;
            for (const c of track.clips) {
              if (c.id !== clipId && c.mediaId === target.mediaId) linkedIds.add(c.id);
            }
          }
        }

        // One snapshot for the whole retime, so Ctrl+Z restores picture and sound
        // together rather than leaving them at different speeds.
        beginPropertySnapshot(clipId);

        suppressSpeedSnapshot = true;
        const tracks = project.timeline.tracks.map((track) => {
          if (!track.clips.some((c) => linkedIds.has(c.id))) return track;
          return {
            ...track,
            clips: track.clips.map((c) => {
              if (!linkedIds.has(c.id)) return c;
              // A clip's retimed length: the source it spans, divided by the rate
              // it's played at. `duration` is timeline seconds while in/out points
              // are source seconds, so leaving duration alone is what made a 2x clip
              // run out of source halfway and freeze on its last frame for the rest
              // of its slot.
              const span = Math.max(0, c.outPoint - c.inPoint);
              const duration = span > 0 ? span / speed : c.duration;
              // The engine is what the video renderers and the rate scheduler read;
              // the clip fields are the fallback for projects saved before the
              // engine's state was persisted. Both are written so neither reader
              // disagrees with the other. See readClipSpeed.
              speedEngine.setClipSpeed(c.id, speed, duration);
              speedEngine.setReverse(c.id, reversed, duration);
              return { ...c, speed, reversed, duration };
            }),
          };
        });
        suppressSpeedSnapshot = false;

        const updatedProject = {
          ...project,
          timeline: { ...project.timeline, tracks },
          modifiedAt: Date.now(),
        };
        commitProject({
          ...updatedProject,
          timeline: {
            ...updatedProject.timeline,
            duration: calculateTimelineDuration(updatedProject),
          },
        });

        return true;
      },

      setClipVolumeAutomation: (
        clipId: string,
        points: AutomationPoint[] | null,
      ) => {
        const { project } = get();

        for (const track of project.timeline.tracks) {
          const clipIndex = track.clips.findIndex((c) => c.id === clipId);
          if (clipIndex === -1) continue;

          beginPropertySnapshot(clipId);
          const clip = track.clips[clipIndex];
          const automation = { ...(clip.automation ?? {}) };
          if (points && points.length > 0) {
            automation.volume = [...points].sort((a, b) => a.time - b.time);
          } else {
            delete automation.volume;
          }

          const updatedClip = {
            ...clip,
            automation:
              Object.keys(automation).length > 0 ? automation : undefined,
          };
          const updatedClips = [...track.clips];
          updatedClips[clipIndex] = updatedClip;
          const updatedTracks = project.timeline.tracks.map((t) =>
            t.id === track.id ? { ...t, clips: updatedClips } : t,
          );
          set({
            project: {
              ...project,
              timeline: { ...project.timeline, tracks: updatedTracks },
              modifiedAt: Date.now(),
            },
          });
          return true;
        }
        return false;
      },

      setClipVolume: (clipId: string, volume: number) => {
        const clamped = Math.max(0, Math.min(4, volume));
        return updateClipInPlace(get, set, clipId, (clip) => ({
          ...clip,
          volume: clamped,
        }));
      },

      setClipPan: (clipId: string, pan: number) => {
        const clamped = Math.max(-1, Math.min(1, pan));
        return updateClipInPlace(get, set, clipId, (clip) => {
          // Both render paths read pan off the clip's `pan` effect rather than a
          // top-level field, so keep that as the single source of truth.
          const others = (clip.effects ?? []).filter((e) => e.type !== "pan");
          return {
            ...clip,
            effects: [
              ...others,
              {
                id: `pan-${clipId}`,
                type: "pan",
                params: { value: clamped },
                enabled: true,
              } as Effect,
            ],
          };
        });
      },

      /**
       * Get all audio effects for a clip
       */
      getAudioEffects: (clipId: string) => {
        const { project } = get();

        for (const track of project.timeline.tracks) {
          const clip = track.clips.find((c) => c.id === clipId);
          if (clip) {
            return clip.audioEffects || [];
          }
        }
        return [];
      },

      /**
       * Update keyframes for a clip
       * Keyframe animation support
       */
      /**
       * Every animation on a media clip lands here: the keyframe editor, the
       * motion presets, the motion-path tool, and the entry/exit transitions,
       * which compile down to `kf-entry-*` / `kf-exit-*` keyframes. Recorded as
       * one `keyframe/setAll`, so all of them undo in a single step.
       */
      updateClipKeyframes: (clipId: string, keyframes: Keyframe[]) => {
        const before = get().project;
        const applied = updateClipInPlaceWithoutHistory(
          get,
          set,
          clipId,
          (clip) => ({ ...clip, keyframes }),
        );
        if (!applied) return false;

        get().actionExecutor.recordApplied(
          {
            type: "keyframe/setAll",
            id: uuidv4(),
            timestamp: Date.now(),
            params: { clipId, keyframes },
          },
          before,
        );
        return true;
      },

      setClipAudioFade: async (clipId, fade) => {
        const clip = get()
          .project.timeline.tracks.flatMap((t) => t.clips)
          .find((c) => c.id === clipId);
        const limit = clip?.duration ?? 0;
        const params: { clipId: string; fadeIn?: number; fadeOut?: number } = {
          clipId,
        };
        if (fade.fadeIn !== undefined)
          params.fadeIn = clampSoundFade(fade.fadeIn, limit);
        if (fade.fadeOut !== undefined)
          params.fadeOut = clampSoundFade(fade.fadeOut, limit);
        return get().executeAction({
          type: "audio/setFade",
          id: uuidv4(),
          timestamp: Date.now(),
          params,
        } as Action);
      },

      setClipFades: async (clipId, fades) => {
        const state = get();
        const sides = {
          ...(fades.fadeIn !== undefined ? { fadeIn: fades.fadeIn } : {}),
          ...(fades.fadeOut !== undefined ? { fadeOut: fades.fadeOut } : {}),
          easingIn: fades.easingIn,
          easingOut: fades.easingOut,
        };
        const wantPicture = fades.only !== "sound";
        const wantSound = fades.only !== "picture";

        const track = state.project.timeline.tracks.find((t) =>
          t.clips.some((c) => c.id === clipId),
        );
        const clip = track?.clips.find((c) => c.id === clipId);
        if (track && clip) {
          let picture = false;
          let sound = false;
          if (wantPicture && track.type !== "audio") {
            picture = state.updateClipKeyframes(
              clipId,
              withClipFades(clip.keyframes, {
                ...sides,
                duration: clip.duration,
                opacity: clip.transform?.opacity ?? 1,
              }) as Keyframe[],
            );
          }
          if (wantSound && (track.type === "audio" || track.type === "video")) {
            const result = await get().setClipAudioFade(clipId, fades);
            if (!result.success)
              return {
                found: true,
                picture,
                sound: false,
                error: result.error?.message ?? "Could not set the sound fade",
              };
            sound = true;
          }
          return { found: true, picture, sound };
        }

        if (!wantPicture) return { found: false, picture: false, sound: false };
        const text = state.getTextClip(clipId);
        if (text) {
          const updated = state.updateTextClipKeyframes(
            clipId,
            withClipFades(text.keyframes, {
              ...sides,
              duration: text.duration,
              opacity: text.transform?.opacity ?? 1,
            }) as Keyframe[],
          );
          return { found: true, picture: !!updated, sound: false };
        }
        const graphic =
          state.getShapeClip(clipId) ??
          state.getSVGClip(clipId) ??
          state.getStickerClip(clipId);
        if (graphic) {
          const updated = state.updateGraphicClipKeyframes(
            clipId,
            withClipFades(graphic.keyframes, {
              ...sides,
              duration: graphic.duration,
              opacity: graphic.transform?.opacity ?? 1,
            }) as Keyframe[],
          );
          return { found: true, picture: updated, sound: false };
        }
        return { found: false, picture: false, sound: false };
      },
    };
  }),
);

watchClipHistory();
