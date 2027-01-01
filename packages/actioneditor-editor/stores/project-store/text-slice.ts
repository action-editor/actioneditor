/**
 * Text clips and their animation, subtitles, and markers.
 * A slice of the project store (../project-store.ts).
 */
import type {
  TextStyle,
  TextAnimation,
  TextAnimationParams,
  Keyframe,
  Transform,
} from "@actioneditor/core";
import { getCaptionStyle, historyTime, textAnimationEngine } from "@actioneditor/core";
import { useEngineStore } from "../engine-store";
import { addSubtitleToProject, type ClipHistoryEntry } from "../project/index";
import { recordStepTrack } from "../history-track";
import type { ProjectState, ProjectStoreContext } from "./state";
import { beginPropertySnapshot, beginSharedSnapshot, commitPendingClipHistory, pushTimelineListEntry } from "./clip-history";

export function createTextSlice({ set, get }: ProjectStoreContext): Pick<
  ProjectState,
  | "createTextClip"
  | "updateTextContent"
  | "updateTextStyle"
  | "updateTextRuns"
  | "updateTextAnimation"
  | "updateTextTransform"
  | "getTextClip"
  | "getAllTextClips"
  | "updateTextClipKeyframes"
  | "updateGraphicClipKeyframes"
  | "updateEngineClipTiming"
  | "applyTextAnimationPreset"
  | "getAvailableAnimationPresets"
  | "addSubtitle"
  | "addSubtitles"
  | "removeSubtitle"
  | "removeSubtitles"
  | "replaceSubtitles"
  | "updateSubtitle"
  | "updateSubtitles"
  | "updateCaptionGroup"
  | "getSubtitle"
  | "importSRT"
  | "exportSRT"
  | "applySubtitleStylePreset"
  | "getSubtitleStylePresets"
  | "addMarker"
  | "removeMarker"
  | "updateMarker"
  | "getMarker"
  | "getMarkers"
> {
  return {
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
        timestamp: historyTime(),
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
      commitPendingClipHistory();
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
          timestamp: historyTime(),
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
      commitPendingClipHistory();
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
    replaceSubtitles: (subtitles) => {
      const before = get().project.timeline.subtitles;
      commitPendingClipHistory();
      set((state) => ({
        project: {
          ...state.project,
          timeline: { ...state.project.timeline, subtitles: [...subtitles] },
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
    updateSubtitles: (changes) => {
      const before = get().project.timeline.subtitles;
      if (!before.some((s) => changes.has(s.id))) return;
      commitPendingClipHistory();
      set((state) => ({
        project: {
          ...state.project,
          timeline: {
            ...state.project.timeline,
            subtitles: state.project.timeline.subtitles.map((s) => ({ ...s, ...changes.get(s.id) })),
          },
          modifiedAt: Date.now(),
        },
      }));
      pushTimelineListEntry("subtitles", before);
    },
    /**
     * Update every subtitle in a caption block (all chunks sharing the anchor
     * subtitle's captionGroupId). When the anchor has no group id, only that
     * subtitle is updated. Block-level edits (e.g. free-drag placement) use this
     * so the whole caption moves together and regroups into one clip on export.
     */
    updateCaptionGroup: (anchorSubtitleId, updates) => {
      const { subtitles } = get().project.timeline;
      const group = subtitles.find((s) => s.id === anchorSubtitleId)?.captionGroupId;
      // All of them: an undo gave the one that was dragged its old place back, and left the others in the new one.
      beginSharedSnapshot(group ? subtitles.filter((s) => s.captionGroupId === group).map(({ id }) => id) : [anchorSubtitleId]);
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

      // What is drawn is read from `captionStyle` where a caption has one (caption-draw.ts): it kept its look, and
      // the answer said that it had the new one.
      const rich = (getCaptionStyle(presetName) ?? getCaptionStyle(`engine-${presetName.toLowerCase()}`))?.style;
      const subtitles = result.timeline.subtitles.map((cue) =>
        cue.captionStyle ? { ...cue, captionStyle: rich && { ...rich, ...(rich.active || !cue.captionStyle.active ? {} : { active: cue.captionStyle.active }) } } : cue,
      );
      set({
        project: {
          ...project,
          timeline: { ...result.timeline, subtitles },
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
  };
}
