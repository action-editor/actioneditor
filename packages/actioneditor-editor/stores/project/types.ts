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
  Transform,
  Subtitle,
  Mask,
} from "@actioneditor/core";
import { ActionExecutor, ActionHistory } from "@actioneditor/core";
import type {
  VideoEffect,
  VideoEffectType,
  ColorGradingSettings,
} from "../../bridges/effects-bridge";
import type { AutoSaveMetadata } from "../../services/auto-save";
import type { EngineClipSideband } from "../engine-clip-sideband";
import type { HistoryTrack } from "../history-track";

export type ClipHistoryEntryType =
  | "shape"
  | "text"
  | "svg"
  | "sticker"
  | "lottie"
  /** A clip drawn by a clip kind; one entry type for every kind. */
  | "plugin"
  | "timeline"
  | "subtitle"
  /** A change to one clip's masks; snapshots hold that clip's whole mask list. */
  | "mask"
  /**
   * A change to one clip's speed: base rate, reverse, ramp keyframes, freeze
   * frames, pitch correction. Snapshots hold the clip's whole `ClipSpeedData`,
   * since all of it but the base rate lives in the SpeedEngine rather than on the
   * clip. `null` means the clip had no speed data at all.
   */
  | "speed"
  /**
   * A change to the timeline's marker list. Snapshots hold the WHOLE list rather
   * than one marker, because adding and removing are list operations and there is
   * no per-marker create/delete path — `clipId` is the constant
   * {@link TIMELINE_LIST_ID}, not a marker id.
   */
  | "markers"
  /**
   * A bulk change to the timeline's subtitle list — an SRT import, a style preset
   * applied to every cue, a caption added. Snapshots hold the whole list, for the
   * same reason as `markers`. Single-cue edits use `subtitle` instead, which is
   * keyed on the cue's own id.
   */
  | "subtitles"
  /**
   * What an undo group did to `project.motion`: one clip's motion entry (`null` is
   * none), or, under {@link TIMELINE_LIST_ID}, the project's Look. Only ever part
   * of a group.
   */
  | "motion"
  /**
   * A change to one of the runtime engines that owns its state outside the
   * project tree: particle effects, background-removal settings, adjustment
   * layers, compound clips, or motion tracks.
   *
   * Snapshots hold the engine's whole serialized state — the same value the save
   * path collects — because these engines expose no per-item history and their
   * items reference each other (a compound clip and its instances, a track and
   * its attachments), so a partial restore can leave a dangling reference.
   * `clipId` is {@link TIMELINE_LIST_ID}; the engine is named by the type.
   */
  | "engine:sceneClips"
  | "engine:object3dClips"
  | "engine:particles"
  | "engine:backgroundRemoval"
  | "engine:adjustmentLayers"
  | "engine:nestedSequences"
  | "engine:motionTracking"
  | "engine:photoProjects";

/**
 * The `clipId` used by history entries that snapshot a timeline-level list.
 *
 * `ClipHistoryEntry.clipId` is required and every other entry type keys on a real
 * clip; these entries have no single subject, so they share one sentinel that
 * cannot collide with a generated clip id.
 */
export const TIMELINE_LIST_ID = "__timeline__";

export interface ClipHistoryEntry {
  type: ClipHistoryEntryType;
  /**
   * When the edit happened, in epoch ms.
   *
   * Load-bearing, not decoration: clip history and {@link ActionHistory} are two
   * separate stacks, and undo has to pop whichever holds the more recent edit.
   * Without a comparable timestamp on both, undo can only guess an order, and it
   * used to drain this stack first — so adding a title and then moving a video
   * clip meant Ctrl+Z removed the title and left the move in place.
   *
   * For a debounced entry this is the last mutation inside the debounce window,
   * not the moment the timer fired, so a slider drag orders against other edits
   * by when the user actually touched it.
   */
  timestamp: number;
  /** 'create' means undo = delete; 'delete' means undo = re-create; 'property-change' stores before/after snapshots */
  action: "create" | "delete" | "property-change";
  clipId: string;
  trackId: string;
  /**
   * The clip as it was, used by create/delete undo. Mask entries instead carry
   * the clip's previous mask list, since a mask is not itself a clip — they are
   * always `property-change`, so the create/delete paths never read this.
   */
  clipData: ShapeClip | TextClip | SVGClip | StickerClip | LottieClip | PluginClip | Mask[];
  hadEmptyTrackUndo?: boolean;
  trackType?: "video" | "audio" | "image" | "text" | "graphics" | "captions";
  /**
   * For a delete: the track the clip was taken from, as it was then. A save
   * writes no track without clips, so a delete's step that comes back with the
   * saved history can name a track the project no longer has; undo puts the
   * track back from this first (history-track.ts). Steps saved before this have
   * none, and the track is rebuilt from the clip's kind.
   */
  track?: HistoryTrack;
  /** For property-change: the clip state before the edit */
  beforeSnapshot?: unknown;
  /** For property-change: the clip state after the edit */
  afterSnapshot?: unknown;
  /**
   * The {@link ActionHistory} group that was open when this edit landed, so a
   * gesture spanning both stacks (a graphic insert: shape clips here, keyframes
   * and tracks there) undoes and redoes as one step. Stamped by the store's clip
   * history watcher, not by each push site.
   */
  groupId?: string;
  /**
   * A removed title's, SVG's or shape's saved-template data (its side-band
   * record and extension-blob entries), taken out with the clip so the next save
   * does not write it back. Set by a delete, and by the undo of a create; undo
   * of the delete and redo of the create put it back.
   */
  sideband?: EngineClipSideband;
}

