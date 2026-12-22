/**
 * PLUGGABLE SEAM: track types (index: docs/PLUGGABLE-SEAMS.md)
 *
 * The editor's track types, described once.
 *
 * `Track.type` is `TrackTypeId`, and the lists and per-type switches that used
 * to retype the ten names read this table instead:
 *
 *   - types/timeline.ts: isImageTrackType, isPictureTrackType,
 *     compareTrackPaintOrder, contentRowInsertIndex
 *   - actions/action-validator.ts: the track/add check and its message
 *   - actions/action-executor.ts: a new row's default name (track/add)
 *   - lib/media/drop-plan.ts: NON_MEDIA_TRACK_TYPES, trackCanHoldMedia,
 *     whatTrackHolds, isPictureRow
 *   - lib/mcp/tools/editor/session.ts: editor_add_track's `type` enum, and the
 *     same list in packages/actioneditor-editor/services/mcp-editor-ops/lifecycle.ts
 *     (editorAddTrack)
 *   - packages/actioneditor-editor/editor/timeline/utils.ts: getTrackInfo,
 *     getClipStyle, and the Add Track menu (TRACK_TYPE_UI, ADD_TRACK_MENU);
 *     the icons and colours live there, in a Record<TrackTypeId, …>, so a new
 *     id does not compile until it is given them.
 *
 * This file imports nothing, so the server-side converter and the MCP tool
 * list can read it without loading the engine.
 *
 * What plugs in: nothing at run time. The table is closed and built-in only:
 * `TrackTypeId` is derived from it, so `Track.type` is a union the compiler
 * checks. There is no register function on purpose (NOT YET PLUGGABLE below
 * says why).
 *
 * To add a type: add a row to TRACK_TYPES (its place in the table is its
 * place in every derived list), give it its look in TRACK_TYPE_UI
 * (packages/actioneditor-editor/editor/timeline/utils.ts, which does not
 * compile without it) and its name under `toolbar.trackTypes.<id>` in
 * lib/i18n/messages/<locale>/timeline.json, then write it into each layer
 * listed under NOT YET PLUGGABLE.
 *
 * Do not: retype the names, or add `type === "..."` for a fact that is a
 * column of this table (what the row holds, whether it stacks, where it
 * paints, whether the agent may add it). For a new fact, add a column to
 * `TrackTypeDefinition` and read it with `trackTypeDef`.
 *
 * Tests: test/track-types.test.ts, test/track-paint-order.test.ts,
 * test/media-drop.test.ts.
 *
 * NOT YET PLUGGABLE. There is no registerTrackType(): a type added only to
 * this table would be listed, named, validated and given a lane header, and
 * then not drawn, not heard and not saved. Until the layers below read the
 * table (or a per-type hook), a new track type still has to be written into
 * each of them by hand (file: function):
 *
 * Draws it (preview)
 *   - packages/actioneditor-editor/editor/Preview.tsx: renderFallbackFrame,
 *     renderOverlayClipsInTrackOrder, canUseNativeVideoPlayback,
 *     collectAlignmentCandidates, setupAudioFromAudioTrack,
 *     preDecodeAllAudioBuffers
 *   - packages/actioneditor-editor/editor/preview/: useRenderFrameDirectly
 *     (use-render-frame.ts), useCanvasClick (use-canvas-pointer.ts), and the
 *     playback that filters tracks by type (use-playback-loop.ts,
 *     use-native-playback.ts)
 *   - packages/actioneditor-editor/editor/preview/playback-order.ts:
 *     nativePlaybackKeepsRowOrder, gpuCompositeKeepsRowOrder
 *   - packages/actioneditor-editor/editor/preview/canvas-renderers.ts
 * Draws and mixes it (export)
 *   - packages/actioneditor-core/src/video/video-engine.ts: renderFrame,
 *     getActiveSubtitles, getActiveLottieClips, getActivePluginClips
 *   - packages/actioneditor-core/src/export/export-engine.ts:
 *     renderTimelineAudio, calculateTimelineDuration, resolveExportDuration,
 *     openCopySources, planCopyJoinAudioRow (and copy-join-plan.ts,
 *     copy-join-audio.ts, export-chunk-key.ts, source-upscale.ts)
 *   - packages/actioneditor-core/src/audio/audio-engine.ts:
 *     getAudioTracksAtTime, getChannelStates
 *   - packages/actioneditor-core/src/playback/playback-controller.ts:
 *     setupTracksInAudioGraph, getAudioClipsAtTime, preloadAudioBuffers
 * Saves and reopens it
 *   - lib/template/converter.ts: openReelToShotstack, ownRowFor,
 *     shotstackToOpenReel (an unknown type is written as a video clip)
 *   - lib/editor/sideband/track-meta.ts: trackMetaFor / the saved
 *     `openreelTrack` marker, isLegacyCaptionsTrack
 * Edits it
 *   - packages/actioneditor-core/src/types/actions.ts: TrackAction
 *     "track/add" retypes the union for `trackType` (should be TrackTypeId)
 *   - packages/actioneditor-core/src/timeline/track-manager.ts:
 *     canAcceptMediaType; timeline/clip-manager.ts: canTrackAcceptClip;
 *     timeline/ripple-range.ts: planRippleRange
 *   - packages/actioneditor-editor/stores/project-store/: addTrack
 *     (tracks-slice.ts), addScene3DTrack and addObject3DTrack
 *     (scene3d-slice.ts), the clip undo/redo "is the row empty" checks
 *     (history-slice.ts); stores/project/project-helpers.ts:
 *     calculateContentDuration, syncBackgroundTrackLength;
 *     stores/project/types.ts (`trackType` unions)
 *   - packages/actioneditor-editor/services/mcp-editor-ops/: editorAddTrack
 *     (lifecycle.ts) and the per-type add_* ops
 * Shows it
 *   - packages/actioneditor-editor/editor/timeline/TrackLane.tsx,
 *     TrackHeader.tsx, TrackAddButton.tsx (the row's own "+" menu, one
 *     bespoke block per type), ClipComponent.tsx, keyframe-rows.ts
 *   - packages/actioneditor-editor/editor/Timeline.tsx: the 3D and backdrop
 *     items of the Add Track menu call their own actions
 *   - packages/actioneditor-editor/editor/InspectorPanel.tsx (sections by
 *     track type), audio-mixer/AudioMixer.tsx, ChannelStrip.tsx
 *   - lib/i18n/messages/<locale>/timeline.json: toolbar.trackTypes.<id>
 */

