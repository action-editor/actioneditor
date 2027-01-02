/**
 * Clip history for undo and redo: property, mask and speed snapshots that settle into one entry
 * each, the engines' history, and the history list and its watcher.
 * Part of the project store (../project-store.ts).
 */
import type { Clip, Mask, MaskEngine, ClipSpeedData } from "@actioneditor/core";
import {
  type ActionHistory,
  getAdjustmentLayerEngine,
  getMotionTrackingEngine,
  getNestedSequenceEngine,
  getParticleEngine,
  getPhotoEngine as getCorePhotoEngine,
  getSpeedEngine,
  initializeBackgroundRemovalEngine,
} from "@actioneditor/core";
import { autoSaveManager } from "../../services/auto-save";
import { useEngineStore } from "../engine-store";
import { EngineHistoryRecorder } from "../engine-history";
import {
  TIMELINE_LIST_ID,
  type ClipHistoryEntry,
  type ClipHistoryEntryType,
} from "../project/index";
import { historyTime, sceneEngine } from "@actioneditor/core";
import { useProjectStore } from "../project-store";
import type { ProjectState } from "./state";
import { hydratePhotoPixels, mirrorPhotoProjects } from "./photo-helpers";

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
  /** Whether the edit still belongs to the step that added its clip: {@link beganWithCreate}. */
  withCreate: boolean;
  /** Joins what one edit did to several clips: {@link beginSharedSnapshot}. */
  groupId?: string;
}

const propertyEditSnapshots = new Map<string, PropertyEditState>();

/** Deep-clone a clip for snapshotting. */
function cloneClipState(obj: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(obj));
  } catch {
    return obj;
  }
}

/** Capture the current state of any clip type. Returns null if not found. */
export function captureClipSnapshot(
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
export function beginPropertySnapshot(clipId: string): void {
  const existing = propertyEditSnapshots.get(clipId);
  if (existing) {
    // Already have a snapshot — just reset the debounce timer
    clearTimeout(existing.timer);
    existing.lastEditAt = historyTime();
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
    lastEditAt: historyTime(),
    withCreate: beganWithCreate(clipId, captured.clipType),
  });
}

let sharedSteps = 0;

/** As {@link beginPropertySnapshot}, for one edit that changes several clips: one undo takes it back on all of them. */
export function beginSharedSnapshot(clipIds: readonly string[]): void {
  const pending = clipIds.map((id) => propertyEditSnapshots.get(id)?.groupId).find(Boolean);
  const groupId = clipIds.length > 1 ? (pending ?? `shared-${Date.now()}-${++sharedSteps}`) : undefined;
  for (const clipId of clipIds) {
    beginPropertySnapshot(clipId);
    const edit = propertyEditSnapshots.get(clipId);
    if (edit && groupId) edit.groupId = groupId;
  }
}

/**
 * Whether an edit that begins now is still part of adding its clip, so that one
 * undo takes both back.
 *
 * It is when it follows at once, with nothing else done since. Both undo stacks
 * count: a picture put on the timeline is on {@link ActionHistory}. A person
 * added a title, put a picture under it and then moved the title. The move went
 * into the title's creation, so Ctrl+Z took the picture away, left the title
 * where it had been moved to, and no undo ever gave its old place back.
 *
 * Inside a history group the group decides: an edit there belongs to a create
 * of that group and to no other. Folded, the first trim of a new title made one
 * Ctrl+Z delete the title instead of giving back its length.
 */
