/**
 * project-store.ts — the editor's project store (zustand): the project being edited, its
 * history, and every action that changes them.
 *
 * The store's shape is ProjectState in ./project-store/state.ts. Its actions are made by one slice
 * per area (./project-store/*-slice.ts) from the context built below; the helpers they share are in
 * ./project-store/clip-history.ts, photo-helpers.ts and helpers.ts. Code outside ./project-store/
 * imports from this file only (scripts/import-boundaries.json): the parts import the store back.
 */
import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";
import type { Project } from "@actioneditor/core";
import {
  ActionExecutor,
  ActionHistory,
  getSpeedEngine,
  sceneEngine,
} from "@actioneditor/core";
import { autoSaveManager } from "../services/auto-save";
import { useEngineStore } from "./engine-store";
import { BACKGROUND_SENTINEL_SEC, syncBackgroundTrackLength } from "./project/index";
import type { ProjectState, ProjectStoreContext } from "./project-store/state";
import { followPins, forgetPins } from "../editor/motion/pin-to-track";
import {
  beginSpeedSnapshot,
  watchClipHistory,
  wireHistory,
} from "./project-store/clip-history";
import { getAutoSaveProject, ownMergeFields } from "./project-store/helpers";
import { createLifecycleSlice } from "./project-store/lifecycle-slice";
import { createMediaSlice } from "./project-store/media-slice";
import { createTracksSlice } from "./project-store/tracks-slice";
import { createClipsSlice } from "./project-store/clips-slice";
import { createClipPropertiesSlice } from "./project-store/clip-properties-slice";
import { createHistorySlice, followAutoSaveSettings } from "./project-store/history-slice";
import { createTextSlice } from "./project-store/text-slice";
import { createScene3dSlice } from "./project-store/scene3d-slice";
import { createGraphicsSlice } from "./project-store/graphics-slice";
import { createPhotoSlice } from "./project-store/photo-slice";
import { createEffectsSlice } from "./project-store/effects-slice";
import { createAudioSlice } from "./project-store/audio-slice";

export type {
  ReplaceMediaAssetOptions,
  ImportMediaOptions,
  ExtendTrimPlan,
  ProjectState,
  ClipMergeKind,
  ClipMergeInfo,
  RippleRangeResult,
  ProjectStoreContext,
} from "./project-store/state";
export {
  commitPendingClipHistory,
  commitPropertySnapshot,
  noteInEngine,
  updateClipInPlaceWithoutHistory,
  pushMotionEntry,
  pushTimelineListEntry,
  startEngineHistory,
  MAX_CLIP_HISTORY_ENTRIES,
  attachMaskHistory,
} from "./project-store/clip-history";
export { nothingOpenedYet } from "./project-store/helpers";
export { MODEL_FILE_PATTERN } from "./project-store/media-slice";
export { engineClipsOnTrack } from "./project-store/tracks-slice";

// Now, not when the timer starts: an open marks its project loaded before the
// editor mounts (or on a page that never starts it), and that mark has to hash
// the project as the tick will.
autoSaveManager.attachProject(getAutoSaveProject, ownMergeFields);

/**
 * Point the SpeedEngine's edit hook at the undo stack.
 *
 * Called once at module load rather than on engine init, because the speed engine
 * is a lazily-created singleton that any panel can reach through
 * `getSpeedEngine()` — there is no init step to hang this off.
 */
getSpeedEngine().setEditListener(beginSpeedSnapshot);

/**
 * Furthest end among the clips the engines own. They live outside
 * `track.clips`, so a title or shape that outlasts the footage is invisible
 * to anything reading the timeline alone.
 */
function engineContentEnd(): number {
  let end = 0;
  const consider = (clips: Array<{ startTime: number; duration: number }>) => {
    for (const clip of clips) {
      if (clip.duration >= BACKGROUND_SENTINEL_SEC) continue;
      const clipEnd = clip.startTime + clip.duration;
      if (clipEnd > end) end = clipEnd;
    }
  };
  try {
    consider(sceneEngine.getAllSceneClips());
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
}

/** `project` with its backdrop as long as its content, the engines' clips included. The same one when it is already. */
export function fitBackdrop(project: Project): Project {
  return syncBackgroundTrackLength(project, engineContentEnd());
}

export const useProjectStore = create<ProjectState>()(
  subscribeWithSelector((set, get) => {
    const actionHistory = new ActionHistory();
    const actionExecutor = new ActionExecutor(actionHistory);
    wireHistory(actionHistory);


    /**
     * Write a mutated project, re-stretching any background layer to the new
     * content length first.
     *
     * Every timeline edit routes through here rather than calling `set` with the
     * project directly, because a background is only correct relative to the
     * content and MCP edits the same timeline the editor does.
     */
    const commitProject = (project: Project) => {
      const synced = fitBackdrop(project);
      // Callers rely on a fresh reference to trigger subscribers, and the sync
      // returns the original when it has nothing to change.
      set({ project: synced === project ? { ...project } : synced });
    };

    const context: ProjectStoreContext = {
      set,
      get,
      actionHistory,
      actionExecutor,
      engineContentEnd,
      commitProject,
    };

    return {
      ...createLifecycleSlice(context),
      ...createMediaSlice(context),
      ...createTracksSlice(context),
      ...createClipsSlice(context),
      ...createClipPropertiesSlice(context),
      ...createHistorySlice(context),
      ...createTextSlice(context),
      ...createScene3dSlice(context),
      ...createGraphicsSlice(context),
      ...createPhotoSlice(context),
      ...createEffectsSlice(context),
      ...createAudioSlice(context),
    };
  }),
);

watchClipHistory();
followAutoSaveSettings();

// A clip pinned to a tracked object stays on it when the canvas or the footage changes.
useProjectStore.subscribe((state, before) => {
  if (state.actionHistory !== before.actionHistory) forgetPins();
  else if (state.project === before.project) return;
  followPins();
});
