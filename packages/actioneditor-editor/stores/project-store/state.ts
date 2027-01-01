/**
 * The project store's state: ProjectState (every field and action of useProjectStore), the
 * option types its actions take, and ProjectStoreContext, which each slice is made from.
 * Part of the project store (../project-store.ts).
 */
import type { StoreApi } from "zustand";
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
  CreateLayerOptions,
  PhotoBlendMode,
  RetouchingTool,
  AdjustmentType,
  AdjustmentParams,
  Effect,
  Keyframe,
  AutomationPoint,
  Transform,
  GraphicConversionPayload,
  GraphicConversionTarget,
  ClipTimingPolicy,
  SourceLineage,
} from "@actioneditor/core";
import type { ActionExecutor, ActionHistory } from "@actioneditor/core";
import type {
  VideoEffect,
  VideoEffectType,
  ColorGradingSettings,
} from "../../bridges/effects-bridge";
import type { AutoSaveMetadata } from "../../services/auto-save";
import type { ClipHistoryEntry } from "../project/index";
import type { HistoryTimelineEntry } from "../history-order";
import type { OrphanSweepPlan } from "../../services/media-orphan-sweep";
import type { SceneClip, Object3DClip, ObjectAction } from "@actioneditor/core";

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
  /** Fetched to show what a table row looks like: no change to the project that is to be saved. */
  preview?: boolean;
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
  /** A crop takes the place of one that moves (its keyframes), unless they are to stay. */
  updateClipTransform: (
    clipId: string,
    transform: Partial<Transform>,
    options?: { keepCropKeyframes?: boolean },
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
  /** All of them at once, as one undo step: they follow clips that were moved or play at another speed. */
  replaceSubtitles: (subtitles: readonly import("@actioneditor/core").Subtitle[]) => void;
  updateSubtitle: (
    subtitleId: string,
    updates: Partial<import("@actioneditor/core").Subtitle>,
  ) => void;
  /** Changes many cues as one edit, each its own way; see {@link ProjectState.addSubtitles}. */
  updateSubtitles: (
    changes: ReadonlyMap<string, Partial<import("@actioneditor/core").Subtitle>>,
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
  getLottieClip: (clipId: string) => LottieClip | undefined;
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
  getPluginClip: (clipId: string) => PluginClip | undefined;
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
  /** The project with the clips the engines hold (text, graphics, plugins) written into it. */
  getFullProject: () => Project;
}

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
 * What each slice of the store is made from (stores/project-store/*-slice.ts): zustand's set and
 * get, and the values the store's creator makes once.
 */
export interface ProjectStoreContext {
  set: StoreApi<ProjectState>["setState"];
  get: () => ProjectState;
  actionHistory: ActionHistory;
  actionExecutor: ActionExecutor;
  engineContentEnd: () => number;
  commitProject: (project: Project) => void;
}
