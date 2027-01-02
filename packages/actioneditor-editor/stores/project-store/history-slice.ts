/**
 * Undo and redo, the history list, running an action, autosave and recovery.
 * A slice of the project store (../project-store.ts).
 */
import type {
  Project,
  Clip,
  Action,
  ActionResult,
  TextClip,
  ShapeClip,
  SVGClip,
  StickerClip,
  LottieClip,
  PluginClip,
  Mask,
  ClipSpeedData,
  HistoryEntry,
  Subtitle,
} from "@actioneditor/core";
import {
  ActionExecutor,
  ActionHistory,
  getSpeedEngine,
} from "@actioneditor/core";
import { getEffectsBridge } from "../../bridges/effects-bridge";
import { autoSaveManager, initializeAutoSave } from "../../services/auto-save";
import { useEngineStore } from "../engine-store";
import { useSettingsStore } from "../settings-store";
import {
  collectEngineProjectState,
  hydrateEnginesFromProject,
} from "../engine-project-state";
import { withGraphicRecord, withShapeSideband } from "../graphics-sideband";
import {
  putEngineClipSideband,
  takeEngineClipSideband,
} from "../engine-clip-sideband";
import {
  calculateTimelineDuration,
  fitLengthToContent,
  TIMELINE_LIST_ID,
  type ClipHistoryEntry,
  type ClipHistoryEntryType,
} from "../project/index";
import {
  shouldUndoClipEntry,
  shouldRedoClipEntry,
  redoPairsTrackWithClip,
  newestAppliedTimestamp,
  nextRedoableTimestamp,
  directionToTimestamp,
  mergeHistoryTimeline,
  describeClipHistoryEntry,
} from "../history-order";
import { tracksWithStepTrack } from "../history-track";
import { libraryTextText, translateKnownEnglish } from "@/lib/i18n/page-text";
import { toast } from "../notification-store";
import { lineageHistoryPrefix } from "@/lib/bulk-generate/lineage";
import { getOpenTemplateLineage } from "../../editor/open-template-lineage";
import { adoptTemplateMetadata } from "@/lib/ai-director/load-template-into-store";
import { OPENREEL_EXT_MERGE_KEY } from "@/lib/editor/extensions";
import { localMediaIdOf } from "@/lib/editor/session";
import { guestEditorHost } from "../../services/guest-local-template";
import { loadMediaBlob } from "../../services/media-storage";
import { bindProjectToTemplate } from "../../services/project-template-binding";
import { EDIT_HISTORY_MERGE_KEY } from "../history-persistence";
import { useShotstackMetadataStore } from "../shotstack-metadata-store";
import { clearLayerBitmapCache } from "../../services/photo-content";
import { restoreMediaItem } from "../../utils/media-recovery";
import { projectManager } from "../../services/project-manager";
import { useProjectStore } from "../project-store";
import type { ProjectState, ProjectStoreContext } from "./state";
import {
  captureClipSnapshot,
  commitPendingClipHistory,
  engineHistory,
  startEngineHistory,
  wireHistory,
  setSpeedSnapshotSuppressed,
} from "./clip-history";
import { adoptPhotoProjectsFromEngine } from "./photo-helpers";
import {
  getAutoSaveProject,
  ownMergeFields,
  syncEffectsBridgeFromProject,
  syncTransitionBridgeFromProject,
} from "./helpers";

// ── Auto-save wiring ─────────────────────────────────────────────────────────
/** Set once the dirty subscribers exist; see `initializeAutoSave`. */
let autoSaveWired = false;

/** How long after the last change the project is saved by itself. */
const SAVE_AFTER_CHANGE_MS = 4_000;

/**
 * Settings → General owns the switch and the interval: they count as the store
 * loads, and later changes are followed. Until 2027-01 they were read when the
 * timer started, so an AI app that was faster had a change saved with the
 * switch off.
 */