/**
 * @deprecated Unused, and drifted from the interface the store actually
 * implements. The live one is `ProjectState` in `stores/project-store/state.ts`;
 * add store members there.
 */
export interface ProjectState {
  project: Project;
  photoProjects: Map<string, PhotoProject>;
  actionExecutor: ActionExecutor;
  actionHistory: ActionHistory;
  historyVersion: number;
  clipUndoStack: ClipHistoryEntry[];
  clipRedoStack: ClipHistoryEntry[];
  isLoading: boolean;
  error: string | null;
  clipboard: Clip[];
  copiedEffects: Effect[];

  createNewProject: (
    name?: string,
    settings?: Partial<ProjectSettings>,
  ) => void;
  loadProject: (project: Project) => void;
  renameProject: (name: string) => Promise<ActionResult>;
  updateSettings: (settings: Partial<ProjectSettings>) => Promise<ActionResult>;

  importMedia: (file: File) => Promise<ActionResult>;
  deleteMedia: (mediaId: string) => Promise<ActionResult>;
  renameMedia: (mediaId: string, name: string) => Promise<ActionResult>;
  getMediaItem: (mediaId: string) => MediaItem | undefined;

  addTrack: (
    trackType: "video" | "audio" | "image" | "text" | "graphics" | "captions",
    position?: number,
  ) => Promise<ActionResult>;
  removeTrack: (trackId: string) => Promise<ActionResult>;
  reorderTrack: (trackId: string, newPosition: number) => Promise<ActionResult>;
  lockTrack: (trackId: string, locked: boolean) => Promise<ActionResult>;
  hideTrack: (trackId: string, hidden: boolean) => Promise<ActionResult>;
  muteTrack: (trackId: string, muted: boolean) => Promise<ActionResult>;
  soloTrack: (trackId: string, solo: boolean) => Promise<ActionResult>;
  getTrack: (trackId: string) => Track | undefined;

  addClip: (
    trackId: string,
    mediaId: string,
    startTime: number,
  ) => Promise<ActionResult>;
  removeClip: (clipId: string) => Promise<ActionResult>;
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
  updateClipTransform: (
    clipId: string,
    transform: Partial<Transform>,
  ) => boolean;

  copyClips: (clipIds: string[]) => void;
  pasteClips: (trackId: string, startTime: number) => Promise<ActionResult[]>;
  duplicateClip: (clipId: string) => Promise<ActionResult>;
  copyEffects: (clipId: string) => void;
  pasteEffects: (clipId: string) => Promise<ActionResult>;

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
  deleteTextClip: (clipId: string) => boolean;

  applyTextAnimationPreset: (
    clipId: string,
    preset: import("@actioneditor/core").TextAnimationId,
    inDuration?: number,
    outDuration?: number,
    params?: Partial<TextAnimationParams>,
  ) => TextClip | null;
  getAvailableAnimationPresets: () => TextAnimationPreset[];

  addSubtitle: (subtitle: Subtitle) => Promise<void>;
  removeSubtitle: (subtitleId: string) => void;
  updateSubtitle: (subtitleId: string, updates: Partial<Subtitle>) => void;
  getSubtitle: (subtitleId: string) => Subtitle | undefined;
  importSRT: (srtContent: string) => { success: boolean; errors: string[] };
  exportSRT: () => string;
  applySubtitleStylePreset: (presetName: string) => boolean;
  getSubtitleStylePresets: () => string[];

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
  deleteSVGClip: (clipId: string) => boolean;
  createStickerClip: (clip: StickerClip) => StickerClip | null;
  getStickerClip: (clipId: string) => StickerClip | undefined;
  deleteStickerClip: (clipId: string) => boolean;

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

  updateColorGrading: (
    clipId: string,
    settings: Partial<ColorGradingSettings>,
  ) => boolean;
  getColorGrading: (clipId: string) => ColorGradingSettings;
  resetColorGrading: (clipId: string) => boolean;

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

  updateClipKeyframes: (clipId: string, keyframes: Keyframe[]) => boolean;

  undo: () => Promise<ActionResult>;
  redo: () => Promise<ActionResult>;
  canUndo: () => boolean;
  canRedo: () => boolean;

  executeAction: (action: Action) => Promise<ActionResult>;
  getTimelineDuration: () => number;

  initializeAutoSave: () => Promise<void>;
  checkForRecovery: () => Promise<AutoSaveMetadata[]>;
  recoverFromAutoSave: (saveId: string) => Promise<boolean>;
  forceSave: () => Promise<void>;
  getFullProject: () => Project;
}

export type {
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
  PhotoProject,
  CreateLayerOptions,
  PhotoBlendMode,
  RetouchingTool,
  AdjustmentType,
  AdjustmentParams,
  Effect,
  Keyframe,
  Transform,
  Subtitle,
  VideoEffect,
  VideoEffectType,
  ColorGradingSettings,
  AutoSaveMetadata,
};