/** A media file's kind, as the drop rules name it (lib/media/drop-plan.ts). */
export type TrackMediaKind = "video" | "audio" | "image";

export interface TrackTypeDefinition {
  readonly id: string;
  /** A new row is named "<defaultName> <n>" (action-executor, track/add). */
  readonly defaultName: string;
  /** The type's name in the Add Track menu: a key of `timeline.toolbar`. */
  readonly labelKey: string;
  /**
   * Where the row's clips live. Only "track-clips" rows keep media in
   * `Track.clips`; "engine" rows are drawn from the title, graphics or 3D
   * engine and "subtitles" rows from `Timeline.subtitles`, so a media clip
   * found in one is misplaced (NON_MEDIA_TRACK_TYPES).
   */
  readonly storage: "track-clips" | "engine" | "subtitles";
  /** The kinds of file the row takes when one is dropped or added on it. */
  readonly holdsMedia: readonly TrackMediaKind[];
  /** Also takes a video that has sound, and plays only its sound. */
  readonly takesVideoSound: boolean;
  /** What the row holds, for "<row> holds … only" (whatTrackHolds). */
  readonly holdsNoun: string;
  /** Its clips paint a still image (isImageTrackType). */
  readonly stillImage: boolean;
  /** Its clips are pictures that can fill the frame (isPictureTrackType). */
  readonly picture: boolean;
  /**
   * "behind": drawn before every other row whatever its index
   * (compareTrackPaintOrder). "stack": by index, 0 at the front.
   */
  readonly paintOrder: "stack" | "behind";
  /**
   * Whether the row's index decides what covers what. A row that does not
   * stack (sound, captions, the backdrop) is appended at the bottom; one that
   * does is inserted where the footage cannot hide it (contentRowInsertIndex).
   */
  readonly stacks: boolean;
  /** At most one per project: named and labelled without a number. */
  readonly singleton: boolean;
  /**
   * Offered by the agent's editor_add_track. The 3D types are not: a 3D row
   * is made together with its scene by its own action.
   */
  readonly mcpAddable: boolean;
}

