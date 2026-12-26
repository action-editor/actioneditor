import type { Keyframe, Timeline } from "../types/timeline";
import type { Transform3D } from "../types/transform-3d";
import { AnimationEngine } from "../video/animation-engine";
import {
  DEFAULT_OBJECT_TRANSFORM_3D,
  DEFAULT_SCENE_CAMERA,
  DEFAULT_SCENE_LIGHTS,
  DEFAULT_SCENE_VIEWPORT,
  GAIT_SPEED,
  type Object3DClip,
  type ObjectAction,
  type SceneCamera,
  type SceneClip,
  type SceneLights,
  type SceneVisemeKeyframe,
  type SpeechTurn,
} from "./types";

function isActiveAt(clip: { startTime: number; duration: number }, time: number): boolean {
  return time >= clip.startTime && time < clip.startTime + clip.duration;
}

/** `a.b.c` → nested value, used to read a keyframe target off a clip. */
function readPath(root: unknown, path: string): unknown {
  let cursor: unknown = root;
  for (const key of path.split(".")) {
    if (cursor === null || typeof cursor !== "object") return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}

/** Writes into a clone rather than the source, so keyframes never mutate state. */
function writePath(root: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split(".");
  let cursor: Record<string, unknown> = root;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i];
    const next = cursor[key];
    // Clone as we descend: the caller's object graph is shared with the store.
    cursor[key] =
      next !== null && typeof next === "object"
        ? { ...(next as Record<string, unknown>) }
        : {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[keys[keys.length - 1]] = value;
}

/**
 * Data side of the 3D scene feature: clip storage, time queries and keyframe
 * evaluation. Deliberately free of Three.js — WebGL lives in the UI package so
 * `@actioneditor/core` stays usable in a worker and in headless export.
 */
export class SceneEngine {
  private animationEngine: AnimationEngine;
  private sceneClips: Map<string, SceneClip> = new Map();
  private objectClips: Map<string, Object3DClip> = new Map();
  private changeListeners: Set<() => void> = new Set();

  constructor(animationEngine?: AnimationEngine) {
    this.animationEngine = animationEngine || new AnimationEngine();
  }

  /**
   * Announce every mutation, so undo does not depend on each call site
   * remembering to snapshot. Returns an unsubscribe.
   */
  onStateChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChange(): void {
    for (const listener of this.changeListeners) listener();
  }

  // ── Scene CRUD ────────────────────────────────────────────────────────

  createSceneClip(params: {
    trackId: string;
    startTime?: number;
    duration?: number;
    name?: string;
    viewport?: SceneClip["viewport"];
    camera?: Partial<SceneCamera>;
    background?: SceneClip["background"];
    lights?: SceneClip["lights"];
    id?: string;
  }): SceneClip {
    const clip: SceneClip = {
      id: params.id ?? `scene-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      trackId: params.trackId,
      startTime: params.startTime ?? 0,
      duration: params.duration ?? 10,
      name: params.name,
      viewport: params.viewport ?? DEFAULT_SCENE_VIEWPORT,
      camera: { ...DEFAULT_SCENE_CAMERA, ...params.camera },
      background: params.background ?? "transparent",
      lights: params.lights ?? DEFAULT_SCENE_LIGHTS,
      keyframes: [],
    };
    this.sceneClips.set(clip.id, clip);
    this.notifyChange();
    return clip;
  }

  addSceneClip(clip: SceneClip): void {
    this.sceneClips.set(clip.id, clip);
    this.notifyChange();
  }

  getSceneClip(id: string): SceneClip | undefined {
    return this.sceneClips.get(id);
  }

  getAllSceneClips(): SceneClip[] {
    return Array.from(this.sceneClips.values());
  }

  getSceneClipsForTrack(trackId: string): SceneClip[] {
    return this.getAllSceneClips().filter((c) => c.trackId === trackId);
  }

  updateSceneClip(id: string, updates: Partial<Omit<SceneClip, "id">>): SceneClip | undefined {
    const existing = this.sceneClips.get(id);
    if (!existing) return undefined;
    const next = { ...existing, ...updates };
    this.sceneClips.set(id, next);
    this.notifyChange();
    return next;
  }

  /**
   * Removes a scene and rehomes its objects onto another scene when one exists.
   * Otherwise the objects keep a dangling `sceneId` and stop rendering, which
   * the inspector surfaces as "pick a scene" rather than deleting the user's work.
   */
  removeSceneClip(id: string): void {
    if (!this.sceneClips.delete(id)) return;
    const fallback = this.getAllSceneClips()[0];
    for (const object of this.getObjectsForScene(id)) {
      this.objectClips.set(object.id, { ...object, sceneId: fallback?.id ?? "" });
    }
    this.notifyChange();
  }

  // ── Object CRUD ───────────────────────────────────────────────────────

  createObjectClip(params: {
    trackId: string;
    sceneId: string;
    source: Object3DClip["source"];
    startTime?: number;
    duration?: number;
    name?: string;
    transform?: Partial<Transform3D>;
    id?: string;
    lookAt?: Object3DClip["lookAt"];
    attachTo?: Object3DClip["attachTo"];
  }): Object3DClip {
    const clip: Object3DClip = {
      id: params.id ?? `obj3d-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      trackId: params.trackId,
      sceneId: params.sceneId,
      startTime: params.startTime ?? 0,
      duration: params.duration ?? 10,
      name: params.name,
      source: params.source,
      transform: { ...DEFAULT_OBJECT_TRANSFORM_3D, ...params.transform },
      keyframes: [],
      ...(params.source.kind !== "primitive" ? { facesFront: true as const } : {}),
      ...(params.lookAt !== undefined ? { lookAt: params.lookAt } : {}),
      ...(params.attachTo !== undefined ? { attachTo: params.attachTo } : {}),
    };
    this.objectClips.set(clip.id, clip);
    this.notifyChange();
    return clip;
  }

  addObjectClip(clip: Object3DClip): void {
    this.objectClips.set(clip.id, clip);
    this.notifyChange();
  }

  getObjectClip(id: string): Object3DClip | undefined {
    return this.objectClips.get(id);
  }

  getAllObjectClips(): Object3DClip[] {
    return Array.from(this.objectClips.values());
  }

  getObjectClipsForTrack(trackId: string): Object3DClip[] {
    return this.getAllObjectClips().filter((c) => c.trackId === trackId);
  }

  getObjectsForScene(sceneId: string): Object3DClip[] {
    return this.getAllObjectClips().filter((c) => c.sceneId === sceneId);
  }

  updateObjectClip(
    id: string,
    updates: Partial<Omit<Object3DClip, "id">>,
  ): Object3DClip | undefined {
    const existing = this.objectClips.get(id);
    if (!existing) return undefined;
    const next = { ...existing, ...updates };
    this.objectClips.set(id, next);
    this.notifyChange();
    return next;
  }

  removeObjectClip(id: string): void {
    this.objectClips.delete(id);
    this.notifyChange();
  }

  // ── Time queries ──────────────────────────────────────────────────────

  /**
   * Scenes visible at `time`, in z-order (bottom track first) so the caller can
   * composite them in the same pass as every other layer. Hidden tracks and
   * tracks that are not `scene3d` are skipped.
   */
  getActiveScenes(timeline: Pick<Timeline, "tracks">, time: number): SceneClip[] {
    const trackOrder = new Map<string, number>();
    timeline.tracks.forEach((track, index) => {
      if (track.type === "scene3d" && !track.hidden) trackOrder.set(track.id, index);
    });
    return this.getAllSceneClips()
      .filter((clip) => trackOrder.has(clip.trackId) && isActiveAt(clip, time))
      .sort(
        (a, b) =>
          (trackOrder.get(b.trackId) ?? 0) - (trackOrder.get(a.trackId) ?? 0),
      );
  }

  /**
   * Objects that exist in `sceneId` at `time`. An object on a hidden track is
   * dropped; so is one whose parent scene is not active, which is enforced by
   * the caller only asking about active scenes.
   */
  getActiveObjectsForScene(
    timeline: Timeline,
    sceneId: string,
    time: number,
  ): Object3DClip[] {
    const visibleTrackIds = new Set(
      timeline.tracks.filter((t) => t.type === "object3d" && !t.hidden).map((t) => t.id),
    );
    return this.getObjectsForScene(sceneId)
      .filter((clip) => visibleTrackIds.has(clip.trackId) && isActiveAt(clip, time))
      .sort((a, b) => a.startTime - b.startTime);
  }

  // ── Keyframe evaluation ───────────────────────────────────────────────

  /**
   * The object's transform at `time`, with any keyframed channels applied.
   * Keyframe times are timeline seconds (not clip-local), matching how the
   * inspector and `editor_set_keyframes` present them.
   */
  getObjectTransformAtTime(clip: Object3DClip, time: number): Transform3D {
    if (!clip.keyframes || clip.keyframes.length === 0) return clip.transform;

    const result = { transform: { ...clip.transform } } as Record<string, unknown>;
    const byProperty = new Map<string, typeof clip.keyframes>();
    for (const keyframe of clip.keyframes) {
      const bucket = byProperty.get(keyframe.property);
      if (bucket) bucket.push(keyframe);
      else byProperty.set(keyframe.property, [keyframe]);
    }

    for (const [property, keyframes] of byProperty) {
      const { value } = this.animationEngine.getValueAtTime(keyframes, time);
      if (value === undefined) continue;
      // Ignore paths that do not exist on the clip rather than inventing fields.
      if (readPath(result, property) === undefined) continue;
      writePath(result, property, value);
    }

    return result.transform as Transform3D;
  }

  /**
   * Keys one channel of an object's transform at `time`. `property` is the
   * dotted path as stored (`transform.position.x`), and omitting `value` keys
   * whatever the channel evaluates to right now — the "stopwatch" gesture,
   * where the first key freezes the current pose before you move on and change it.
   */
  setObjectKeyframe(
    clipId: string,
    property: string,
    time: number,
    value?: unknown,
    easing: Keyframe["easing"] = "ease-in-out",
  ): Object3DClip | undefined {
    const clip = this.objectClips.get(clipId);
    if (!clip) return undefined;

    const resolved =
      value !== undefined
        ? value
        : readPath({ transform: this.getObjectTransformAtTime(clip, time) }, property);
    if (resolved === undefined) return clip;

    const keyframe: Keyframe = {
      id: `kf-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      time,
      property,
      value: resolved,
      easing,
    };
    return this.updateObjectClip(clipId, {
      keyframes: this.animationEngine.addKeyframe([...(clip.keyframes ?? [])], keyframe),
    });
  }

  removeObjectKeyframe(clipId: string, keyframeId: string): Object3DClip | undefined {
    const clip = this.objectClips.get(clipId);
    if (!clip?.keyframes) return clip;
    return this.updateObjectClip(clipId, {
      keyframes: this.animationEngine.removeKeyframe([...clip.keyframes], keyframeId),
    });
  }

  /** Same stopwatch gesture for `camera.*` channels on a scene. */
  setSceneKeyframe(
    clipId: string,
    property: string,
    time: number,
    value?: unknown,
    easing: Keyframe["easing"] = "ease-in-out",
  ): SceneClip | undefined {
    const clip = this.sceneClips.get(clipId);
    if (!clip) return undefined;

    const resolved =
      value !== undefined
        ? value
        : readPath(
            {
              camera: this.getSceneCameraAtTime(clip, time),
              lights: this.getSceneLightsAtTime(clip, time),
            },
            property,
          );
    if (resolved === undefined) return clip;

    const keyframe: Keyframe = {
      id: `kf-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      time,
      property,
      value: resolved,
      easing,
    };
    return this.updateSceneClip(clipId, {
      keyframes: this.animationEngine.addKeyframe([...(clip.keyframes ?? [])], keyframe),
    });
  }

  removeSceneKeyframe(clipId: string, keyframeId: string): SceneClip | undefined {
    const clip = this.sceneClips.get(clipId);
    if (!clip?.keyframes) return clip;
    return this.updateSceneClip(clipId, {
      keyframes: this.animationEngine.removeKeyframe([...clip.keyframes], keyframeId),
    });
  }

  /** Camera at `time`, with `camera.*` keyframes applied. */
  getSceneCameraAtTime(clip: SceneClip, time: number): SceneCamera {
    return this.evaluateSceneKeyframes(clip, time).camera;
  }

  /**
   * Lights at `time`, with `lights.*` keyframes applied — so a scene can go
   * from dawn to dusk, or a lamp can come up, over the course of a shot.
   */
  getSceneLightsAtTime(clip: SceneClip, time: number): SceneLights {
    return this.evaluateSceneKeyframes(clip, time).lights;
  }

  /**
   * Camera and lights share one keyframe list on the clip, so they are
   * evaluated together and told apart by the root of the property path.
   */
  private evaluateSceneKeyframes(
    clip: SceneClip,
    time: number,
  ): { camera: SceneCamera; lights: SceneLights } {
    if (!clip.keyframes || clip.keyframes.length === 0) {
      return { camera: clip.camera, lights: clip.lights };
    }

    const result = {
      camera: { ...clip.camera },
      lights: {
        ...clip.lights,
        directional: { ...clip.lights.directional },
      },
    } as Record<string, unknown>;

    const byProperty = new Map<string, typeof clip.keyframes>();
    for (const keyframe of clip.keyframes) {
      const bucket = byProperty.get(keyframe.property);
      if (bucket) bucket.push(keyframe);
      else byProperty.set(keyframe.property, [keyframe]);
    }

    for (const [property, keyframes] of byProperty) {
      const { value } = this.animationEngine.getValueAtTime(keyframes, time);
      if (value === undefined) continue;
      if (readPath(result, property) === undefined) continue;
      writePath(result, property, value);
    }

    return result as unknown as { camera: SceneCamera; lights: SceneLights };
  }

  // ── Speech ────────────────────────────────────────────────────────────

  /**
   * The speech turn covering `time`, if any. Presence in the scene is the
   * clip's own range, so a character with no active turn is listening and
   * should hold a closed mouth rather than disappear.
   */
  getActiveSpeechTurn(clip: Object3DClip, time: number): SpeechTurn | null {
    if (clip.source.kind !== "avatar" || !clip.source.speech) return null;
    for (const turn of clip.source.speech) {
      if (time >= turn.start && time < turn.start + turn.duration) return turn;
    }
    return null;
  }

  /**
   * Adds a line to a character already in the scene, and extends the clip if
   * the line runs past its end.
   *
   * A conversation is several turns on the same character, not several
   * characters: each one only moves its own mouth, and the gaps between them
   * are when that person is listening.
   */
  addSpeechTurn(clipId: string, turn: SpeechTurn): Object3DClip | undefined {
    const clip = this.objectClips.get(clipId);
    if (!clip || clip.source.kind !== "avatar") return undefined;

    const speech = [...(clip.source.speech ?? []), turn].sort(
      (a, b) => a.start - b.start,
    );
    const speechEnd = turn.start + turn.duration;
    const clipEnd = clip.startTime + clip.duration;

    return this.updateObjectClip(clipId, {
      source: { ...clip.source, speech },
      // A character whose clip ends mid-sentence disappears while still
      // talking, which reads as a bug rather than as a timing choice.
      ...(speechEnd > clipEnd ? { duration: speechEnd - clip.startTime } : {}),
    });
  }

  /**
   * Queues a body animation on a rigged object, extending the clip when the
   * action would otherwise run past the character leaving the shot.
   */
  addObjectAction(
    clipId: string,
    action: ObjectAction,
  ): Object3DClip | undefined {
    const clip = this.objectClips.get(clipId);
    if (!clip) return undefined;

    const actions = [...(clip.actions ?? []), action].sort(
      (a, b) => a.start - b.start,
    );
    const end = action.start + (action.duration ?? 0);
    const clipEnd = clip.startTime + clip.duration;

    return this.updateObjectClip(clipId, {
      actions,
      ...(end > clipEnd ? { duration: end - clip.startTime } : {}),
    });
  }

  removeObjectAction(clipId: string, actionId: string): Object3DClip | undefined {
    const clip = this.objectClips.get(clipId);
    if (!clip?.actions) return undefined;
    return this.updateObjectClip(clipId, {
      actions: clip.actions.filter((action) => action.id !== actionId),
    });
  }

  /**
   * Straight-line ground travel for an in-place locomotion cycle. A walk clip
   * animates the legs and nothing else, so covering four metres is a matter of
   * moving the root at a plausible speed rather than of the animation itself.
   */
  static gaitDuration(action: string, distance: number): number {
    const speed = GAIT_SPEED[action] ?? GAIT_SPEED.walk;
    return distance / speed;
  }

  /**
   * Oculus viseme at `time`, resolved against the active turn's own clock.
   * `sil` (closed mouth) whenever nobody is speaking.
   */
  getVisemeAtTime(clip: Object3DClip, time: number): string {
    const turn = this.getActiveSpeechTurn(clip, time);
    if (!turn) return "sil";
    const local = time - turn.start;
    let current = "sil";
    for (const viseme of turn.visemes as SceneVisemeKeyframe[]) {
      if (local >= viseme.t && local < viseme.t + viseme.d) return viseme.v;
      if (viseme.t <= local) current = viseme.v;
    }
    return current;
  }

  // ── Persistence ───────────────────────────────────────────────────────

  loadSceneClips(clips: SceneClip[]): void {
    this.sceneClips.clear();
    for (const clip of clips) this.sceneClips.set(clip.id, clip);
    this.notifyChange();
  }

  loadObjectClips(clips: Object3DClip[]): void {
    this.objectClips.clear();
    for (const clip of clips) this.objectClips.set(clip.id, clip);
    this.notifyChange();
  }

  clear(): void {
    this.sceneClips.clear();
    this.objectClips.clear();
    this.notifyChange();
  }
}

export const sceneEngine = new SceneEngine();