function beganWithCreate(clipId: string, clipType: ClipHistoryEntryType): boolean {
  const { actionHistory, clipUndoStack } = useProjectStore.getState();
  const created = clipUndoStack[clipUndoStack.length - 1];
  if (created?.action !== "create" || created.clipId !== clipId || created.type !== clipType) return false;
  const group = actionHistory.getCurrentGroupId();
  if (group) return group === created.groupId;
  if (Date.now() - created.timestamp > PROPERTY_EDIT_DEBOUNCE_MS) return false;
  const action = actionHistory.peekUndo();
  return !action || action.timestamp <= created.timestamp || (action.groupId !== undefined && action.groupId === created.groupId);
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
export function commitPropertySnapshot(clipId: string): void {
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

  // Only the top entry folds, and only an edit that began with it
  // (beganWithCreate): a create, then some unrelated edit, then a property
  // change on the created clip is genuinely three steps.
  //
  // A change of kind never folds either. Folding is for "the clip ended up
  // somewhere other than where it was added", where one undo removing it is
  // right; turning a new shape into an emoji is a second decision, and folding
  // it would make that one Ctrl+Z delete the graphic instead of giving the
  // shape back.
  const top = clipUndoStack[clipUndoStack.length - 1];
  if (
    editState.withCreate &&
    top &&
    top.action === "create" &&
    top.clipId === clipId &&
    top.type === editState.clipType &&
    afterCapture.clipType === editState.clipType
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
    // An open group is the person's gesture and stamps the entry itself (watchClipHistory).
    ...(editState.groupId && !useProjectStore.getState().actionHistory.getCurrentGroupId()
      ? { groupId: editState.groupId }
      : {}),
  };
  useProjectStore.setState({
    clipUndoStack: [...clipUndoStack, entry],
    clipRedoStack: [], // Clear redo on new edit
  });
}

/**
 * As {@link updateClipInPlace}, but records nothing.
 *
 * For callers that record the edit themselves — a named action with a precise
 * inverse, say. Taking the debounced snapshot as well would put the same edit on
 * both undo stacks, and Ctrl+Z would need two presses to get past it.
 */
export function updateClipInPlaceWithoutHistory(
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
 * Land every edit still inside its debounce window on the undo stack, now.
 *
 * For anything that reads the history, and for every delete: an edit made less
 * than {@link PROPERTY_EDIT_DEBOUNCE_MS} before a clip goes is a step of its
 * own. Left to its timer it found the clip gone and was dropped: undo gave the
 * clip back where the edit had put it, and the next undo skipped the edit and
 * took back whatever came before it.
 */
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

/**
 * The engines that keep their state outside the project tree, each snapshot for
 * snapshot with the save path in `collectEngineProjectState` — an engine that
 * persists but has no recorder here is an edit the user cannot undo.
 *
 * Engines are reached through their getters inside the callbacks rather than
 * captured up front, because these are lazily-created singletons and touching
 * them at module load would construct them before a project exists.
 */
export const engineHistory = new EngineHistoryRecorder(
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
 * Make a `change` to an engine that nobody made: what the editor found out as it
 * drew a clip (a 3D model's size and parts). Opening a project to look at it is
 * then no undo step, and nothing to save.
 */
export function noteInEngine(type: ClipHistoryEntry["type"], change: () => void): void {
  autoSaveManager.carryProjectSaved(() => engineHistory.carry(type, change));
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
    existing.lastEditAt = historyTime();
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
    lastEditAt: historyTime(),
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

/** setClipSpeed holds the engine's listener off while it writes the engine. */
export function setSpeedSnapshotSuppressed(suppressed: boolean): void {
  suppressSpeedSnapshot = suppressed;
}

/** Snapshot a clip's speed data before the first edit; debounce the commit. */
export function beginSpeedSnapshot(clipId: string): void {
  if (suppressSpeedSnapshot) return;
  const existing = speedEditSnapshots.get(clipId);
  if (existing) {
    clearTimeout(existing.timer);
    existing.lastEditAt = historyTime();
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
    lastEditAt: historyTime(),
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
export function pushTimelineListEntry(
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
    timestamp: historyTime(),
  };
  useProjectStore.setState({
    clipUndoStack: [...state.clipUndoStack, entry],
    clipRedoStack: [],
  });
}

/**
 * Record what the open undo group does to `project.motion`: a clip's motion entry
 * (null: none), or, under TIMELINE_LIST_ID, the Look. An undo that left them behind
 * lost track of a picture's frame, and the next Look drew it a second time.
 *
 * With no group open nothing is recorded: marking a clip as edited by hand would
 * cost an undo press of its own.
 */
export function pushMotionEntry(clipId: string, before: unknown, after: unknown): void {
  const { actionHistory, clipUndoStack } = useProjectStore.getState();
  if (!actionHistory.getCurrentGroupId()) return;
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  const entry: ClipHistoryEntry = {
    type: "motion",
    action: "property-change",
    clipId,
    trackId: TIMELINE_LIST_ID,
    clipData: [],
    beforeSnapshot: before,
    afterSnapshot: after,
    timestamp: historyTime(),
  };
  useProjectStore.setState({
    clipUndoStack: [...clipUndoStack, entry],
    clipRedoStack: [],
  });
}

export function wireHistory(history: ActionHistory): void {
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

/**
 * Keep the clip stack in step with {@link ActionHistory}: invalidate its redo
 * future when a clip edit lands, and hold the stack to
 * {@link MAX_CLIP_HISTORY_ENTRIES}.
 */
export function watchClipHistory(): void {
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
      const stamped = openGroup && clipTop && !clipTop.groupId ? { ...clipTop, groupId: openGroup } : clipTop;
      // An edit is recorded a moment after it was made, and one made since may be
      // on the stack before it. Undo goes back by time, so it takes its own place:
      // a pin moved before its clip was undone after it, and the clip stayed moved.
      let at = next.length - 1;
      while (at > 0 && next[at - 1].timestamp > stamped.timestamp) at--;
      if (stamped !== clipTop || at < next.length - 1) {
        useProjectStore.setState({
          clipUndoStack: [...next.slice(0, at), stamped, ...next.slice(at, -1)],
        });
      }
      const actionTop = actionHistory.peekRedo();
      if (clipTop && actionTop && clipTop.timestamp > actionTop.timestamp) {
        actionHistory.clearRedo();
      }

      // Trimming shortens the stack, so the guard above ends the second round of
      // notifications rather than letting this recurse.
      // The stack as it is now, with the step in its own place and in its group.
      const { clipUndoStack } = useProjectStore.getState();
      if (clipUndoStack.length > MAX_CLIP_HISTORY_ENTRIES) {
        useProjectStore.setState({
          clipUndoStack: clipUndoStack.slice(clipUndoStack.length - MAX_CLIP_HISTORY_ENTRIES),
        });
      }
    },
  );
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
