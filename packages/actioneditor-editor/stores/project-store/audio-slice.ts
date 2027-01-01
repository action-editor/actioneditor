/**
 * Audio effects, speed, volume, pan, keyframes and fades.
 * A slice of the project store (../project-store.ts).
 */
import type {
  Clip,
  Action,
  Effect,
  Keyframe,
  AutomationPoint,
} from "@actioneditor/core";
import { getSpeedEngine, readClipSpeed } from "@actioneditor/core";
import { v4 as uuidv4 } from "uuid";
import { calculateTimelineDuration } from "../project/index";
import { clampSoundFade, withClipFades } from "../../editor/clip-fades";
import type { ProjectState, ProjectStoreContext } from "./state";
import {
  beginPropertySnapshot,
  beginSharedSnapshot,
  setSpeedSnapshotSuppressed,
  updateClipInPlaceWithoutHistory,
} from "./clip-history";

/**
 * Rewrite one clip through `mutate`, snapshotting it for undo first.
 *
 * Locates the clip across every track, so callers only need its id. Returns
 * false when no track holds it.
 */
function updateClipInPlace(
  get: () => ProjectState,
  set: (partial: Partial<ProjectState>) => void,
  clipId: string,
  mutate: (clip: Clip) => Clip,
): boolean {
  beginPropertySnapshot(clipId);
  return updateClipInPlaceWithoutHistory(get, set, clipId, mutate);
}

export function createAudioSlice({
  set,
  get,
  commitProject,
}: ProjectStoreContext): Pick<
  ProjectState,
  | "addAudioEffect"
  | "updateAudioEffect"
  | "removeAudioEffect"
  | "toggleAudioEffect"
  | "setClipSpeed"
  | "setClipVolumeAutomation"
  | "setClipVolume"
  | "setClipPan"
  | "getAudioEffects"
  | "updateClipKeyframes"
  | "setClipAudioFade"
  | "setClipFades"
