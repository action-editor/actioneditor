/**
 * Shapes, SVGs, stickers, Lottie and plugin clips, and deleting a text clip.
 * A slice of the project store (../project-store.ts).
 */
import type {
  ShapeClip,
  ShapeType,
  ShapeStyle,
  StickerClip,
  LottieClip,
  PluginClip,
  Transform,
  GraphicConversionPayload,
  GraphicConversionTarget,
} from "@actioneditor/core";
import { useEngineStore } from "../engine-store";
import { withGraphicRecord, withShapeSideband, withSvgMarkup } from "../graphics-sideband";
import { takeEngineClipSideband } from "../engine-clip-sideband";
import type { ClipHistoryEntry } from "../project/index";
import { recordStepTrack } from "../history-track";
import { lottieSourceForNewClip } from "@/lib/media/lottie-source";
import {
  historyTime,
  sceneEngine,
  DEFAULT_GRAPHIC_TRANSFORM,
  contentRowInsertIndex,
  getClipKind,
  normalizeClipData,
  clipDataProblem,
  upgradeClipData,
} from "@actioneditor/core";
import type { ProjectState, ProjectStoreContext } from "./state";
import { beginPropertySnapshot, commitPendingClipHistory, commitPropertySnapshot } from "./clip-history";

export function createGraphicsSlice({ set, get }: ProjectStoreContext): Pick<
  ProjectState,
  | "createShapeClip"
  | "updateShapeStyle"
  | "updateShapeTransform"
  | "importSVG"
  | "getShapeClip"
  | "getSVGClip"
  | "getSVGClipById"
  | "updateSVGClip"
  | "createStickerClip"
  | "getStickerClip"
  | "updateStickerClip"
  | "convertGraphicClip"
  | "deleteShapeClip"
  | "deleteSVGClip"
  | "deleteStickerClip"
  | "createLottieClip"
  | "updateLottieClip"
  | "getLottieClip"
  | "deleteLottieClip"
  | "createPluginClip"
  | "updatePluginClip"
  | "getPluginClip"
  | "deletePluginClip"
  | "deleteTextClip"
> {
  return {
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
        timestamp: historyTime(),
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
          timestamp: historyTime(),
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
        const bumped = { ...project, modifiedAt: Date.now() };
        set({
          project:
            updates.svgContent === undefined
              ? bumped
              : withSvgMarkup(bumped, updatedClip),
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
            timestamp: historyTime(),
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

      // The side-band is what carries a shape or a drawing through a save. A clip
      // that just became a shape needs an entry; one that stopped being what it
      // was has to lose its old entry, or the next load rebuilds that alongside
      // whatever it was converted into.
      set({
        project: withGraphicRecord(
          { ...get().project, modifiedAt: Date.now() },
          converted,
        ),
      });

      return converted;
    },
    deleteShapeClip: (clipId: string) => {
      const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
      if (!graphicsEngine) {
        return false;
      }
      commitPendingClipHistory();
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
              timestamp: historyTime(),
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
      commitPendingClipHistory();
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
              timestamp: historyTime(),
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
      commitPendingClipHistory();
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
              timestamp: historyTime(),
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
            timestamp: historyTime(),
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
    getLottieClip: (clipId) => useEngineStore.getState().getGraphicsEngine()?.getLottieClip(clipId),
    deleteLottieClip: (clipId: string) => {
      const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
      if (!graphicsEngine) return false;
      commitPendingClipHistory();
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
                  timestamp: historyTime(),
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
            timestamp: historyTime(),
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
    getPluginClip: (clipId) => useEngineStore.getState().getGraphicsEngine()?.getPluginClip(clipId),
    deletePluginClip: (clipId: string) => {
      const graphicsEngine = useEngineStore.getState().getGraphicsEngine();
      if (!graphicsEngine) return false;
      commitPendingClipHistory();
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
                  timestamp: historyTime(),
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
      commitPendingClipHistory();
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
              timestamp: historyTime(),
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
  };
}
