/**
 * The store's initial state and the project's lifecycle: create, load, rename, settings, and the
 * sweep of media blobs nothing uses.
 * A slice of the project store (../project-store.ts).
 */
import type {
  Project,
  ProjectSettings,
  Clip,
  Action,
  Effect,
} from "@actioneditor/core";
import { ActionExecutor, ActionHistory, getMotionTrackingEngine } from "@actioneditor/core";
import { v4 as uuidv4 } from "uuid";
import { adoptTemplateMetadata } from "@/lib/ai-director/load-template-into-store";
import { OPENREEL_EXT_MERGE_KEY } from "@/lib/editor/extensions";
import { setOpenTemplateLineage } from "../../editor/open-template-lineage";
import { localMediaIdsIn } from "../../services/local-projects";
import { useEngineStore } from "../engine-store";
import { EDIT_HISTORY_MERGE_KEY } from "../history-persistence";
import { useShotstackMetadataStore } from "../shotstack-metadata-store";
import {
  collectEngineProjectState,
  hydrateEnginesFromProject,
} from "../engine-project-state";
import { createEmptyProject, type ClipHistoryEntry } from "../project/index";
import { isLegacyCaptionsTrack } from "@/lib/editor/sideband/track-meta";
import {
  deleteMediaBlob,
  loadProjectMedia,
  loadFileHandle,
  loadDirectoryHandle,
} from "../../services/media-storage";
import { clearLayerBitmapCache } from "../../services/photo-content";
import {
  deadPlaceholderIds,
  stripDeadPlaceholders,
} from "../../services/media-hygiene";
import {
  collectRecoverableMediaIds,
  photoContentIdsIn,
  planOrphanSweep,
} from "../../services/media-orphan-sweep";
import {
  isUsableCanvasSize,
  rescaleGraphicClips,
  rescaleTextClips,
  responsiveResize,
  uniformScaleFactor,
} from "../../utils/responsive-resize";
import { useProjectStore } from "../project-store";
import type { ProjectState, ProjectStoreContext } from "./state";
import {
  beginPropertySnapshot,
  commitPendingClipHistory,
  pushTimelineListEntry,
  startEngineHistory,
  wireHistory,
} from "./clip-history";
import {
  adoptPhotoProjectsFromEngine,
  requirePhotoEngine,
} from "./photo-helpers";
import { blobsKeptOnThisComputer, getAutoSaveProject } from "./helpers";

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

/**
 * Empty what the last project left behind besides the store's `project`. The
 * engines and the merge fields are the page's, one set for every project it
 * opens: a template built in a page where another edit was open was saved with
 * that edit's masks, confetti, 3D objects and AI recipes in it.
 */
function clearForNewProject(project: Project): void {
  // An edit still in its debounce window belongs to the project that goes.
  commitPendingClipHistory();
  const { getTitleEngine, getGraphicsEngine } = useEngineStore.getState();
  getTitleEngine()?.clear();
  getGraphicsEngine()?.clearCache();
  // Emptied, but with the entries a save updates in place, as every load has
  // them. A guest's AI app starts a project in the open editor: without them
  // the editor's saves left out its crops, masks, text animations and undo steps.
  adoptTemplateMetadata(useShotstackMetadataStore as never, undefined, [
    OPENREEL_EXT_MERGE_KEY,
    EDIT_HISTORY_MERGE_KEY,
  ]);
  // Not the copy of a merge data row, which the template open before it may be.
  setOpenTemplateLineage({});
  void loadEngineState(project);
}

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
  // objects, which the run changes.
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

/**
 * What is on the canvas, fitted to a new canvas size, as part of the open undo
 * step. The caller then sets `project`, which this changes in place as an action
 * does.
 */