> {
  return {
    // Audio effects actions

    /**
     * Add an audio effect to a clip
     * Apply audio effects
     */
    addAudioEffect: (clipId: string, effect: Effect) => {
      const { project } = get();

      for (const track of project.timeline.tracks) {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex !== -1) {
          beginPropertySnapshot(clipId);
          const clip = track.clips[clipIndex];
          const currentAudioEffects = clip.audioEffects || [];
          const updatedAudioEffects = [...currentAudioEffects, effect];
          const updatedClip = { ...clip, audioEffects: updatedAudioEffects };
          const updatedClips = [...track.clips];
          updatedClips[clipIndex] = updatedClip;
          const updatedTrack = { ...track, clips: updatedClips };
          const updatedTracks = project.timeline.tracks.map((t) =>
            t.id === track.id ? updatedTrack : t,
          );
          const updatedProject = {
            ...project,
            timeline: { ...project.timeline, tracks: updatedTracks },
            modifiedAt: Date.now(),
          };
          set({ project: updatedProject });
          return true;
        }
      }
      return false;
    },
    /**
     * Update an audio effect on a clip
     * Update audio effect parameters
     */
    updateAudioEffect: (
      clipId: string,
      effectId: string,
      params: Record<string, unknown>,
    ) => {
      const { project } = get();

      for (const track of project.timeline.tracks) {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex !== -1) {
          const clip = track.clips[clipIndex];
          const audioEffects = clip.audioEffects || [];
          const effectIndex = audioEffects.findIndex(
            (e) => e.id === effectId,
          );
          if (effectIndex !== -1) {
            beginPropertySnapshot(clipId);
            const effect = audioEffects[effectIndex];
            const updatedEffect = {
              ...effect,
              params: { ...effect.params, ...params },
            };
            const updatedAudioEffects = [...audioEffects];
            updatedAudioEffects[effectIndex] = updatedEffect;
            const updatedClip = {
              ...clip,
              audioEffects: updatedAudioEffects,
            };
            const updatedClips = [...track.clips];
            updatedClips[clipIndex] = updatedClip;
            const updatedTrack = { ...track, clips: updatedClips };
            const updatedTracks = project.timeline.tracks.map((t) =>
              t.id === track.id ? updatedTrack : t,
            );
            const updatedProject = {
              ...project,
              timeline: { ...project.timeline, tracks: updatedTracks },
              modifiedAt: Date.now(),
            };
            set({ project: updatedProject });
            return true;
          }
        }
      }
      return false;
    },
    /**
     * Remove an audio effect from a clip
     */
    removeAudioEffect: (clipId: string, effectId: string) => {
      const { project } = get();

      for (const track of project.timeline.tracks) {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex !== -1) {
          beginPropertySnapshot(clipId);
          const clip = track.clips[clipIndex];
          const audioEffects = clip.audioEffects || [];
          const updatedAudioEffects = audioEffects.filter(
            (e) => e.id !== effectId,
          );
          const updatedClip = { ...clip, audioEffects: updatedAudioEffects };
          const updatedClips = [...track.clips];
          updatedClips[clipIndex] = updatedClip;
          const updatedTrack = { ...track, clips: updatedClips };
          const updatedTracks = project.timeline.tracks.map((t) =>
            t.id === track.id ? updatedTrack : t,
          );
          const updatedProject = {
            ...project,
            timeline: { ...project.timeline, tracks: updatedTracks },
            modifiedAt: Date.now(),
          };
          set({ project: updatedProject });
          return true;
        }
      }
      return false;
    },
    /**
     * Toggle an audio effect's enabled state
     */
    toggleAudioEffect: (
      clipId: string,
      effectId: string,
      enabled: boolean,
    ) => {
      const { project } = get();

      for (const track of project.timeline.tracks) {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex !== -1) {
          const clip = track.clips[clipIndex];
          const audioEffects = clip.audioEffects || [];
          const effectIndex = audioEffects.findIndex(
            (e) => e.id === effectId,
          );
          if (effectIndex !== -1) {
            beginPropertySnapshot(clipId);
            const effect = audioEffects[effectIndex];
            const updatedEffect = { ...effect, enabled };
            const updatedAudioEffects = [...audioEffects];
            updatedAudioEffects[effectIndex] = updatedEffect;
            const updatedClip = {
              ...clip,
              audioEffects: updatedAudioEffects,
            };
            const updatedClips = [...track.clips];
            updatedClips[clipIndex] = updatedClip;
            const updatedTrack = { ...track, clips: updatedClips };
            const updatedTracks = project.timeline.tracks.map((t) =>
              t.id === track.id ? updatedTrack : t,
            );
            const updatedProject = {
              ...project,
              timeline: { ...project.timeline, tracks: updatedTracks },
              modifiedAt: Date.now(),
            };
            set({ project: updatedProject });
            return true;
          }
        }
      }
      return false;
    },
    setClipSpeed: (
      clipId: string,
      options: {
        speed?: number;
        reversed?: boolean;
        affectLinkedAudio?: boolean;
      },
    ) => {
      const { project } = get();
      const speedEngine = getSpeedEngine();

      const owner = project.timeline.tracks.find((t) =>
        t.clips.some((c) => c.id === clipId),
      );
      const target = owner?.clips.find((c) => c.id === clipId);
      if (!owner || !target) return false;

      const current = readClipSpeed(target);
      const speed =
        options.speed !== undefined && Number.isFinite(options.speed) && options.speed > 0
          ? options.speed
          : current.speed;
      const reversed = options.reversed ?? current.reversed;

      // Linked audio is the separate clip carrying the same media — the one
      // "separate audio" produces. Retiming picture without sound desyncs them.
      const linkedIds = new Set<string>([clipId]);
      if (options.affectLinkedAudio !== false) {
        for (const track of project.timeline.tracks) {
          if (track.type !== "audio") continue;
          for (const c of track.clips) {
            if (c.id !== clipId && c.mediaId === target.mediaId) linkedIds.add(c.id);
          }
        }
      }

      // One step for the whole retime, so Ctrl+Z restores picture and sound
      // together rather than leaving them at different speeds.
      beginSharedSnapshot([...linkedIds]);

      setSpeedSnapshotSuppressed(true);
      const tracks = project.timeline.tracks.map((track) => {
        if (!track.clips.some((c) => linkedIds.has(c.id))) return track;
        return {
          ...track,
          clips: track.clips.map((c) => {
            if (!linkedIds.has(c.id)) return c;
            // A clip's retimed length: the source it spans, divided by the rate
            // it's played at. `duration` is timeline seconds while in/out points
            // are source seconds, so leaving duration alone is what made a 2x clip
            // run out of source halfway and freeze on its last frame for the rest
            // of its slot.
            const span = Math.max(0, c.outPoint - c.inPoint);
            const duration = span > 0 ? span / speed : c.duration;
            // The engine is what the video renderers and the rate scheduler read;
            // the clip fields are the fallback for projects saved before the
            // engine's state was persisted. Both are written so neither reader
            // disagrees with the other. See readClipSpeed.
            speedEngine.setClipSpeed(c.id, speed, duration);
            speedEngine.setReverse(c.id, reversed, duration);
            return { ...c, speed, reversed, duration };
          }),
        };
      });
      setSpeedSnapshotSuppressed(false);

      const updatedProject = {
        ...project,
        timeline: { ...project.timeline, tracks },
        modifiedAt: Date.now(),
      };
      commitProject({
        ...updatedProject,
        timeline: {
          ...updatedProject.timeline,
          duration: calculateTimelineDuration(updatedProject),
        },
      });

      return true;
    },
    setClipVolumeAutomation: (
      clipId: string,
      points: AutomationPoint[] | null,
    ) => {
      const { project } = get();

      for (const track of project.timeline.tracks) {
        const clipIndex = track.clips.findIndex((c) => c.id === clipId);
        if (clipIndex === -1) continue;

        beginPropertySnapshot(clipId);
        const clip = track.clips[clipIndex];
        const automation = { ...(clip.automation ?? {}) };
        if (points && points.length > 0) {
          automation.volume = [...points].sort((a, b) => a.time - b.time);
        } else {
          delete automation.volume;
        }

        const updatedClip = {
          ...clip,
          automation:
            Object.keys(automation).length > 0 ? automation : undefined,
        };
        const updatedClips = [...track.clips];
        updatedClips[clipIndex] = updatedClip;
        const updatedTracks = project.timeline.tracks.map((t) =>
          t.id === track.id ? { ...t, clips: updatedClips } : t,
        );
        set({
          project: {
            ...project,
            timeline: { ...project.timeline, tracks: updatedTracks },
            modifiedAt: Date.now(),
          },
        });
        return true;
      }
      return false;
    },
    setClipVolume: (clipId: string, volume: number) => {
      const clamped = Math.max(0, Math.min(4, volume));
      return updateClipInPlace(get, set, clipId, (clip) => ({
        ...clip,
        volume: clamped,
      }));
    },
    setClipPan: (clipId: string, pan: number) => {
      const clamped = Math.max(-1, Math.min(1, pan));
      return updateClipInPlace(get, set, clipId, (clip) => {
        // Both render paths read pan off the clip's `pan` effect rather than a
        // top-level field, so keep that as the single source of truth.
        const others = (clip.effects ?? []).filter((e) => e.type !== "pan");
        return {
          ...clip,
          effects: [
            ...others,
            {
              id: `pan-${clipId}`,
              type: "pan",
              params: { value: clamped },
              enabled: true,
            } as Effect,
          ],
        };
      });
    },
    /**
     * Get all audio effects for a clip
     */
    getAudioEffects: (clipId: string) => {
      const { project } = get();

      for (const track of project.timeline.tracks) {
        const clip = track.clips.find((c) => c.id === clipId);
        if (clip) {
          return clip.audioEffects || [];
        }
      }
      return [];
    },
    /**
     * Update keyframes for a clip
     * Keyframe animation support
     */
    /**
     * Every animation on a media clip lands here: the keyframe editor, the
     * motion presets, the motion-path tool, and the entry/exit transitions,
     * which compile down to `kf-entry-*` / `kf-exit-*` keyframes. Recorded as
     * one `keyframe/setAll`, so all of them undo in a single step.
     */
    updateClipKeyframes: (clipId: string, keyframes: Keyframe[]) => {
      const before = get().project;
      const applied = updateClipInPlaceWithoutHistory(
        get,
        set,
        clipId,
        (clip) => ({ ...clip, keyframes }),
      );
      if (!applied) return false;

      get().actionExecutor.recordApplied(
        {
          type: "keyframe/setAll",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId, keyframes },
        },
        before,
      );
      return true;
    },
    setClipAudioFade: async (clipId, fade) => {
      const clip = get()
        .project.timeline.tracks.flatMap((t) => t.clips)
        .find((c) => c.id === clipId);
      const limit = clip?.duration ?? 0;
      const params: { clipId: string; fadeIn?: number; fadeOut?: number } = {
        clipId,
      };
      if (fade.fadeIn !== undefined)
        params.fadeIn = clampSoundFade(fade.fadeIn, limit);
      if (fade.fadeOut !== undefined)
        params.fadeOut = clampSoundFade(fade.fadeOut, limit);
      return get().executeAction({
        type: "audio/setFade",
        id: uuidv4(),
        timestamp: Date.now(),
        params,
      } as Action);
    },
    setClipFades: async (clipId, fades) => {
      const state = get();
      const sides = {
        ...(fades.fadeIn !== undefined ? { fadeIn: fades.fadeIn } : {}),
        ...(fades.fadeOut !== undefined ? { fadeOut: fades.fadeOut } : {}),
        easingIn: fades.easingIn,
        easingOut: fades.easingOut,
      };
      const wantPicture = fades.only !== "sound";
      const wantSound = fades.only !== "picture";

      const track = state.project.timeline.tracks.find((t) =>
        t.clips.some((c) => c.id === clipId),
      );
      const clip = track?.clips.find((c) => c.id === clipId);
      if (track && clip) {
        let picture = false;
        let sound = false;
        if (wantPicture && track.type !== "audio") {
          picture = state.updateClipKeyframes(
            clipId,
            withClipFades(clip.keyframes, {
              ...sides,
              duration: clip.duration,
              opacity: clip.transform?.opacity ?? 1,
            }) as Keyframe[],
          );
        }
        if (wantSound && (track.type === "audio" || track.type === "video")) {
          const result = await get().setClipAudioFade(clipId, fades);
          if (!result.success)
            return {
              found: true,
              picture,
              sound: false,
              error: result.error?.message ?? "Could not set the sound fade",
            };
          sound = true;
        }
        return { found: true, picture, sound };
      }

      if (!wantPicture) return { found: false, picture: false, sound: false };
      const text = state.getTextClip(clipId);
      if (text) {
        const updated = state.updateTextClipKeyframes(
          clipId,
          withClipFades(text.keyframes, {
            ...sides,
            duration: text.duration,
            opacity: text.transform?.opacity ?? 1,
          }) as Keyframe[],
        );
        return { found: true, picture: !!updated, sound: false };
      }
      const graphic =
        state.getShapeClip(clipId) ??
        state.getSVGClip(clipId) ??
        state.getStickerClip(clipId);
      if (graphic) {
        const updated = state.updateGraphicClipKeyframes(
          clipId,
          withClipFades(graphic.keyframes, {
            ...sides,
            duration: graphic.duration,
            opacity: graphic.transform?.opacity ?? 1,
          }) as Keyframe[],
        );
        return { found: true, picture: updated, sound: false };
      }
      return { found: false, picture: false, sound: false };
    },
  };
}
