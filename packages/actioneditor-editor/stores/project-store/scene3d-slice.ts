/**
 * 3D scene and object tracks, their clips, keyframes and actions.
 * A slice of the project store (../project-store.ts).
 */
import { sceneEngine, contentRowInsertIndex } from "@actioneditor/core";
import type { Object3DClip } from "@actioneditor/core";
import type { ProjectState, ProjectStoreContext } from "./state";
import { beginPropertySnapshot, commitPendingClipHistory } from "./clip-history";

export function createScene3dSlice({ set, get }: ProjectStoreContext): Pick<
  ProjectState,
  | "addScene3DTrack"
  | "addObject3DTrack"
  | "addObject3DClipFromMedia"
  | "createSceneClip"
  | "createObject3DClip"
  | "updateSceneClip"
  | "updateObject3DClip"
  | "deleteSceneClip"
  | "deleteObject3DClip"
  | "setScene3DKeyframe"
  | "removeScene3DKeyframe"
  | "addObject3DAction"
  | "removeObject3DAction"
> {
  return {
    // 3D scene actions

    addScene3DTrack: async (position?: number) => {
      const before = new Set(get().project.timeline.tracks.map((t) => t.id));
      const result = await get().addTrack("scene3d", position);
      if (!result.success) return null;

      // The new row by id: with a position it is not the last one, and the
      // last empty scene row could be an older one.
      const { project } = get();
      const track = project.timeline.tracks.find((t) => !before.has(t.id));
      if (!track) return null;

      return get().createSceneClip(track.id, {
        duration: Math.max(1, project.timeline.duration || 10),
        name: track.name,
      });
    },
    addObject3DTrack: async () => {
      const scenes = sceneEngine.getAllSceneClips();
      const result = await get().addTrack("object3d");
      if (!result.success) return null;

      const { project } = get();
      const track = [...project.timeline.tracks]
        .reverse()
        .find(
          (t) =>
            t.type === "object3d" &&
            sceneEngine.getObjectClipsForTrack(t.id).length === 0,
        );
      if (!track) return null;

      const scene = scenes.length === 1 ? scenes[0] : undefined;
      return get().createObject3DClip(
        track.id,
        scene?.id ?? "",
        { kind: "primitive", primitive: "box", color: "#4f9cf9" },
        {
          startTime: scene?.startTime ?? 0,
          duration: scene?.duration ?? Math.max(1, project.timeline.duration || 10),
          name: track.name,
        },
      );
    },
    addObject3DClipFromMedia: async (mediaId, name, startTime) => {
      // `.vrm` carries a humanoid rig and mouth shapes, so it goes in as an
      // avatar — that is what makes it lip-syncable rather than scenery.
      const source: Object3DClip["source"] = /\.vrm$/i.test(name)
        ? { kind: "avatar", mediaId }
        : { kind: "glb", mediaId };

      let scene = sceneEngine.getAllSceneClips()[0];
      if (!scene) {
        // In front of the footage, or the model is hidden behind it: a new
        // scene is transparent but for its objects.
        const created = await get().addScene3DTrack(
          contentRowInsertIndex(get().project.timeline.tracks, "scene3d"),
        );
        if (!created) return null;
        scene = created;
      }

      const result = await get().addTrack("object3d");
      if (!result.success) return null;

      const track = [...get().project.timeline.tracks]
        .reverse()
        .find(
          (t) =>
            t.type === "object3d" &&
            sceneEngine.getObjectClipsForTrack(t.id).length === 0,
        );
      if (!track) return null;

      // A drop at a time: the object starts there, and the scene, which
      // draws nothing but its objects, widens to hold at least five seconds
      // of it (timeline/timeline-drops.ts).
      let start = scene.startTime;
      let end = scene.startTime + scene.duration;
      if (startTime !== undefined) {
        start = Math.max(0, startTime);
        const sceneStart = Math.min(scene.startTime, start);
        const sceneEnd = Math.max(end, start + 5);
        if (sceneStart !== scene.startTime || sceneEnd !== end) {
          get().updateSceneClip(scene.id, { startTime: sceneStart, duration: sceneEnd - sceneStart });
        }
        end = sceneEnd;
      }

      return get().createObject3DClip(
        track.id,
        scene.id,
        source,
        {
          startTime: start,
          duration: end - start,
          name: name.replace(/\.(glb|gltf|vrm)$/i, ""),
        },
      );
    },
    createSceneClip: (trackId, params) => {
      const { project } = get();
      if (!project.timeline.tracks.some((t) => t.id === trackId)) {
        console.error(`[project-store] Track ${trackId} not found`);
        return null;
      }
      const clip = sceneEngine.createSceneClip({ trackId, ...params });
      set({ project: { ...project, modifiedAt: Date.now() } });
      return clip;
    },
    createObject3DClip: (trackId, sceneId, source, params) => {
      const { project } = get();
      if (!project.timeline.tracks.some((t) => t.id === trackId)) {
        console.error(`[project-store] Track ${trackId} not found`);
        return null;
      }
      const clip = sceneEngine.createObjectClip({
        trackId,
        sceneId,
        source,
        ...params,
      });
      set({ project: { ...project, modifiedAt: Date.now() } });
      return clip;
    },
    updateSceneClip: (clipId, updates) => {
      const updated = sceneEngine.updateSceneClip(clipId, updates);
      if (!updated) return null;
      set({ project: { ...get().project, modifiedAt: Date.now() } });
      return updated;
    },
    updateObject3DClip: (clipId, updates) => {
      const updated = sceneEngine.updateObjectClip(clipId, updates);
      if (!updated) return null;
      set({ project: { ...get().project, modifiedAt: Date.now() } });
      return updated;
    },
    deleteSceneClip: (clipId) => {
      if (!sceneEngine.getSceneClip(clipId)) return false;
      commitPendingClipHistory();
      sceneEngine.removeSceneClip(clipId);
      set({ project: { ...get().project, modifiedAt: Date.now() } });
      return true;
    },
    deleteObject3DClip: (clipId) => {
      if (!sceneEngine.getObjectClip(clipId)) return false;
      commitPendingClipHistory();
      sceneEngine.removeObjectClip(clipId);
      set({ project: { ...get().project, modifiedAt: Date.now() } });
      return true;
    },
    /**
     * One entry point for both kinds of 3D clip: `transform.*` paths land on
     * an object, `camera.*` paths on the scene, so callers (inspector, MCP)
     * pass a dotted property and a time without caring which map holds it.
     */
    setScene3DKeyframe: (clipId, property, time, value) => {
      beginPropertySnapshot(clipId);
      const updated = sceneEngine.getObjectClip(clipId)
        ? sceneEngine.setObjectKeyframe(clipId, property, time, value)
        : sceneEngine.setSceneKeyframe(clipId, property, time, value);
      if (!updated) return false;
      set({ project: { ...get().project, modifiedAt: Date.now() } });
      return true;
    },
    removeScene3DKeyframe: (clipId, keyframeId) => {
      beginPropertySnapshot(clipId);
      const updated = sceneEngine.getObjectClip(clipId)
        ? sceneEngine.removeObjectKeyframe(clipId, keyframeId)
        : sceneEngine.removeSceneKeyframe(clipId, keyframeId);
      if (!updated) return false;
      set({ project: { ...get().project, modifiedAt: Date.now() } });
      return true;
    },
    addObject3DAction: (clipId, action) => {
      beginPropertySnapshot(clipId);
      const updated = sceneEngine.addObjectAction(clipId, action);
      if (!updated) return null;
      set({ project: { ...get().project, modifiedAt: Date.now() } });
      return updated;
    },
    removeObject3DAction: (clipId, actionId) => {
      beginPropertySnapshot(clipId);
      if (!sceneEngine.removeObjectAction(clipId, actionId)) return false;
      set({ project: { ...get().project, modifiedAt: Date.now() } });
      return true;
    },
  };
}
