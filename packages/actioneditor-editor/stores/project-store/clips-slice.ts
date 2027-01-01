/**
 * Clips on the timeline: add, insert, move, trim, split, ripple delete, slip, slide, roll, copy
 * and paste.
 * A slice of the project store (../project-store.ts).
 */
import type {
  Project,
  Track,
  Clip,
  Action,
  ActionResult,
  Keyframe,
} from "@actioneditor/core";
import {
  getAdjustmentLayerEngine,
  getParticleEngine,
  getSpeedEngine,
  readClipSpeed,
} from "@actioneditor/core";
import { v4 as uuidv4 } from "uuid";
import { useEngineStore } from "../engine-store";
import {
  calculateTimelineDuration,
  fitLengthToContent,
  syncBackgroundTrackLength,
} from "../project/index";
import {
  sceneEngine,
  planRippleRange,
  contentRowInsertIndex,
} from "@actioneditor/core";
import type { RippleEngineClip } from "@actioneditor/core";
import type { ProjectState, ProjectStoreContext } from "./state";
import {
  beginPropertySnapshot,
  beginSpeedSnapshot,
  commitPendingClipHistory,
  pushTimelineListEntry,
} from "./clip-history";
import {
  syncEffectsBridgeFromProject,
  syncTransitionBridgeFromProject,
} from "./helpers";

/**
 * Numbers the tail pieces of clips a ripple cuts in two. Module-wide, so two
 * ripples in the same millisecond (a menu ripple over several clips) cannot
 * give two pieces one id.
 */
let rippleTailCounter = 0;

/**
 * Tell the speed engine what is left of a clip that was cut, and of what the new
 * piece behind the cut plays. It measures a clip's playback against its source
 * span (a reversed clip plays from the span's end), so every piece that lost
 * source time gets its new span, and a tail piece plays at the rate of the clip
 * it was cut from. Each change is recorded on the clip stack: undo puts the old
 * span back and takes a tail piece's speed away again.
 */
function speedOfPieces(head: Clip | undefined, tail: Clip | undefined): void {
  const speedEngine = getSpeedEngine();
  const data = head && speedEngine.getClipSpeedData(head.id);
  if (!head || !data) return;
  const span = (c: Clip) =>
    Math.max(0, Math.round((c.outPoint - c.inPoint) * 1e6) / 1e6);
  beginSpeedSnapshot(head.id);
  speedEngine.replaceSpeedData(head.id, {
    ...structuredClone(data),
    originalDuration: span(head),
  });
  if (!tail) return;
  beginSpeedSnapshot(tail.id);
  // Ramps and freeze frames are placed in the source of the whole
  // clip; they stay with the head.
  speedEngine.replaceSpeedData(tail.id, {
    ...structuredClone(data),
    clipId: tail.id,
    keyframes: [],
    freezeFrames: [],
    originalDuration: span(tail),
  });
}

export function createClipsSlice({
  set,
  get,
  engineContentEnd,
  commitProject,
}: ProjectStoreContext): Pick<
  ProjectState,
  | "addClip"
  | "addClipToNewTrack"
  | "separateAudio"
  | "removeClip"
  | "insertClips"
  | "moveClip"
  | "trimClip"
  | "splitClip"
  | "rippleDeleteClip"
  | "rippleDeleteRange"
  | "slipClip"
  | "slideClip"
  | "rollEdit"
  | "trimToPlayhead"
  | "getClip"
  | "copyClips"
  | "pasteClips"
  | "duplicateClip"
  | "copyEffects"
  | "pasteEffects"