/** In the order every list derived from it is emitted. Do not reorder. */
export const TRACK_TYPES = [
  {
    id: "video",
    defaultName: "Video",
    labelKey: "trackTypes.video",
    storage: "track-clips",
    holdsMedia: ["video"],
    takesVideoSound: false,
    holdsNoun: "video",
    stillImage: false,
    picture: true,
    paintOrder: "stack",
    stacks: true,
    singleton: false,
    mcpAddable: true,
  },
  {
    id: "audio",
    defaultName: "Audio",
    labelKey: "trackTypes.audio",
    storage: "track-clips",
    holdsMedia: ["audio"],
    takesVideoSound: true,
    holdsNoun: "sound",
    stillImage: false,
    picture: false,
    paintOrder: "stack",
    stacks: false,
    singleton: false,
    mcpAddable: true,
  },
  {
    id: "image",
    defaultName: "Image",
    labelKey: "trackTypes.image",
    storage: "track-clips",
    holdsMedia: ["image"],
    takesVideoSound: false,
    holdsNoun: "stills",
    stillImage: true,
    picture: true,
    paintOrder: "stack",
    stacks: true,
    singleton: false,
    mcpAddable: true,
  },
  {
    id: "text",
    defaultName: "Text",
    labelKey: "trackTypes.text",
    storage: "engine",
    holdsMedia: [],
    takesVideoSound: false,
    holdsNoun: "titles",
    stillImage: false,
    picture: false,
    paintOrder: "stack",
    stacks: true,
    singleton: false,
    mcpAddable: true,
  },
  {
    id: "graphics",
    defaultName: "Graphics",
    labelKey: "trackTypes.graphics",
    storage: "engine",
    holdsMedia: [],
    takesVideoSound: false,
    holdsNoun: "shapes, SVGs and stickers",
    stillImage: false,
    picture: false,
    paintOrder: "stack",
    stacks: true,
    singleton: false,
    mcpAddable: true,
  },
  {
    id: "captions",
    defaultName: "Captions",
    labelKey: "trackTypes.captions",
    storage: "subtitles",
    holdsMedia: [],
    takesVideoSound: false,
    holdsNoun: "captions",
    stillImage: false,
    picture: false,
    paintOrder: "stack",
    stacks: false,
    singleton: false,
    mcpAddable: true,
  },
  {
    id: "presenter",
    defaultName: "Presenter",
    labelKey: "trackTypes.presenter",
    storage: "track-clips",
    holdsMedia: [],
    takesVideoSound: false,
    holdsNoun: "presenters",
    stillImage: false,
    picture: true,
    paintOrder: "stack",
    stacks: true,
    singleton: false,
    mcpAddable: true,
  },
  {
    id: "scene3d",
    defaultName: "3D Scene",
    labelKey: "trackTypes.scene3d",
    storage: "engine",
    holdsMedia: [],
    takesVideoSound: false,
    holdsNoun: "3D",
    stillImage: false,
    picture: true,
    paintOrder: "stack",
    stacks: true,
    singleton: false,
    mcpAddable: false,
  },
  {
    id: "object3d",
    defaultName: "3D Object",
    labelKey: "trackTypes.object3d",
    storage: "engine",
    holdsMedia: [],
    takesVideoSound: false,
    holdsNoun: "3D",
    stillImage: false,
    picture: false,
    paintOrder: "stack",
    stacks: true,
    singleton: false,
    mcpAddable: false,
  },
  /**
   * Full-canvas backdrop behind every other layer. At most one per project.
   * It is added as the last track, but a reorder or a saved template can put
   * it at any index, so it is drawn behind everything whatever its index
   * (compareTrackPaintOrder). Its clip is stretched to the content length
   * rather than trimmed by hand — see syncBackgroundTrackLength.
   */
  {
    id: "background",
    defaultName: "Background",
    labelKey: "trackTypes.background",
    storage: "track-clips",
    holdsMedia: [],
    takesVideoSound: false,
    holdsNoun: "the backdrop",
    stillImage: true,
    picture: false,
    paintOrder: "behind",
    stacks: false,
    singleton: true,
    mcpAddable: true,
  },
] as const satisfies readonly TrackTypeDefinition[];

/** One row of the table, with its literal values. */
export type BuiltinTrackType = (typeof TRACK_TYPES)[number];

export type TrackTypeId = BuiltinTrackType["id"];

/** The ids whose descriptor has `flag` set, e.g. the agent-addable ones. */
export type TrackTypeIdWith<Flag extends keyof TrackTypeDefinition> = Extract<
  BuiltinTrackType,
  Record<Flag, true>
>["id"];

export const TRACK_TYPE_IDS: readonly TrackTypeId[] = TRACK_TYPES.map(
  (def) => def.id,
);

/** What editor_add_track offers, in table order. */
export const MCP_ADDABLE_TRACK_TYPE_IDS: readonly TrackTypeIdWith<"mcpAddable">[] =
  TRACK_TYPES.filter((def) => def.mcpAddable).map(
    (def) => def.id as TrackTypeIdWith<"mcpAddable">,
  );

const BY_ID: ReadonlyMap<string, BuiltinTrackType> = new Map(
  TRACK_TYPES.map((def) => [def.id, def]),
);

export function isTrackTypeId(value: unknown): value is TrackTypeId {
  return typeof value === "string" && BY_ID.has(value);
}

/**
 * The descriptor of a track type. A saved template or an agent can carry a
 * type this build does not know, so a plain string may find none.
 */
export function trackTypeDef(id: TrackTypeId): BuiltinTrackType;
export function trackTypeDef(id: string): BuiltinTrackType | undefined;
export function trackTypeDef(id: string): BuiltinTrackType | undefined {
  return BY_ID.get(id);
}
