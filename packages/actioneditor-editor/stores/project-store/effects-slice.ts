/**
 * Video effects and color grading.
 * A slice of the project store (../project-store.ts).
 */
import { reorderEffectChain, setEffectEnabled } from "@actioneditor/core";
import { v4 as uuidv4 } from "uuid";
import type {
  VideoEffectType,
  ColorGradingSettings,
} from "../../bridges/effects-bridge";
import { getEffectsBridge } from "../../bridges/effects-bridge";
import type { ProjectState, ProjectStoreContext } from "./state";
import {
  beginPropertySnapshot,
  commitPendingClipHistory,
  updateClipInPlaceWithoutHistory,
} from "./clip-history";

export function createEffectsSlice({ set, get }: ProjectStoreContext): Pick<
  ProjectState,
  | "addVideoEffect"
  | "updateVideoEffect"
  | "removeVideoEffect"
  | "reorderVideoEffects"
  | "toggleVideoEffect"
  | "getVideoEffects"
  | "getVideoEffect"
  | "updateColorGrading"
  | "getColorGrading"
  | "resetColorGrading"
> {
  return {
    // Video effects actions

    /**
     * Add a video effect to a clip
     * Apply video effect within 200ms
     */
    addVideoEffect: (
      clipId: string,
      effectType: VideoEffectType,
      params?: Record<string, unknown>,
    ) => {
      const effectsBridge = getEffectsBridge();
      if (!effectsBridge.isInitialized()) {
        console.error("EffectsBridge not initialized");
        return null;
      }

      const result = effectsBridge.applyVideoEffect(
        clipId,
        effectType,
        params,
      );
      if (!result.success || !result.effectId) {
        console.error("Failed to add video effect:", result.error);
        return null;
      }

      const effect = effectsBridge.getEffect(clipId, result.effectId);
      if (effect) {
        // An edit of the clip still waiting to be recorded is the step before this
        // one. Recorded after it, that step held the effect too, and a redo of both
        // gave the clip the effect twice.
        commitPendingClipHistory();
        const { project, actionExecutor } = get();
        const coreEffect = { id: effect.id, type: effect.type, enabled: effect.enabled, params: effect.params };
        const updatedTracks = project.timeline.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((clip) =>
            clip.id === clipId
              ? { ...clip, effects: [...clip.effects, coreEffect] }
              : clip,
          ),
        }));
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks: updatedTracks },
            modifiedAt: Date.now(),
          },
        });
        // Recorded rather than executed: the bridge minted the id and merged the
        // type's defaults, and preview is already holding that exact effect.
        actionExecutor.recordApplied(
          {
            type: "effect/add",
            id: uuidv4(),
            timestamp: Date.now(),
            params: { clipId, effectType, effect: coreEffect },
          },
          project,
          coreEffect.id,
        );
      }
      return effect || null;
    },
    /**
     * Update a video effect's parameters
     * Apply changes within 200ms
     */
    updateVideoEffect: (
      clipId: string,
      effectId: string,
      params: Record<string, unknown>,
    ) => {
      const effectsBridge = getEffectsBridge();
      if (!effectsBridge.isInitialized()) {
        console.error("EffectsBridge not initialized");
        return null;
      }

      const result = effectsBridge.updateVideoEffect(
        clipId,
        effectId,
        params,
      );
      if (!result.success) {
        console.error("Failed to update video effect:", result.error);
        return null;
      }

      const effect = effectsBridge.getEffect(clipId, effectId);
      if (effect) {
        // Debounced clip snapshot rather than one effect/update per event: these
        // params come off sliders, so a drag would otherwise clone the whole
        // project on every frame and leave a history entry per pixel.
        beginPropertySnapshot(clipId);
        const { project } = get();
        const updatedTracks = project.timeline.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((clip) => {
            if (clip.id === clipId) {
              const updatedEffects = clip.effects.map((e) =>
                e.id === effectId
                  ? { ...e, params: { ...e.params, ...params } }
                  : e,
              );
              return { ...clip, effects: updatedEffects };
            }
            return clip;
          }),
        }));

        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks: updatedTracks },
            modifiedAt: Date.now(),
          },
        });
      }
      return effect || null;
    },
    /**
     * Remove a video effect from a clip
     * Restore clip to previous state when effect removed
     */
    removeVideoEffect: (clipId: string, effectId: string) => {
      const effectsBridge = getEffectsBridge();
      if (!effectsBridge.isInitialized()) {
        console.error("EffectsBridge not initialized");
        return false;
      }

      const result = effectsBridge.removeVideoEffect(clipId, effectId);
      if (!result.success) {
        console.error("Failed to remove video effect:", result.error);
        return false;
      }

      commitPendingClipHistory();
      const { project, actionExecutor } = get();
      const updatedTracks = project.timeline.tracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) =>
          clip.id === clipId
            ? { ...clip, effects: clip.effects.filter((e) => e.id !== effectId) }
            : clip,
        ),
      }));
      set({
        project: {
          ...project,
          timeline: { ...project.timeline, tracks: updatedTracks },
          modifiedAt: Date.now(),
        },
      });
      // The inverse reads the effect and its index out of `project`, which is
      // still the state from before the removal.
      actionExecutor.recordApplied(
        {
          type: "effect/remove",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, effectId },
        },
        project,
      );
      return true;
    },
    /**
     * Reorder the effect chain.
     *
     * The new order has to land on `clip.effects` as well as in the bridge:
     * preview reads the bridge but export reads `clip.effects`, so updating
     * only one made the exported video apply the same effects in a different
     * order than the preview showed. Effects are not commutative — a blur
     * before a sharpen is not a blur after one.
     */
    reorderVideoEffects: (clipId: string, effectIds: string[]) => {
      const effectsBridge = getEffectsBridge();
      if (!effectsBridge.isInitialized()) {
        console.error("EffectsBridge not initialized");
        return false;
      }

      const result = effectsBridge.reorderEffects(clipId, effectIds);
      if (!result.success) {
        console.error("Failed to reorder video effects:", result.error);
        return false;
      }

      const before = get().project;
      const applied = updateClipInPlaceWithoutHistory(get, set, clipId, (clip) => ({
        ...clip,
        effects: reorderEffectChain(clip.effects, effectIds),
      }));
      if (!applied) return false;
      // One discrete step with a name, rather than the debounced clip snapshot:
      // a drop is a single gesture and "Reorder effects" is what the user did.
      get().actionExecutor.recordApplied(
        {
          type: "effect/reorder",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, effectIds },
        },
        before,
      );
      return true;
    },
    /**
     * Enable or disable one effect.
     *
     * Writes `enabled` onto `clip.effects` too. Without that, turning an
     * effect off removed it from the preview (which reads the bridge) but left
     * it enabled for export (which reads `clip.effects`), so the rendered video
     * still had the effect the user had switched off.
     */
    toggleVideoEffect: (
      clipId: string,
      effectId: string,
      enabled: boolean,
    ) => {
      const effectsBridge = getEffectsBridge();
      if (!effectsBridge.isInitialized()) {
        console.error("EffectsBridge not initialized");
        return null;
      }

      const result = effectsBridge.toggleEffect(clipId, effectId, enabled);
      if (!result.success) {
        console.error("Failed to toggle video effect:", result.error);
        return null;
      }

      const before = get().project;
      if (
        updateClipInPlaceWithoutHistory(get, set, clipId, (clip) => ({
          ...clip,
          effects: setEffectEnabled(clip.effects, effectId, enabled),
        }))
      ) {
        get().actionExecutor.recordApplied(
          {
            type: "effect/setEnabled",
            id: uuidv4(),
            timestamp: Date.now(),
            params: { clipId, effectId, enabled },
          },
          before,
        );
      }

      return effectsBridge.getEffect(clipId, effectId) || null;
    },
    /**
     * Get all video effects for a clip
     */
    getVideoEffects: (clipId: string) => {
      const effectsBridge = getEffectsBridge();
      if (!effectsBridge.isInitialized()) {
        return [];
      }
      return effectsBridge.getEffects(clipId);
    },
    /**
     * Get a specific video effect by ID
     */
    getVideoEffect: (clipId: string, effectId: string) => {
      const effectsBridge = getEffectsBridge();
      if (!effectsBridge.isInitialized()) {
        return undefined;
      }
      return effectsBridge.getEffect(clipId, effectId);
    },
    // Color grading actions

    /**
     * Update color grading settings for a clip
     * Apply color grading adjustments
     */
    updateColorGrading: (
      clipId: string,
      settings: Partial<ColorGradingSettings>,
    ) => {
      const effectsBridge = getEffectsBridge();
      if (!effectsBridge.isInitialized()) {
        console.error("EffectsBridge not initialized");
        return false;
      }

      // Apply each setting type
      if (settings.colorWheels) {
        const result = effectsBridge.applyColorWheels(
          clipId,
          settings.colorWheels,
        );
        if (!result.success) {
          console.error("Failed to apply color wheels:", result.error);
          return false;
        }
      }

      if (settings.curves) {
        const result = effectsBridge.applyCurves(clipId, settings.curves);
        if (!result.success) {
          console.error("Failed to apply curves:", result.error);
          return false;
        }
      }

      if (settings.lut) {
        const result = effectsBridge.applyLUT(clipId, settings.lut);
        if (!result.success) {
          console.error("Failed to apply LUT:", result.error);
          return false;
        }
      }

      if (settings.hsl) {
        const result = effectsBridge.applyHSL(clipId, settings.hsl);
        if (!result.success) {
          console.error("Failed to apply HSL:", result.error);
          return false;
        }
      }

      // Trigger re-render by updating project state
      set({ project: { ...get().project, modifiedAt: Date.now() } });
      return true;
    },
    /**
     * Get color grading settings for a clip
     */
    getColorGrading: (clipId: string) => {
      const effectsBridge = getEffectsBridge();
      if (!effectsBridge.isInitialized()) {
        return {};
      }
      return effectsBridge.getColorGrading(clipId);
    },
    /**
     * Reset color grading to defaults for a clip
     */
    resetColorGrading: (clipId: string) => {
      const effectsBridge = getEffectsBridge();
      if (!effectsBridge.isInitialized()) {
        console.error("EffectsBridge not initialized");
        return false;
      }

      const result = effectsBridge.resetColorGrading(clipId);
      if (!result.success) {
        console.error("Failed to reset color grading:", result.error);
        return false;
      }

      // Trigger re-render by updating project state
      set({ project: { ...get().project, modifiedAt: Date.now() } });
      return true;
    },
  };
}