async function resizeContents(
  project: Project,
  from: { width: number; height: number },
  to: { width: number; height: number },
): Promise<void> {
  const { timeline } = project;
  const next = responsiveResize(from.width, from.height, to.width, to.height, project);
  const moved = next.clips.filter(
    (track, i) => JSON.stringify(track.clips) !== JSON.stringify(timeline.tracks[i].clips),
  );
  if (moved.length > 0) {
    await useProjectStore.getState().actionExecutor.execute(
      {
        type: "clip/setTrackContents",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { tracks: moved.map((t) => ({ trackId: t.id, clips: t.clips })) },
      },
      project,
    );
  }
  // Mask paths are normalized, so the raster has to follow the canvas or masks
  // stretch. Resizing also drops the cached alpha.
  useEngineStore.getState().maskEngine?.resize(to.width, to.height);

  const factor = uniformScaleFactor(to.width / from.width, to.height / from.height);
  // Turned from 16:9 to 9:16, everything keeps its size.
  if (Math.abs(factor - 1) < 1e-9) return;

  // As they are now, from the engines that draw them and that a save reads: the
  // lists on `project` are the ones it was opened with.
  const { getTitleEngine, getGraphicsEngine } = useEngineStore.getState();
  const titles = getTitleEngine();
  for (const clip of rescaleTextClips(titles?.getAllTextClips() ?? [], factor)) {
    beginPropertySnapshot(clip.id);
    titles?.replaceTextClip(clip.id, clip);
  }
  const graphics = getGraphicsEngine();
  const drawn = graphics
    ? [
        ...graphics.getAllShapeClips(),
        ...graphics.getAllSVGClips(),
        ...graphics.getAllStickerClips(),
        ...graphics.getAllLottieClips(),
        ...graphics.getAllPluginClips(),
      ]
    : [];
  for (const clip of rescaleGraphicClips(drawn, factor)) {
    beginPropertySnapshot(clip.id);
    graphics?.replaceGraphicClip(clip.id, clip);
  }
  if (timeline.subtitles.length > 0) {
    const before = timeline.subtitles;
    (project.timeline as { subtitles: Project["timeline"]["subtitles"] }).subtitles = next.subtitles;
    pushTimelineListEntry("subtitles", before);
  }
  // How far a pinned clip sits from its object.
  const tracking = getMotionTrackingEngine();
  for (const pin of tracking.getTrackIds().flatMap((id) => tracking.getAttachmentsForTrack(id))) {
    tracking.setTrackingOffset(pin.elementId, { x: pin.offset.x * factor, y: pin.offset.y * factor });
  }
}

export function createLifecycleSlice({
  set,
  get,
  actionHistory,
  actionExecutor,
  commitProject,
}: ProjectStoreContext): Pick<
  ProjectState,
  | "project"
  | "photoProjects"
  | "actionExecutor"
  | "actionHistory"
  | "historyVersion"
  | "clipUndoStack"
  | "clipRedoStack"
  | "setClipUndoStack"
  | "isLoading"
  | "error"
  | "generationInProgress"
  | "editorInitialized"
  | "editorInitializing"
  | "setGenerationInProgress"
  | "setEditorInitialized"
  | "setEditorInitializing"
  | "holdEditorState"
  | "clipboard"
  | "copiedEffects"
  | "createNewProject"
  | "loadProject"
  | "sweepOrphanMediaBlobs"
  | "renameProject"
  | "updateSettings"
> {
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
      const project = createEmptyProject(name, settings);
      clearForNewProject(project);
      const newHistory = new ActionHistory();
      const newExecutor = new ActionExecutor(newHistory);
      wireHistory(newHistory);
      set({
        project,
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
      const { project, actionExecutor, actionHistory } = get();
      const { width, height } = project.settings;
      const to = { width: settings.width ?? width, height: settings.height ?? height };
      const resized =
        (to.width !== width || to.height !== height) &&
        isUsableCanvasSize(width, height) &&
        isUsableCanvasSize(to.width, to.height);
      if (resized) {
        // One step, with all that is on the canvas in it. An edit still inside
        // its debounce window belongs to the step before.
        commitPendingClipHistory();
        actionHistory.beginGroup("Update settings");
      }
      try {
        const result = await actionExecutor.execute(
          {
            type: "project/updateSettings",
            id: uuidv4(),
            timestamp: Date.now(),
            params: settings,
          },
          project,
        );
        if (result.success) {
          if (resized) await resizeContents(project, { width, height }, to);
          set({ project: { ...project } });
        }
        return result;
      } finally {
        if (resized) actionHistory.endGroup();
      }
    },
  };
}