export function followAutoSaveSettings(): void {
  const apply = (s: { autoSave: boolean; autoSaveInterval: number }) =>
    autoSaveManager.configure({
      enabled: s.autoSave,
      interval: Math.max(1, s.autoSaveInterval) * 60_000,
      // The shortest setting: a few seconds after each change, and each
      // minute while the changes go on. A longer one keeps to its interval.
      saveAfterChange: s.autoSaveInterval <= 1 ? SAVE_AFTER_CHANGE_MS : null,
    });
  apply(useSettingsStore.getState());
  useSettingsStore.subscribe(
    ({ autoSave, autoSaveInterval }) => ({ autoSave, autoSaveInterval }),
    apply,
    { equalityFn: (a, b) => a.autoSave === b.autoSave && a.autoSaveInterval === b.autoSaveInterval },
  );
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

/**
 * When the clip stack's next entry was recorded, if it belongs to the group that the
 * action stack is about to undo or redo. The two take turns then, by time: a clip's
 * snapshot is the whole clip, so an effect added before it has to go after it.
 */
function otherHalf(
  get: () => ProjectState,
  direction: "undo" | "redo",
): number | undefined {
  const { actionHistory, clipUndoStack, clipRedoStack } = get();
  const [clips, action] =
    direction === "undo"
      ? [clipUndoStack, actionHistory.peekUndo()]
      : [clipRedoStack, actionHistory.peekRedo()];
  const next = clips[clips.length - 1];
  return next?.groupId && next.groupId === action?.groupId ? next.timestamp : undefined;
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

/** Masks are drawn at the canvas's size, which the step undone or redone can have changed. */
function fitMasksToCanvas({ settings }: Project): void {
  const { maskEngine } = useEngineStore.getState();
  const now = maskEngine?.getDimensions();
  if (now && (now.width !== settings.width || now.height !== settings.height)) {
    maskEngine?.resize(settings.width, settings.height);
  }
}

/** What a Merge Data row sets in a clip, and takes back when it goes (editor/generate/row-preview.ts). */
const SET_BY_ROWS = ["text", "mediaId", "inPoint", "outPoint", "startTime", "duration"];

/**
 * A step's snapshot of a clip, but for what a row has set or taken back since: that is not as the step left it
 * (`current`), and stays. Undone after its row was off, a step put the row's words and file onto the template.
 */
function besideTheRow<T>(clipId: string, snapshot: T, current: unknown): T {
  const now = captureClipSnapshot(clipId)?.snapshot as Record<string, unknown> | undefined;
  const left = current as Record<string, unknown> | undefined;
  if (!now || !left) return snapshot;
  const same = (a: unknown, b: unknown) => a === b || (typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 1e-3);
  const since = SET_BY_ROWS.filter((key) => key in now && !same(now[key], left[key]));
  return { ...snapshot, ...Object.fromEntries(since.map((key) => [key, now[key]])) };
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
    return !!titleEngine.replaceTextClip(clipId, besideTheRow(clipId, snapshot as TextClip, current));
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
    const restored = graphicsEngine.replaceGraphicClip(
      clipId,
      besideTheRow(clipId, snapshot as ShapeClip | SVGClip | StickerClip | LottieClip | PluginClip, current),
    );
    if (!restored) return false;
    // A save takes a shape's colours and a drawing's markup from the side-band, so
    // an undone recolour was still saved in the colour the person had undone.
    useProjectStore.setState({
      project: withGraphicRecord(useProjectStore.getState().project, restored, current),
    });
    return true;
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
      restored = { ...newClips[clipIndex], ...besideTheRow(clipId, snap as Partial<Clip>, current), id: clipId };
      // A field the edit added goes with it. A clip has no `speed` before its first
      // one, so the snapshot does not name it: undoing "twice as fast" gave the clip
      // its length back and left it playing at 2x.
      for (const key of Object.keys((current ?? {}) as object)) {
        if (!(key in snap)) delete (restored as unknown as Record<string, unknown>)[key];
      }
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
      // This is the step itself and no edit: recorded as one, it emptied the redo stack.
      setSpeedSnapshotSuppressed(true);
      speedEngine.setClipSpeed(clipId, clip.speed ?? 1, clip.duration);
      speedEngine.setReverse(clipId, clip.reversed === true, clip.duration);
      setSpeedSnapshotSuppressed(false);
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

  if (clipType === "motion") {
    const { project } = useProjectStore.getState();
    const { settings, clips } = project.motion ?? { clips: {} };
    const { [clipId]: _now, ...others } = clips;
    const motion =
      clipId === TIMELINE_LIST_ID
        ? { settings: { ...settings, look: snapshot }, clips }
        : { settings, clips: snapshot ? { ...others, [clipId]: snapshot } : others };
    useProjectStore.setState({
      project: { ...project, motion: motion as Project["motion"], modifiedAt: Date.now() },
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

export function createHistorySlice({
  set,
  get,
  commitProject,
  engineContentEnd,
}: ProjectStoreContext): Pick<
  ProjectState,
  | "undo"
  | "redo"
  | "undoStep"
  | "redoStep"
  | "canUndo"
  | "canRedo"
  | "getHistoryTimeline"
  | "jumpToHistoryIndex"
  | "restoreHistorySnapshot"
  | "executeAction"
  | "getTimelineDuration"
  | "initializeAutoSave"
  | "checkForRecovery"
  | "recoverFromAutoSave"
  | "forceSave"
  | "getFullProject"
> {
  /** The video runs as long as what a whole step left on it, as after an edit. */
  const fitLength = () => {
    const { project } = get();
    const fit = fitLengthToContent(project, engineContentEnd());
    if (fit !== project) set({ project: fit });
  };

  return {
    // Undo/Redo
    // A group spans both stacks: a graphic insert records its shape clips on
    // the clip stack and its tracks and keyframes on ActionHistory, all under
    // one group id. ActionHistory already undoes its side of a group in one
    // go; this walks the clip side too, so the gesture is one Ctrl+Z.
    undo: async () => {
      try {
        commitPendingClipHistory();
        const group = nextHistoryGroup(get, "undo");
        const first = await get().undoStep();
        if (!first.success || !group) return first;
        while (nextHistoryGroup(get, "undo") === group) {
          const step = await get().undoStep();
          if (!step.success) return step;
        }
        return first;
      } finally {
        fitLength();
      }
    },
    redo: async () => {
      try {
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
      } finally {
        fitLength();
      }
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
                await actionExecutor.undo(currentProject, otherHalf(get, "undo"));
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
              await actionExecutor.undo(get().project, otherHalf(get, "undo"));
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
                const trackUndoResult = await actionExecutor.undo(get().project, otherHalf(get, "undo"));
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
      const result = await actionExecutor.undo(project, otherHalf(get, "undo"));
      if (result.success) {
        fitMasksToCanvas(project);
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
                await actionExecutor.redo(currentProject, otherHalf(get, "redo"));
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
              const trackRedoResult = await actionExecutor.redo(get().project, otherHalf(get, "redo"));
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
      const result = await actionExecutor.redo(project, otherHalf(get, "redo"));
      if (result.success) {
        fitMasksToCanvas(project);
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
      // this, and a second call must not register a second dirty subscriber for
      // every mount.
      if (autoSaveWired) {
        autoSaveManager.start(getAutoSaveProject);
        return;
      }
      autoSaveWired = true;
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
      // And the merge fields, which can change without it.
      useShotstackMetadataStore.subscribe(({ metadata }, { metadata: before }) => {
        if (metadata.merge === before.merge) return;
        if (JSON.stringify(ownMergeFields(metadata)) !== JSON.stringify(ownMergeFields(before))) {
          autoSaveManager.markDirty();
        }
      });
    },
    checkForRecovery: async () => {
      const { project } = get();
      return autoSaveManager.checkForRecovery(project.id);
    },
    recoverFromAutoSave: async (saveId: string) => {
      const recoveredProject = await autoSaveManager.recover(saveId);
      if (recoveredProject) {
        // By the id each file was stored under: an item of a template opened
        // again has another, and names that one by its `local://` src.
        const restoredItems = await Promise.all(
          recoveredProject.mediaLibrary.items.map(async (item) => {
            const id = localMediaIdOf(item.originalUrl) ?? item.id;
            const stored = await loadMediaBlob(id).catch(() => null);
            return restoreMediaItem(item, stored ?? undefined);
          }),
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
        // In the same step as the load, as opening a template does it: a save
        // takes its merge fields from this store, and goes to this project's own
        // template, not over the one that was open.
        const { id, name } = projectWithMedia;
        adoptTemplateMetadata(
          useShotstackMetadataStore as never,
          (projectWithMedia as { _shotstack?: unknown })._shotstack,
          [OPENREEL_EXT_MERGE_KEY, EDIT_HISTORY_MERGE_KEY],
        );
        bindProjectToTemplate(id, id);
        guestEditorHost()?.adopt({ id, name });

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
  };
}