> {
  return {
    // Clip actions
    addClip: async (trackId: string, mediaId: string, startTime: number) => {
      const { project, actionExecutor } = get();

      // IMPORTANT: Deep clone the project BEFORE mutation
      // actionExecutor mutates the project directly, so we need a fresh copy
      // to ensure Zustand detects the state change
      const projectCopy = structuredClone(project);

      const action: Action = {
        type: "clip/add",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { trackId, mediaId, startTime },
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
    addClipToNewTrack: async (mediaId: string, startTime?: number) => {
      const { project, addTrack, getMediaItem } = get();

      const mediaItem = getMediaItem(mediaId);
      if (!mediaItem) {
        return {
          success: false,
          error: {
            code: "MEDIA_NOT_FOUND" as const,
            message: "Media item not found",
          },
        };
      }

      let trackType: "video" | "audio" | "image" | "text" | "graphics";
      if (mediaItem.type === "video") {
        trackType = "video";
      } else if (mediaItem.type === "audio") {
        trackType = "audio";
      } else if (mediaItem.type === "image") {
        trackType = "image";
      } else {
        trackType = "video";
      }

      const clipStartTime =
        startTime !== undefined
          ? startTime
          : calculateTimelineDuration(project);

      // A dropped picture goes in front of the footage: appended, it sat
      // behind everything and the drop looked like it had done nothing.
      const trackResult = await addTrack(
        trackType,
        contentRowInsertIndex(project.timeline.tracks, trackType),
      );
      if (!trackResult.success) {
        return trackResult;
      }

      // The new row by id; the first empty row of the type could be an older one.
      const { project: updatedProject, actionExecutor: exec } = get();
      const newTrack = updatedProject.timeline.tracks.find(
        (t) => !project.timeline.tracks.some((old) => old.id === t.id),
      );

      if (!newTrack) {
        return {
          success: false,
          error: {
            code: "TRACK_NOT_FOUND" as const,
            message: "Could not find newly created track",
          },
        };
      }

      const projectCopy = structuredClone(updatedProject);
      const action: Action = {
        type: "clip/add",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { trackId: newTrack.id, mediaId, startTime: clipStartTime },
      };

      const result = await exec.execute(action, projectCopy);

      if (result.success) {
        const finalProject: Project = {
          ...projectCopy,
          modifiedAt: Date.now(),
        };
        commitProject(finalProject);
      }
      return result;
    },
    separateAudio: async (clipId: string) => {
      const { project, actionExecutor, addTrack } = get();

      const videoClip = project.timeline.tracks
        .flatMap((t) => t.clips)
        .find((c) => c.id === clipId);

      if (!videoClip) {
        return {
          success: false,
          error: { code: "CLIP_NOT_FOUND" as const, message: "Clip not found" },
        };
      }

      const mediaItem = project.mediaLibrary.items.find(
        (m) => m.id === videoClip.mediaId,
      );

      if (
        !mediaItem ||
        mediaItem.type !== "video" ||
        !mediaItem.metadata?.channels ||
        mediaItem.metadata.channels === 0
      ) {
        return {
          success: false,
          error: {
            code: "MEDIA_NOT_FOUND" as const,
            message: "Media has no audio to separate",
          },
        };
      }

      // The sound goes to its own clip and the video clip goes quiet. Before,
      // the video kept its own sound: deleting the separated clip left the
      // audio playing and exported, and until then it was heard twice. The
      // new clip takes the video clip's trim, volume and speed, so it covers
      // exactly what the picture plays, on an audio row free over that span
      // (a new one when none is). One gesture, one Ctrl+Z.
      const start = videoClip.startTime;
      const end = start + videoClip.duration;
      const freeOver = (track: Track) =>
        track.clips.every(
          (c) => c.startTime + c.duration <= start + 1e-3 || c.startTime >= end - 1e-3,
        );

      commitPendingClipHistory();
      const history = get().actionHistory;
      history.beginGroup("Separate audio");
      try {
        let audioTrack = project.timeline.tracks.find(
          (t) => t.type === "audio" && freeOver(t),
        );
        if (!audioTrack) {
          const before = new Set(get().project.timeline.tracks.map((t) => t.id));
          const trackResult = await addTrack("audio");
          if (!trackResult.success) {
            return {
              success: false,
              error: {
                code: "TRACK_NOT_FOUND" as const,
                message: "Failed to create audio track",
              },
            };
          }
          audioTrack = get().project.timeline.tracks.find(
            (t) => t.type === "audio" && !before.has(t.id),
          );
        }

        if (!audioTrack) {
          return {
            success: false,
            error: {
              code: "TRACK_NOT_FOUND" as const,
              message: "Could not find or create audio track",
            },
          };
        }

        const projectCopy = structuredClone(get().project);
        const add: Action = {
          type: "clip/add",
          id: uuidv4(),
          timestamp: Date.now(),
          params: {
            trackId: audioTrack.id,
            mediaId: videoClip.mediaId,
            startTime: start,
            duration: videoClip.duration,
            inPoint: videoClip.inPoint,
            outPoint: videoClip.outPoint,
            volume: videoClip.volume ?? 1,
          } as Action["params"],
        };
        const result = await actionExecutor.execute(add, projectCopy);
        if (!result.success) return result;

        const mute: Action = {
          type: "audio/setVolume",
          id: uuidv4(),
          timestamp: Date.now(),
          params: { clipId: videoClip.id, volume: 0 },
        };
        const muted = await actionExecutor.execute(mute, projectCopy);
        commitProject({ ...projectCopy, modifiedAt: Date.now() });
        if (!muted.success) return muted;

        // A retimed clip: the same speed again carries it to the new audio
        // clip, which setClipSpeed treats as this clip's linked sound.
        const { speed, reversed } = readClipSpeed(videoClip);
        if (speed !== 1 || reversed) {
          get().setClipSpeed(videoClip.id, { speed, reversed });
        }

        return result;
      } finally {
        history.endGroup();
      }
    },
    removeClip: async (clipId: string) => {
      commitPendingClipHistory();
      const { project, actionExecutor } = get();
      const action: Action = {
        type: "clip/remove",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { clipId },
      };
      const result = await actionExecutor.execute(action, project);
      if (result.success) {
        commitProject(project);
      } else {
        console.warn("[ProjectStore] removeClip failed:", result.error);
      }
      return result;
    },
    insertClips: (clips: Clip[]) => {
      if (clips.length === 0) return false;
      const { project } = get();

      const byTrack = new Map<string, Clip[]>();
      for (const clip of clips) {
        if (!clip?.trackId) continue;
        const existing = byTrack.get(clip.trackId);
        if (existing) existing.push(clip);
        else byTrack.set(clip.trackId, [clip]);
      }
      if (byTrack.size === 0) return false;

      let inserted = false;
      const tracks = project.timeline.tracks.map((track) => {
        const additions = byTrack.get(track.id);
        if (!additions) return track;
        inserted = true;
        return {
          ...track,
          clips: [...track.clips, ...additions].sort(
            (a, b) => a.startTime - b.startTime,
          ),
        };
      });
      if (!inserted) return false;

      const withClips: Project = {
        ...project,
        timeline: { ...project.timeline, tracks },
        modifiedAt: Date.now(),
      };
      commitProject({
        ...withClips,
        timeline: {
          ...withClips.timeline,
          duration: calculateTimelineDuration(withClips),
        },
      });
      return true;
    },
    moveClip: async (clipId: string, startTime: number, trackId?: string) => {
      const { project, actionExecutor } = get();
      const action: Action = {
        type: "clip/move",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { clipId, startTime, trackId },
      };
      const result = await actionExecutor.execute(action, project);
      if (result.success) {
        commitProject(project);
      }
      return result;
    },
    trimClip: async (clipId: string, inPoint?: number, outPoint?: number) => {
      const { project, actionExecutor } = get();
      const action: Action = {
        type: "clip/trim",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { clipId, inPoint, outPoint },
      };
      const result = await actionExecutor.execute(action, project);
      if (result.success) {
        commitProject(project);
      }
      return result;
    },
    splitClip: async (clipId: string, time: number) => {
      // Edits still inside the debounce window belong to the step before this one.
      commitPendingClipHistory();
      const { project, actionExecutor, actionHistory } = get();
      const row = () =>
        get().project.timeline.tracks.find((t) => t.clips.some((c) => c.id === clipId))?.clips ?? [];
      const before = new Set(row().map((c) => c.id));
      const retimed = getSpeedEngine().getClipSpeedData(clipId) !== undefined;
      const action: Action = {
        type: "clip/split",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { clipId, time },
      };
      if (retimed) actionHistory.beginGroup("Split clip");
      try {
        const result = await actionExecutor.execute(action, project);
        if (result.success) {
          commitProject(project);
          const pieces = row();
          speedOfPieces(
            pieces.find((c) => c.id === clipId),
            pieces.find((c) => !before.has(c.id)),
          );
        }
        return result;
      } finally {
        if (retimed) actionHistory.endGroup();
      }
    },
    rippleDeleteClip: async (clipId: string) => {
      commitPendingClipHistory();
      const { project, actionExecutor } = get();
      const action: Action = {
        type: "clip/rippleDelete",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { clipId },
      };
      const result = await actionExecutor.execute(action, project);
      if (result.success) {
        commitProject(project);
      }
      return result;
    },
    rippleDeleteRange: async (start, end, options) => {
      // Edits still inside the debounce window belong to the step before this one.
      commitPendingClipHistory();
      const { project, actionExecutor, actionHistory } = get();
      const titleEngine = useEngineStore.getState().getTitleEngine();
      const graphicsEngine = useEngineStore.getState().getGraphicsEngine();

      const engineClips: RippleEngineClip[] = [];
      const collect = (
        kind: string,
        clips: ReadonlyArray<{
          id: string;
          trackId: string;
          startTime: number;
          duration: number;
          keyframes?: readonly Keyframe[];
        }>,
        keyframeTimes: "clip" | "timeline" = "clip",
      ) => {
        for (const c of clips) {
          engineClips.push({
            id: c.id,
            trackId: c.trackId,
            kind,
            startTime: c.startTime,
            duration: c.duration,
            keyframes: c.keyframes ?? [],
            keyframeTimes,
          });
        }
      };
      try {
        collect("text", titleEngine?.getAllTextClips() ?? []);
        collect("shape", graphicsEngine?.getAllShapeClips() ?? []);
        collect("svg", graphicsEngine?.getAllSVGClips() ?? []);
        collect("sticker", graphicsEngine?.getAllStickerClips() ?? []);
        collect("lottie", graphicsEngine?.getAllLottieClips() ?? []);
        collect("plugin", graphicsEngine?.getAllPluginClips() ?? []);
        // 3D keyframes are held in timeline seconds, not seconds into the clip.
        collect("scene3d", sceneEngine.getAllSceneClips(), "timeline");
        collect("object3d", sceneEngine.getAllObjectClips(), "timeline");
      } catch {
        // Engines not up (headless render, early boot): the tracks still ripple.
      }
      try {
        collect("adjustment", getAdjustmentLayerEngine().getAllLayers());
        // A particle effect plays over a clip, in timeline seconds; it goes
        // with that clip's track.
        const ownerTrack = new Map<string, string>();
        for (const t of project.timeline.tracks) {
          for (const c of t.clips) ownerTrack.set(c.id, t.id);
        }
        for (const c of engineClips) ownerTrack.set(c.id, c.trackId);
        collect(
          "particles",
          getParticleEngine()
            .getAllEffects()
            .flatMap((e) => {
              const trackId = ownerTrack.get(e.clipId);
              return trackId
                ? [{ id: e.id, trackId, startTime: e.startTime, duration: e.duration }]
                : [];
            }),
        );
      } catch {
        // As above.
      }

      const mediaType = new Map(
        project.mediaLibrary.items.map((m) => [m.id, m.type as string]),
      );
      const plan = planRippleRange({
        tracks: project.timeline.tracks,
        subtitles: project.timeline.subtitles,
        markers: project.timeline.markers,
        engineClips,
        start,
        end,
        trackIds: options?.trackIds,
        hasSourceTime: (clip, track) => {
          const type = mediaType.get(clip.mediaId);
          if (type) return type === "video" || type === "audio";
          return track.type === "video" || track.type === "audio";
        },
        speedOf: (clip) => readClipSpeed(clip),
        newClipId: () => `clip-${Date.now()}-r${++rippleTailCounter}`,
      });
      if (!plan.ok) {
        return {
          success: false,
          error: plan.error,
          ...(plan.lockedTracks ? { lockedTracks: plan.lockedTracks } : {}),
        };
      }

      const nothing =
        plan.tracks.length === 0 &&
        plan.engineRemoved.length === 0 &&
        plan.engineUpdated.length === 0 &&
        !plan.subtitles &&
        !plan.markers;
      const summary = {
        success: true as const,
        start: plan.start,
        end: plan.end,
        delta: plan.delta,
        removed: plan.removed,
        cut: plan.cut,
        shifted: plan.shifted.length,
        captions: plan.captions,
        markers: plan.markerCounts,
        transitionsRemoved: plan.transitionsRemoved,
        engineUpdated: plan.engineUpdated.map((u) => ({
          id: u.id,
          kind: u.kind,
          startTime: u.startTime,
          duration: u.duration,
        })),
        engineRemoved: plan.engineRemoved.map((r) => ({ id: r.id, kind: r.kind })),
      };
      if (nothing) return summary;

      // One gesture, one Ctrl+Z: the group spans the track action on
      // ActionHistory and the caption, marker and engine entries on the clip
      // stack (see undo).
      actionHistory.beginGroup("Ripple delete range");
      try {
        if (plan.tracks.length > 0) {
          const action: Action = {
            type: "clip/setTrackContents",
            id: uuidv4(),
            timestamp: Date.now(),
            params: { tracks: plan.tracks },
          };
          const result = await actionExecutor.execute(action, project);
          if (!result.success) {
            return {
              success: false,
              error: result.error?.message ?? "Could not apply the ripple delete.",
            };
          }
          // Not commitProject: its background re-stretch would land outside
          // any action, and undo would leave the background short. The
          // background gets its own action below, inside this group.
          set({ project: { ...project, modifiedAt: Date.now() } });

          const pieces = new Map(
            plan.tracks.flatMap((t) => t.clips).map((c) => [c.id, c]),
          );
          for (const piece of plan.cut) {
            speedOfPieces(
              pieces.get(piece.clipId),
              piece.newClipId ? pieces.get(piece.newClipId) : undefined,
            );
          }
        }

        for (const gone of plan.engineRemoved) {
          if (gone.kind === "text") get().deleteTextClip(gone.id);
          else if (gone.kind === "shape") get().deleteShapeClip(gone.id);
          else if (gone.kind === "svg") get().deleteSVGClip(gone.id);
          else if (gone.kind === "sticker") get().deleteStickerClip(gone.id);
          else if (gone.kind === "lottie") get().deleteLottieClip(gone.id);
          else if (gone.kind === "plugin") get().deletePluginClip(gone.id);
          else if (gone.kind === "scene3d") get().deleteSceneClip(gone.id);
          else if (gone.kind === "object3d") get().deleteObject3DClip(gone.id);
          else if (gone.kind === "adjustment") getAdjustmentLayerEngine().deleteLayer(gone.id);
          else if (gone.kind === "particles") getParticleEngine().removeEffect(gone.id);
        }
        for (const next of plan.engineUpdated) {
          const updates = {
            startTime: next.startTime,
            duration: next.duration,
            ...(next.keyframes ? { keyframes: next.keyframes } : {}),
          };
          if (next.kind === "adjustment") {
            getAdjustmentLayerEngine().updateLayer(next.id, {
              startTime: next.startTime,
              duration: next.duration,
            });
          } else if (next.kind === "particles") {
            getParticleEngine().updateEffectTiming(next.id, next.startTime, next.duration);
          } else if (next.kind === "scene3d") {
            get().updateSceneClip(next.id, updates);
          } else if (next.kind === "object3d") {
            get().updateObject3DClip(next.id, updates);
          } else if (next.kind === "lottie") {
            get().updateLottieClip(next.id, updates);
          } else if (next.kind === "plugin") {
            get().updatePluginClip(next.id, updates);
          } else {
            beginPropertySnapshot(next.id);
            if (next.kind === "text") titleEngine?.updateTextClip(next.id, updates);
            else if (next.kind === "shape") graphicsEngine?.updateShapeClip(next.id, updates);
            else if (next.kind === "svg") graphicsEngine?.updateSVGClip(next.id, updates);
            else if (next.kind === "sticker") graphicsEngine?.updateStickerClip(next.id, updates);
          }
        }

        if (plan.subtitles) {
          const before = get().project.timeline.subtitles;
          const subtitles = plan.subtitles;
          set((state) => ({
            project: {
              ...state.project,
              timeline: { ...state.project.timeline, subtitles },
              modifiedAt: Date.now(),
            },
          }));
          pushTimelineListEntry("subtitles", before);
        }
        if (plan.markers) {
          const before = get().project.timeline.markers;
          const markers = plan.markers;
          set((state) => ({
            project: {
              ...state.project,
              timeline: { ...state.project.timeline, markers },
              modifiedAt: Date.now(),
            },
          }));
          pushTimelineListEntry("markers", before);
        }

        // The engine edits above sit in a debounce window; land them while the
        // group is still open so they are stamped as part of this step.
        commitPendingClipHistory();

        // Re-stretch the background to the shorter video, as an action of its
        // own inside the group, so undo gives the background its old length
        // back with everything else.
        const current = get().project;
        const synced = syncBackgroundTrackLength(current, engineContentEnd());
        if (synced !== current) {
          const fitted = synced.timeline.tracks.filter(
            (t, i) => t !== current.timeline.tracks[i],
          );
          const restretch: Action = {
            type: "clip/setTrackContents",
            id: uuidv4(),
            timestamp: Date.now(),
            params: {
              tracks: fitted.map((t) => ({ trackId: t.id, clips: t.clips })),
            },
          };
          const fit = await actionExecutor.execute(restretch, current);
          set({ project: fit.success ? { ...current } : synced });
        }

        // The timeline's own length comes down with the content (a background
        // re-stretch only ever raises it).
        set({
          project: {
            ...fitLengthToContent(get().project, engineContentEnd()),
            modifiedAt: Date.now(),
          },
        });
      } finally {
        actionHistory.endGroup();
      }
      // The preview draws effects and transitions from maps keyed by clip:
      // a tail piece is a new clip, and a transition may now name one.
      syncEffectsBridgeFromProject();
      syncTransitionBridgeFromProject();
      return summary;
    },
    slipClip: async (clipId: string, delta: number) => {
      const { project, actionExecutor } = get();
      const action: Action = {
        type: "clip/slip",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { clipId, delta },
      };
      const result = await actionExecutor.execute(action, project);
      if (result.success) {
        commitProject(project);
      }
      return result;
    },
    slideClip: async (clipId: string, delta: number) => {
      const { project, actionExecutor, getClip } = get();
      const clip = getClip(clipId);
      if (!clip) {
        return {
          success: false,
          error: {
            code: "INVALID_PARAMS" as const,
            message: "Clip not found",
          },
        };
      }

      const track = project.timeline.tracks.find((t) =>
        t.clips.some((c) => c.id === clipId),
      );
      if (!track) {
        return {
          success: false,
          error: {
            code: "INVALID_PARAMS" as const,
            message: "Track not found",
          },
        };
      }

      const sortedClips = [...track.clips].sort(
        (a, b) => a.startTime - b.startTime,
      );
      const clipIndex = sortedClips.findIndex((c) => c.id === clipId);
      const prevClip = clipIndex > 0 ? sortedClips[clipIndex - 1] : undefined;
      const nextClip =
        clipIndex < sortedClips.length - 1
          ? sortedClips[clipIndex + 1]
          : undefined;

      const action: Action = {
        type: "clip/slide",
        id: uuidv4(),
        timestamp: Date.now(),
        params: {
          clipId,
          delta,
          prevClipId: prevClip?.id,
          nextClipId: nextClip?.id,
        },
      };
      const result = await actionExecutor.execute(action, project);
      if (result.success) {
        commitProject(project);
      }
      return result;
    },
    rollEdit: async (
      leftClipId: string,
      rightClipId: string,
      delta: number,
    ) => {
      const { project, actionExecutor } = get();
      const action: Action = {
        type: "clip/roll",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { leftClipId, rightClipId, delta },
      };
      const result = await actionExecutor.execute(action, project);
      if (result.success) {
        commitProject(project);
      }
      return result;
    },
    trimToPlayhead: async (
      clipId: string,
      playheadTime: number,
      trimStart: boolean,
    ) => {
      const { project, actionExecutor } = get();
      const action: Action = {
        type: "clip/trimToPlayhead",
        id: uuidv4(),
        timestamp: Date.now(),
        params: { clipId, playheadTime, trimStart },
      };
      const result = await actionExecutor.execute(action, project);
      if (result.success) {
        commitProject(project);
      }
      return result;
    },
    getClip: (clipId: string) => {
      const { project } = get();
      for (const track of project.timeline.tracks) {
        const clip = track.clips.find((c) => c.id === clipId);
        if (clip) return clip;
      }
      return undefined;
    },
    copyClips: (clipIds: string[]) => {
      const { getClip } = get();
      const clips = clipIds
        .map(getClip)
        .filter((c): c is Clip => c !== undefined);
      const copiedClips = clips.map((clip) => ({
        ...JSON.parse(JSON.stringify(clip)),
      }));
      set({ clipboard: copiedClips });
    },
    pasteClips: async (trackId: string, startTime: number) => {
      const { clipboard, project, actionExecutor } = get();
      const results: ActionResult[] = [];

      if (clipboard.length === 0) {
        return [
          {
            success: false,
            error: {
              code: "INVALID_PARAMS" as const,
              message: "Clipboard is empty",
            },
          },
        ];
      }

      const minStartTime = Math.min(...clipboard.map((c) => c.startTime));

      // One paste is one edit, however many clips were on the clipboard.
      // Ungrouped, pasting a five-clip selection cost five Ctrl+Z presses and
      // the intermediate states showed a half-pasted selection.
      const { actionHistory } = get();
      actionHistory.beginGroup(
        clipboard.length === 1 ? "Paste clip" : `Paste ${clipboard.length} clips`,
      );
      try {
        for (const clip of clipboard) {
          const offset = clip.startTime - minStartTime;
          const newStartTime = startTime + offset;

          const action: Action = {
            type: "clip/add",
            id: uuidv4(),
            timestamp: Date.now(),
            params: {
              trackId,
              mediaId: clip.mediaId,
              startTime: newStartTime,
              duration: clip.duration,
              inPoint: clip.inPoint,
              outPoint: clip.outPoint,
              volume: clip.volume,
              effects: clip.effects,
            },
          };
          const result = await actionExecutor.execute(action, project);
          results.push(result);
        }
      } finally {
        actionHistory.endGroup();
      }

      set({ project: { ...project } });
      return results;
    },
    duplicateClip: async (clipId: string) => {
      const { getClip, project, addTrack } = get();
      const clip = getClip(clipId);
      if (!clip) {
        return {
          success: false,
          error: {
            code: "INVALID_PARAMS" as const,
            message: "Clip not found",
          },
        };
      }

      const track = project.timeline.tracks.find((t) =>
        t.clips.some((c) => c.id === clipId),
      );
      if (!track) {
        return {
          success: false,
          error: {
            code: "INVALID_PARAMS" as const,
            message: "Track not found",
          },
        };
      }

      // The copy goes on a new row directly above its original (in front of
      // it), where the user looks for it. Appended, it sat behind the
      // original and every other row, so it could not be seen. Audio does
      // not stack and keeps going to the bottom.
      const trackResult = await addTrack(
        track.type,
        track.type === "audio"
          ? undefined
          : project.timeline.tracks.indexOf(track),
      );
      if (!trackResult.success) {
        return trackResult;
      }

      // The new row by id; the first empty row of the type could be an older one.
      const { project: updatedProject, actionExecutor } = get();
      const newTrack = updatedProject.timeline.tracks.find(
        (t) => !project.timeline.tracks.some((old) => old.id === t.id),
      );

      if (!newTrack) {
        return {
          success: false,
          error: {
            code: "TRACK_NOT_FOUND" as const,
            message: "Could not find newly created track",
          },
        };
      }

      const projectCopy = structuredClone(updatedProject);
      const action: Action = {
        type: "clip/add",
        id: uuidv4(),
        timestamp: Date.now(),
        params: {
          trackId: newTrack.id,
          mediaId: clip.mediaId,
          startTime: clip.startTime,
          duration: clip.duration,
          inPoint: clip.inPoint,
          outPoint: clip.outPoint,
          volume: clip.volume,
          effects: structuredClone(clip.effects),
          keyframes: clip.keyframes ? structuredClone(clip.keyframes) : undefined,
          transform: clip.transform ? structuredClone(clip.transform) : undefined,
        },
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
    copyEffects: (clipId: string) => {
      const { getClip } = get();
      const clip = getClip(clipId);
      if (clip) {
        const copiedEffects = JSON.parse(JSON.stringify(clip.effects));
        set({ copiedEffects });
      }
    },
    pasteEffects: async (clipId: string) => {
      const { copiedEffects, project, actionExecutor } = get();
      if (copiedEffects.length === 0) {
        return {
          success: false,
          error: {
            code: "INVALID_PARAMS" as const,
            message: "No effects in clipboard",
          },
        };
      }

      const results: ActionResult[] = [];
      for (const effect of copiedEffects) {
        const action: Action = {
          type: "effect/add",
          id: uuidv4(),
          timestamp: Date.now(),
          params: {
            clipId,
            effectType: effect.type,
            params: effect.params,
          },
        };
        const result = await actionExecutor.execute(action, project);
        results.push(result);
      }

      set({ project: { ...project } });
      return (
        results[0] || {
          success: false,
          error: { code: "UNKNOWN" as const, message: "No results" },
        }
      );
    },
  };
}
