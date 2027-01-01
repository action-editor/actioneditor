/**
 * Tracks: add, remove, rename, reorder, lock, hide, mute, solo, volume and pan.
 * A slice of the project store (../project-store.ts).
 */
import type { Project, Track, Action } from "@actioneditor/core";
import { v4 as uuidv4 } from "uuid";
import { useEngineStore } from "../engine-store";
import {
  syncBackgroundTrackLength,
  type ClipHistoryEntry,
} from "../project/index";
import { recordStepTrack } from "../history-track";
import { historyTime, sceneEngine } from "@actioneditor/core";
import type { ProjectState, ProjectStoreContext } from "./state";
import { commitPendingClipHistory } from "./clip-history";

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

export function createTracksSlice({
  set,
  get,
  engineContentEnd,
  commitProject,
}: ProjectStoreContext): Pick<
  ProjectState,
  | "addTrack"
  | "removeTrack"
  | "renameTrack"
  | "reorderTrack"
  | "lockTrack"
  | "hideTrack"
  | "muteTrack"
  | "soloTrack"
  | "setTrackVolume"
  | "setTrackPan"
  | "getTrack"
  | "syncBackgroundTrack"
> {
  return {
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
              timestamp: historyTime(),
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
      commitPendingClipHistory();
      if (onRow.length === 0) return removeRow();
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
  };
}
