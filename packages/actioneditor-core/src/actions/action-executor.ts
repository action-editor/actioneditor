import type {
  Action,
  ActionResult,
  TimelineAction,
  TrackAction,
  ClipAction,
  EffectAction,
  TransformAction,
  KeyframeAction,
  TransitionAction,
  AudioAction,
  SubtitleAction,
  MediaAction,
  ProjectAction,
} from "../types/actions";
import type {
  Project,
  Track,
  Clip,
  Effect,
  Keyframe,
  EasingType,
  Transition,
  Subtitle,
  SubtitleStyle,
  MediaItem,
  TransitionId,
} from "../types";
import type {
  MutableTimeline,
  MutableTrack,
  MutableClip,
} from "../utils/immutable-updates";
import { LAST_ADDED } from "../types/actions";
import { trackTypeDef } from "../types/track-types";
import { readClipSpeed } from "../audio/clip-audio-params";
import { ActionValidator } from "./action-validator";
import { ActionHistory } from "./action-history";
import { InverseActionGenerator } from "./inverse-action-generator";

/**
 * A clip id that stays unique inside one millisecond.
 *
 * `clip-${Date.now()}` was fine while clips were added by hand, and wrong the
 * moment anything adds several in a loop — a compound materialize, a bulk
 * import — because two clips in the same tick got the same id and every later
 * lookup found whichever came first.
 */
let clipIdCounter = 0;
function nextClipId(): string {
  clipIdCounter = (clipIdCounter + 1) % 1_000_000;
  return `clip-${Date.now()}-${clipIdCounter}`;
}

/** Same counter, so two adds in one millisecond still get distinct ids. */
function nextId(prefix: string): string {
  clipIdCounter = (clipIdCounter + 1) % 1_000_000;
  return `${prefix}-${Date.now()}-${clipIdCounter}`;
}

/** Clips closer than this are touching. */
const SLIDE_TOUCH_SEC = 1e-3;

/**
 * How far a slide may go, and which neighbours follow it. A neighbour moves
 * only when it touches the clip; across a gap the clip moves into the gap and
 * stops at the neighbour. A touching neighbour keeps at least one frame, its
 * head never starts before its media does, and its tail never runs past the
 * end of its media when that is known.
 */
export function slideBounds(
  project: Project,
  moved: Clip,
  prev: Clip | null,
  next: Clip | null,
  delta: number,
): { delta: number; prevId?: string; nextId?: string } {
  const fps = project.settings?.frameRate;
  const minLength = fps && fps > 0 ? 1 / fps : 1 / 30;
  const movedEnd = moved.startTime + moved.duration;
  let lo = -moved.startTime;
  let hi = Number.POSITIVE_INFINITY;
  let prevId: string | undefined;
  let nextId: string | undefined;
  if (prev && prev.id !== moved.id) {
    const prevEnd = prev.startTime + prev.duration;
    if (Math.abs(prevEnd - moved.startTime) <= SLIDE_TOUCH_SEC) {
      prevId = prev.id;
      lo = Math.max(lo, minLength - prev.duration);
      const media = project.mediaLibrary.items.find((m) => m.id === prev.mediaId);
      const length = media && media.type !== "image" ? media.metadata?.duration : undefined;
      if (typeof length === "number" && Number.isFinite(length) && length > 0) {
        hi = Math.min(hi, Math.max(0, length - prev.outPoint));
      }
    } else if (prevEnd <= moved.startTime) {
      lo = Math.max(lo, prevEnd - moved.startTime);
    }
  }
  if (next && next.id !== moved.id) {
    if (Math.abs(next.startTime - movedEnd) <= SLIDE_TOUCH_SEC) {
      nextId = next.id;
      hi = Math.min(hi, next.duration - minLength);
      lo = Math.max(lo, -next.inPoint);
    } else if (next.startTime >= movedEnd) {
      hi = Math.min(hi, next.startTime - movedEnd);
    }
  }
  const requested = Number.isFinite(delta) ? delta : 0;
  const clamped = lo > hi ? 0 : Math.min(hi, Math.max(lo, requested));
  return { delta: clamped, prevId, nextId };
}

export class ActionExecutor {
  private validator: ActionValidator;
  private history: ActionHistory;
  private inverseGenerator: InverseActionGenerator;
  private lastAddedIds: Map<string, string> = new Map();
  /**
   * The track id each `track/add` created, keyed by the action object the
   * history holds on to.
   *
   * Redo re-applies the same action, and minting a fresh `track-${Date.now()}`
   * each time meant the track came back under an id nothing referenced: the
   * clips recorded against it — including the shapes and titles kept in the
   * parallel clip history — pointed at a track that no longer existed, and the
   * old empty one was left on the timeline.
   */
  private trackIdsByAction: WeakMap<object, string> = new WeakMap();
  /**
   * The id each `clip/add` gave its clip, for the same reason. A redo that
   * minted a new id brought the clip back under a name none of the edits
   * recorded after the add could find, so its length, fades and placement did
   * not come back with it.
   */
  private clipIdsByAction: WeakMap<object, string> = new WeakMap();
  /**
   * The id every other add gave what it made: an effect, a transition, a
   * caption. For the same reason, and so that undoing several adds of one group
   * removes each of them: read when the group is undone, "the last added" was
   * the newest one every time, and the others stayed on the clip.
   */
  private addedIdsByAction: WeakMap<object, string> = new WeakMap();

  constructor(history?: ActionHistory) {
    this.validator = new ActionValidator();
    this.history = history || new ActionHistory();
    this.inverseGenerator = new InverseActionGenerator();
  }

  async execute(action: Action, project: Project): Promise<ActionResult> {
    const validationResult = this.validator.validate(action, project);

    if (!validationResult.valid) {
      console.warn("[ActionExecutor] Validation failed for", action.type, ":", validationResult.errors);
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: validationResult.errors.map((e) => e.message).join("; "),
          details: { errors: validationResult.errors },
        },
      };
    }
    let inverseAction: Action | null = null;
    try {
      // Use structured clone to avoid JSON.stringify failures with Blobs/Files
      const projectSnapshot = this.safeCloneProject(project);
      inverseAction = this.inverseGenerator.generate(
        action,
        projectSnapshot,
      );
    } catch (snapshotError) {
      console.warn("[ActionExecutor] Snapshot/inverse generation failed (non-fatal):", snapshotError);
      // Continue without inverse — the action can still be applied, just won't be undoable
    }
    try {
      await this.applyAction(action as TimelineAction, project);
      this.history.push(
        action,
        this.pinAdded(action, this.pinAddedClip(action, this.pinAddedTrack(action, inverseAction))),
      );
      console.log("[ActionExecutor] Action applied & pushed to history:", action.type, "| History size:", this.history.getUndoStackSize());

      return {
        success: true,
        actionId: action.id,
      };
    } catch (error) {
      console.error("[ActionExecutor] applyAction threw:", action.type, error);
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message:
            error instanceof Error ? error.message : "Unknown error occurred",
        },
      };
    }
  }

  /**
   * Safe clone that handles non-serializable fields (Blob, File, FileHandle).
   * Falls back to a shallow structure if structuredClone isn't available.
   */
  private safeCloneProject(project: Project): Project {
    try {
      // Strip non-cloneable fields before cloning
      const strippable = project.mediaLibrary.items.map((item) => ({
        ...item,
        blob: undefined,
        fileHandle: undefined,
      }));
      const cleanProject = {
        ...project,
        mediaLibrary: { ...project.mediaLibrary, items: strippable },
      };
      return JSON.parse(JSON.stringify(cleanProject));
    } catch {
      // Last resort: return the project as-is (inverse generation may be imperfect)
      return project;
    }
  }

  /**
   * Record an edit the caller has already applied, so it undoes like any other.
   *
   * Some mutations cannot be re-derived inside {@link applyAction} without
   * changing them. A video effect is the clearest case: the preview bridge mints
   * the id and merges the effect type's default params, so letting the executor
   * build its own effect would put a different one on the clip than the one
   * preview is rendering. The caller applies the mutation and hands over the
   * action plus the project as it stood beforehand; history gets the same entry
   * and the same inverse it would have gotten from {@link execute}.
   *
   * `addedId` is the id of a newly created thing: the generated inverse is
   * pointed at it ({@link pinAdded}), in place of its `__LAST_ADDED__` marker.
   */
  recordApplied(action: Action, projectBefore: Project, addedId?: string): void {
    let inverseAction: Action | null = null;
    try {
      inverseAction = this.inverseGenerator.generate(
        action,
        this.safeCloneProject(projectBefore),
      );
    } catch (error) {
      console.warn(
        "[ActionExecutor] Inverse generation failed for recorded action:",
        action.type,
        error,
      );
    }
    if (addedId) {
      this.lastAddedIds.set(action.type.split("/")[0], addedId);
      this.addedIdsByAction.set(action, addedId);
    }
    this.history.push(action, this.pinAdded(action, inverseAction));
  }

  async executeMany(
    actions: Action[],
    project: Project,
  ): Promise<ActionResult[]> {
    const results: ActionResult[] = [];

    for (const action of actions) {
      const result = await this.execute(action, project);
      results.push(result);
      if (!result.success) {
        break;
      }
    }

    return results;
  }

  /** `after`: how far back the group is undone; see {@link ActionHistory.undoGroup}. */
  async undo(project: Project, after?: number): Promise<ActionResult> {
    if (!this.history.canUndo()) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: "Nothing to undo",
        },
      };
    }

    const inverseActions = this.history.undoGroup(after);
    if (inverseActions.length === 0) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: "No inverse action available",
        },
      };
    }

    try {
      for (const inverseAction of inverseActions) {
        const resolvedAction = this.resolveSpecialMarkers(inverseAction);
        await this.applyAction(resolvedAction as TimelineAction, project);
      }
      return { success: true, actionId: inverseActions[0].id };
    } catch (error) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: error instanceof Error ? error.message : "Undo failed",
        },
      };
    }
  }

  /** `before`: how far the group is redone; see {@link ActionHistory.redoGroup}. */
  async redo(project: Project, before?: number): Promise<ActionResult> {
    if (!this.history.canRedo()) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: "Nothing to redo",
        },
      };
    }

    const actions = this.history.redoGroup(before);
    if (actions.length === 0) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: "No action to redo",
        },
      };
    }

    try {
      for (const action of actions) {
        await this.applyAction(action as TimelineAction, project);
      }
      return { success: true, actionId: actions[0].id };
    } catch (error) {
      return {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: error instanceof Error ? error.message : "Redo failed",
        },
      };
    }
  }

  getHistory(): ActionHistory {
    return this.history;
  }

  /**
   * Point a `track/add` inverse at the track that action made. The marker means
   * "the last track added" when the undo runs, so with two adds in one group, or
   * any add after this one, the undo removed the newer track, twice over in a
   * group, and this one stayed on the timeline. A redo keeps the id
   * ({@link trackIdsByAction}), so the pinned inverse stays right.
   */
  private pinAddedTrack(action: Action, inverse: Action | null): Action | null {
    if (!inverse || action.type !== "track/add") return inverse;
    const trackId = this.trackIdsByAction.get(action);
    if (!trackId) return inverse;
    return { ...inverse, params: { ...inverse.params, trackId } } as Action;
  }

  /**
   * Point a `clip/add` inverse at the clip that action made, as
   * {@link pinAddedTrack} does for tracks. With several adds in one group the
   * marker meant the newest clip every time, so one undo removed that clip
   * once and left the others on their track.
   */
  private pinAddedClip(action: Action, inverse: Action | null): Action | null {
    if (!inverse || action.type !== "clip/add") return inverse;
    const clipId = this.clipIdsByAction.get(action);
    if (!clipId) return inverse;
    return { ...inverse, params: { ...inverse.params, clipId } } as Action;
  }

  /**
   * Point any other add's inverse at the very thing that add made, as
   * {@link pinAddedTrack} and {@link pinAddedClip} do for theirs.
   */
  private pinAdded(action: Action, inverse: Action | null): Action | null {
    const id = inverse ? this.addedIdsByAction.get(action) : undefined;
    if (!inverse || !id) return inverse;
    const params = Object.fromEntries(
      Object.entries(inverse.params).map(([key, value]) => [key, value === LAST_ADDED ? id : value]),
    );
    return { ...inverse, params } as Action;
  }

  private resolveSpecialMarkers(action: Action): Action {
    const params = { ...action.params } as Record<string, unknown>;

    for (const [key, value] of Object.entries(params)) {
      if (typeof value !== "string" || !value.startsWith("__LAST_")) continue;
      const domain = action.type.split("/")[0];
      const lastId =
        value === LAST_ADDED ? this.lastAddedIds.get(domain) : undefined;
      if (!lastId) {
        // Leaving the marker in place would apply the action against an id that
        // matches nothing, and the undo would report success having changed nothing.
        throw new Error(
          `Cannot resolve ${value} for ${action.type}: no ${domain} recorded as last added`,
        );
      }
      params[key] = lastId;
    }

    return { ...action, params };
  }

  private async applyAction(
    action: TimelineAction,
    project: Project,
  ): Promise<void> {
    const type = action.type;

    if (type.startsWith("project/")) {
      this.applyProjectAction(action as ProjectAction, project);
    } else if (type.startsWith("media/")) {
      await this.applyMediaAction(action as MediaAction, project);
    } else if (type.startsWith("track/")) {
      this.applyTrackAction(action as TrackAction, project);
    } else if (type.startsWith("clip/")) {
      this.applyClipAction(action as ClipAction, project);
    } else if (type.startsWith("effect/")) {
      this.applyEffectAction(action as EffectAction, project);
    } else if (type.startsWith("transform/")) {
      this.applyTransformAction(action as TransformAction, project);
    } else if (type.startsWith("keyframe/")) {
      this.applyKeyframeAction(action as KeyframeAction, project);
    } else if (type.startsWith("transition/")) {
      this.applyTransitionAction(action as TransitionAction, project);
    } else if (type.startsWith("audio/")) {
      this.applyAudioAction(action as AudioAction, project);
    } else if (type.startsWith("subtitle/")) {
      this.applySubtitleAction(action as SubtitleAction, project);
    }

    // Recompute timeline duration from clips after any action that may affect it
    this.recalculateTimelineDuration(project);
  }

  private recalculateTimelineDuration(project: Project): void {
    let maxEnd = 0;
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        const end = clip.startTime + clip.duration;
        if (end > maxEnd) maxEnd = end;
      }
    }
    (project.timeline as MutableTimeline).duration = maxEnd;
  }

  private applyProjectAction(action: ProjectAction, project: Project): void {
    switch (action.type) {
      case "project/rename":
        (project as any).name = action.params.name;
        (project as any).modifiedAt = Date.now();
        break;

      case "project/updateSettings":
        (project as any).settings = {
          ...project.settings,
          ...action.params,
        };
        (project as any).modifiedAt = Date.now();
        break;

      case "project/create":
        (project as any).name = action.params.name;
        (project as any).settings = action.params.settings;
        (project as any).modifiedAt = Date.now();
        break;
    }
  }

  private async applyMediaAction(
    action: MediaAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): Promise<void> {
    const mediaLibrary = project.mediaLibrary as any;

    switch (action.type) {
      case "media/import": {
        const params = action.params as { file?: File; mediaItem?: MediaItem };
        // A caller that already decoded the media hands over the finished item, so
        // that redoing an import puts back the same id, metadata and stored blob
        // rather than a fresh stub the timeline's clips no longer point at.
        const newMediaItem: MediaItem = params.mediaItem
          ? params.mediaItem
          : {
              id: `media-${Date.now()}`,
              name: params.file!.name,
              type: this.inferMediaType(params.file!),
              fileHandle: null,
              blob: params.file!,
              metadata: {
                duration: 0,
                width: 0,
                height: 0,
                frameRate: 0,
                codec: "",
                sampleRate: 0,
                channels: 0,
                fileSize: params.file!.size,
              },
              thumbnailUrl: null,
              waveformData: null,
            };
        if (mediaLibrary.items.some((item: MediaItem) => item.id === newMediaItem.id)) {
          break;
        }
        mediaLibrary.items = [...mediaLibrary.items, newMediaItem];
        this.lastAddedIds.set("media", newMediaItem.id);
        break;
      }

      case "media/delete": {
        const params = action.params as { mediaId: string };
        mediaLibrary.items = mediaLibrary.items.filter(
          (item: MediaItem) => item.id !== params.mediaId,
        );
        break;
      }

      case "media/rename": {
        const params = action.params as { mediaId: string; name: string };
        mediaLibrary.items = mediaLibrary.items.map((item: MediaItem) =>
          item.id === params.mediaId ? { ...item, name: params.name } : item,
        );
        break;
      }

      case "media/restore": {
        const params = action.params as { mediaItem: MediaItem };
        mediaLibrary.items = [...mediaLibrary.items, params.mediaItem];
        break;
      }
    }
  }

  private inferMediaType(file: File): "video" | "audio" | "image" {
    if (file.type.startsWith("video/")) return "video";
    if (file.type.startsWith("audio/")) return "audio";
    if (file.type.startsWith("image/")) return "image";
    return "video";
  }

  private applyTrackAction(
    action: TrackAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "track/add": {
        const params = action.params as {
          trackType: string;
          position?: number;
        };
        const trackDef = trackTypeDef(params.trackType);
        // The time alone collided: two adds in the same millisecond made the
        // same id, and the check below then dropped the second add without a
        // word. A redo still gets its first id back from trackIdsByAction.
        const trackId =
          this.trackIdsByAction.get(action) ??
          `track-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        if (timeline.tracks.some((t: MutableTrack) => t.id === trackId)) {
          this.lastAddedIds.set("track", trackId);
          break;
        }
        const trackCount =
          timeline.tracks.filter(
            (t: MutableTrack) => t.type === params.trackType,
          ).length + 1;
        const newTrack: MutableTrack = {
          id: trackId,
          type: params.trackType as Track["type"],
          // A project has exactly one background, so numbering it reads as if
          // there could be a second.
          name:
            trackDef?.singleton
              ? trackDef.defaultName
              : `${trackDef?.defaultName || params.trackType} ${trackCount}`,
          clips: [],
          transitions: [],
          locked: false,
          hidden: false,
          muted: false,
          solo: false,
        };

        const position =
          params.position !== undefined
            ? params.position
            : timeline.tracks.length;

        timeline.tracks = [
          ...timeline.tracks.slice(0, position),
          newTrack,
          ...timeline.tracks.slice(position),
        ];
        this.trackIdsByAction.set(action, newTrack.id);
        this.lastAddedIds.set("track", newTrack.id);
        break;
      }

      case "track/remove": {
        const params = action.params as { trackId: string };
        timeline.tracks = timeline.tracks.filter(
          (t: MutableTrack) => t.id !== params.trackId,
        );
        break;
      }

      case "track/restore": {
        const params = action.params as { track: Track; position: number };
        timeline.tracks = [
          ...timeline.tracks.slice(0, params.position),
          params.track,
          ...timeline.tracks.slice(params.position),
        ];
        break;
      }

      case "track/reorder": {
        const params = action.params as {
          trackId: string;
          newPosition: number;
        };
        const trackIndex = timeline.tracks.findIndex(
          (t: MutableTrack) => t.id === params.trackId,
        );
        if (trackIndex !== -1) {
          const [track] = timeline.tracks.splice(trackIndex, 1);
          timeline.tracks.splice(params.newPosition, 0, track);
        }
        break;
      }

      case "track/lock": {
        const params = action.params as { trackId: string; locked: boolean };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, locked: params.locked } : t,
        );
        break;
      }

      case "track/hide": {
        const params = action.params as { trackId: string; hidden: boolean };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, hidden: params.hidden } : t,
        );
        break;
      }

      case "track/mute": {
        const params = action.params as { trackId: string; muted: boolean };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, muted: params.muted } : t,
        );
        break;
      }

      case "track/solo": {
        const params = action.params as { trackId: string; solo: boolean };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, solo: params.solo } : t,
        );
        break;
      }

      case "track/rename": {
        const params = action.params as { trackId: string; name: string };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, name: params.name } : t,
        );
        break;
      }

      case "track/setVolume": {
        const params = action.params as { trackId: string; volume: number };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, volume: params.volume } : t,
        );
        break;
      }

      case "track/setPan": {
        const params = action.params as { trackId: string; pan: number };
        timeline.tracks = timeline.tracks.map((t: MutableTrack) =>
          t.id === params.trackId ? { ...t, pan: params.pan } : t,
        );
        break;
      }
    }
  }

  private applyClipAction(
    action: ClipAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "clip/add": {
        // The optional fields are what a duplicate carries over. They used to be
        // ignored, so a duplicated clip came back at the source's start, full
        // volume, with no effects, keyframes or placement.
        const params = action.params as {
          trackId: string;
          mediaId: string;
          startTime: number;
          duration?: number;
          inPoint?: number;
          outPoint?: number;
          volume?: number;
          effects?: Clip["effects"];
          keyframes?: Clip["keyframes"];
          transform?: Clip["transform"];
        };
        const track = timeline.tracks.find(
          (t: MutableTrack) => t.id === params.trackId,
        );
        // A redo gets the clip back under its first id. If a clip already has
        // it, adding another would put two clips under one id.
        const pinnedId = this.clipIdsByAction.get(action);
        if (
          pinnedId &&
          timeline.tracks.some((t: MutableTrack) =>
            t.clips.some((c: MutableClip) => c.id === pinnedId),
          )
        ) {
          this.lastAddedIds.set("clip", pinnedId);
          break;
        }
        if (track) {
          const mediaItem = project.mediaLibrary.items.find(
            (item) => item.id === params.mediaId,
          );
          // Use provided duration, or fall back to media duration (if > 0), or default to 5
          // Images and graphics have duration: 0, so we use the 5-second default for them
          const clipDuration =
            params.duration ??
            (mediaItem?.metadata.duration && mediaItem.metadata.duration > 0
              ? mediaItem.metadata.duration
              : 5);
          const newClip = {
            id: pinnedId ?? nextClipId(),
            mediaId: params.mediaId,
            trackId: params.trackId,
            startTime: params.startTime,
            duration: clipDuration,
            inPoint: params.inPoint ?? 0,
            outPoint: params.outPoint ?? (params.inPoint ?? 0) + clipDuration,
            effects: params.effects ? structuredClone(params.effects) : [],
            audioEffects: [],
            transform: params.transform
              ? structuredClone(params.transform)
              : {
                  position: { x: 0, y: 0 },
                  scale: { x: 1, y: 1 },
                  rotation: 0,
                  anchor: { x: 0.5, y: 0.5 },
                  opacity: 1,
                },
            volume: typeof params.volume === "number" ? params.volume : 1,
            keyframes: params.keyframes ? structuredClone(params.keyframes) : [],
          };
          track.clips = [...track.clips, newClip];
          this.clipIdsByAction.set(action, newClip.id);
          this.lastAddedIds.set("clip", newClip.id);
        }
        break;
      }

      case "clip/remove": {
        const params = action.params as { clipId: string };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.filter((c: MutableClip) => c.id !== params.clipId),
        }));
        break;
      }

      case "clip/restore": {
        const params = action.params as { clip: Clip };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) =>
          track.id === params.clip.trackId
            ? { ...track, clips: [...track.clips, params.clip] }
            : track,
        );
        break;
      }

      case "clip/move": {
        const params = action.params as {
          clipId: string;
          startTime: number;
          trackId?: string;
        };
        const clip = this.findClip(timeline, params.clipId);
        if (clip) {
          timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
            ...track,
            clips: track.clips.filter(
              (c: MutableClip) => c.id !== params.clipId,
            ),
          }));
          const targetTrackId = params.trackId || clip.trackId;
          timeline.tracks = timeline.tracks.map((track: MutableTrack) =>
            track.id === targetTrackId
              ? {
                  ...track,
                  clips: [
                    ...track.clips,
                    {
                      ...clip,
                      startTime: params.startTime,
                      trackId: targetTrackId,
                    },
                  ],
                }
              : track,
          );
        }
        break;
      }

      case "clip/trim": {
        const params = action.params as {
          clipId: string;
          inPoint?: number;
          outPoint?: number;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) => {
            if (clip.id === params.clipId) {
              // Derived from both resulting points, not from each param against the
              // clip's pre-trim value. Computing duration twice off the old clip
              // meant that when both points moved — which is exactly what undoing a
              // left-edge trim does — the second write used the stale inPoint and
              // left the clip the wrong length.
              const inPoint = params.inPoint ?? clip.inPoint;
              const outPoint = params.outPoint ?? clip.outPoint;
              return {
                ...clip,
                inPoint,
                outPoint,
                duration: outPoint - inPoint,
              };
            }
            return clip;
          }),
        }));
        break;
      }

      case "clip/split": {
        const params = action.params as { clipId: string; time: number };
        const clip = this.findClip(timeline, params.clipId);
        if (clip) {
          const splitTime = params.time;
          const splitOffset = splitTime - clip.startTime;
          // The length is seconds of the video, the in and out points are seconds
          // of the file: at 2x, the second before the cut plays two of them. A
          // reversed clip begins at its out point.
          const { speed, reversed } = readClipSpeed(clip);
          const played = splitOffset * speed;
          const cut = reversed ? clip.outPoint - played : clip.inPoint + played;

          const clip1 = {
            ...clip,
            duration: splitOffset,
            ...(reversed ? { inPoint: cut } : { outPoint: cut }),
          };

          // A redo brings the right half back under its first id, as clip/add
          // does, so edits recorded against it still find it.
          const clip2Id = this.clipIdsByAction.get(action) ?? nextClipId();
          this.clipIdsByAction.set(action, clip2Id);
          const clip2 = {
            ...clip,
            id: clip2Id,
            startTime: splitTime,
            duration: clip.duration - splitOffset,
            ...(reversed ? { outPoint: cut } : { inPoint: cut }),
          };

          timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
            ...track,
            clips: track.clips.flatMap((c: MutableClip) =>
              c.id === params.clipId ? [clip1, clip2] : [c],
            ),
          }));

          this.lastAddedIds.set("clip", clip2.id);
        }
        break;
      }

      case "clip/merge": {
        const params = action.params as { clipId: string; originalClip: Clip };
        const origStart = params.originalClip.startTime;
        const origEnd = origStart + params.originalClip.duration;
        const origMediaId = params.originalClip.mediaId;
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => {
          if (track.id === params.originalClip.trackId) {
            const filteredClips = track.clips.filter((c: MutableClip) => {
              if (c.id === params.clipId) return false;
              if (c.mediaId === origMediaId) {
                const clipEnd = c.startTime + c.duration;
                if (c.startTime >= origStart && clipEnd <= origEnd) {
                  return false;
                }
              }
              return true;
            });
            return { ...track, clips: [...filteredClips, params.originalClip] };
          }
          return track;
        });
        break;
      }

      case "clip/rippleDelete": {
        const params = action.params as { clipId: string };
        const clip = this.findClip(timeline, params.clipId);
        if (clip) {
          const deletedDuration = clip.duration;
          const deletedStartTime = clip.startTime;

          timeline.tracks = timeline.tracks.map((track: MutableTrack) => {
            if (track.id === clip.trackId) {
              return {
                ...track,
                clips: track.clips
                  .filter((c: MutableClip) => c.id !== params.clipId)
                  .map((c: MutableClip) =>
                    c.startTime > deletedStartTime
                      ? { ...c, startTime: c.startTime - deletedDuration }
                      : c,
                  ),
              };
            }
            return track;
          });
        }
        break;
      }

      case "clip/rippleRestore": {
        const params = action.params as {
          clip: Clip;
          affectedClips: Array<{ id: string; originalStartTime: number }>;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => {
          if (track.id === params.clip.trackId) {
            const restoredClips = track.clips.map((c: MutableClip) => {
              const affected = params.affectedClips.find(
                (ac) => ac.id === c.id,
              );
              return affected
                ? { ...c, startTime: affected.originalStartTime }
                : c;
            });
            return { ...track, clips: [...restoredClips, params.clip] };
          }
          return track;
        });
        break;
      }

      case "clip/slip": {
        const params = action.params as {
          clipId: string;
          delta: number;
        };
        const clip = this.findClip(timeline, params.clipId);
        if (clip) {
          const newInPoint = Math.max(0, clip.inPoint + params.delta);
          const newOutPoint = newInPoint + clip.duration;
          timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
            ...track,
            clips: track.clips.map((c: MutableClip) =>
              c.id === params.clipId
                ? { ...c, inPoint: newInPoint, outPoint: newOutPoint }
                : c,
            ),
          }));
        }
        break;
      }

      case "clip/slide": {
        const params = action.params as {
          clipId: string;
          delta: number;
          prevClipId?: string;
          nextClipId?: string;
        };
        const moved = this.findClip(timeline, params.clipId);
        if (!moved) break;
        const { delta: d, prevId, nextId } = slideBounds(
          project,
          moved,
          params.prevClipId ? this.findClip(timeline, params.prevClipId) : null,
          params.nextClipId ? this.findClip(timeline, params.nextClipId) : null,
          params.delta,
        );
        // A touching neighbour's tail or head follows the moved clip, the same
        // edit clip/roll makes on each side; one across a gap is left alone.
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((c: MutableClip) => {
            if (c.id === params.clipId) {
              return { ...c, startTime: c.startTime + d };
            }
            if (c.id === prevId) {
              return {
                ...c,
                duration: c.duration + d,
                outPoint: c.outPoint + d,
              };
            }
            if (c.id === nextId) {
              return {
                ...c,
                startTime: c.startTime + d,
                inPoint: c.inPoint + d,
                duration: c.duration - d,
              };
            }
            return c;
          }),
        }));
        break;
      }

      case "clip/roll": {
        const params = action.params as {
          leftClipId: string;
          rightClipId: string;
          delta: number;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((c: MutableClip) => {
            if (c.id === params.leftClipId) {
              return {
                ...c,
                duration: c.duration + params.delta,
                outPoint: c.outPoint + params.delta,
              };
            }
            if (c.id === params.rightClipId) {
              return {
                ...c,
                startTime: c.startTime + params.delta,
                inPoint: c.inPoint + params.delta,
                duration: c.duration - params.delta,
              };
            }
            return c;
          }),
        }));
        break;
      }

      case "clip/setTrackContents": {
        const params = action.params as {
          tracks: Array<{
            trackId: string;
            clips: Clip[];
            transitions?: Transition[];
          }>;
        };
        const wanted = new Map(params.tracks.map((t) => [t.trackId, t]));
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => {
          const next = wanted.get(track.id);
          if (!next) return track;
          return {
            ...track,
            clips: next.clips.map((c) => ({ ...c, trackId: track.id })),
            transitions: next.transitions
              ? next.transitions.map((t) => ({ ...t }))
              : track.transitions,
          };
        });
        break;
      }

      case "clip/restoreGeometry": {
        const params = action.params as {
          clips: Array<{
            id: string;
            startTime?: number;
            inPoint?: number;
            outPoint?: number;
            duration?: number;
          }>;
        };
        const wanted = new Map(params.clips.map((c) => [c.id, c]));
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) => {
            const geometry = wanted.get(clip.id);
            if (!geometry) return clip;
            return {
              ...clip,
              startTime: geometry.startTime ?? clip.startTime,
              inPoint: geometry.inPoint ?? clip.inPoint,
              outPoint: geometry.outPoint ?? clip.outPoint,
              duration: geometry.duration ?? clip.duration,
            };
          }),
        }));
        break;
      }

      case "clip/trimToPlayhead": {
        const params = action.params as {
          clipId: string;
          playheadTime: number;
          trimStart: boolean;
        };
        const clip = this.findClip(timeline, params.clipId);
        if (clip) {
          timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
            ...track,
            clips: track.clips.map((c: MutableClip) => {
              if (c.id !== params.clipId) return c;
              if (params.trimStart) {
                const delta = params.playheadTime - c.startTime;
                return {
                  ...c,
                  startTime: params.playheadTime,
                  inPoint: c.inPoint + delta,
                  duration: c.duration - delta,
                };
              } else {
                return {
                  ...c,
                  duration: params.playheadTime - c.startTime,
                  outPoint: c.inPoint + (params.playheadTime - c.startTime),
                };
              }
            }),
          }));
        }
        break;
      }
    }
  }

  private applyEffectAction(
    action: EffectAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "effect/add": {
        const params = action.params as {
          clipId: string;
          effectType: string;
          params?: Record<string, unknown>;
          effect?: Effect;
        };
        // A caller that already built the effect (the preview bridge does, and it
        // owns the id) passes it through verbatim, so redo restores the same
        // effect the bridge is still holding rather than a fresh id beside it.
        const newEffect = params.effect ?? {
          id: this.addedIdsByAction.get(action) ?? nextId("effect"),
          type: params.effectType,
          params: params.params || {},
          enabled: true,
        };

        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? { ...clip, effects: [...clip.effects, newEffect] }
              : clip,
          ),
        }));
        this.lastAddedIds.set("effect", newEffect.id);
        this.addedIdsByAction.set(action, newEffect.id);
        break;
      }

      case "effect/remove": {
        const params = action.params as { clipId: string; effectId: string };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  effects: clip.effects.filter(
                    (e: Effect) => e.id !== params.effectId,
                  ),
                }
              : clip,
          ),
        }));
        break;
      }

      case "effect/restore": {
        const params = action.params as {
          clipId: string;
          effect: Effect;
          index: number;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) => {
            if (clip.id === params.clipId) {
              const effects = [...clip.effects];
              effects.splice(params.index, 0, params.effect);
              return { ...clip, effects };
            }
            return clip;
          }),
        }));
        break;
      }

      case "effect/update": {
        const params = action.params as {
          clipId: string;
          effectId: string;
          params: Record<string, unknown>;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  effects: clip.effects.map((e: Effect) =>
                    e.id === params.effectId
                      ? { ...e, params: { ...e.params, ...params.params } }
                      : e,
                  ),
                }
              : clip,
          ),
        }));
        break;
      }

      case "effect/setEnabled": {
        const params = action.params as {
          clipId: string;
          effectId: string;
          enabled: boolean;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  effects: clip.effects.map((e: Effect) =>
                    e.id === params.effectId
                      ? { ...e, enabled: params.enabled }
                      : e,
                  ),
                }
              : clip,
          ),
        }));
        break;
      }

      case "effect/reorder": {
        const params = action.params as {
          clipId: string;
          effectId?: string;
          newIndex?: number;
          effectIds?: string[];
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) => {
            if (clip.id !== params.clipId) return clip;

            if (params.effectIds) {
              const byId = new Map(
                clip.effects.map((e: Effect) => [e.id, e] as const),
              );
              const ordered = params.effectIds
                .map((id) => byId.get(id))
                .filter((e): e is Effect => !!e);
              // Anything the order omitted keeps its relative position at the end
              // rather than being dropped: a stale order from the UI must not
              // delete effects.
              const missing = clip.effects.filter(
                (e: Effect) => !params.effectIds?.includes(e.id),
              );
              return { ...clip, effects: [...ordered, ...missing] };
            }

            const effects = [...clip.effects];
            const effectIndex = effects.findIndex(
              (e: Effect) => e.id === params.effectId,
            );
            if (effectIndex !== -1 && params.newIndex !== undefined) {
              const [effect] = effects.splice(effectIndex, 1);
              effects.splice(params.newIndex, 0, effect);
            }
            return { ...clip, effects };
          }),
        }));
        break;
      }
    }
  }

  private applyTransformAction(
    action: TransformAction,
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
      ...track,
      clips: track.clips.map((clip: MutableClip) =>
        clip.id === action.params.clipId
          ? {
              ...clip,
              transform: { ...clip.transform, ...action.params.transform },
            }
          : clip,
      ),
    }));
  }

  private applyKeyframeAction(
    action: KeyframeAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "keyframe/add": {
        const params = action.params as {
          clipId: string;
          time: number;
          property: string;
          value: unknown;
          id?: string;
          easing?: Keyframe["easing"];
        };
        const newKeyframe = {
          id: params.id ?? nextId("keyframe"),
          time: params.time,
          property: params.property,
          value: params.value,
          easing: params.easing ?? ("linear" as const),
        };

        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? { ...clip, keyframes: [...clip.keyframes, newKeyframe] }
              : clip,
          ),
        }));
        this.lastAddedIds.set("keyframe", newKeyframe.id);
        break;
      }

      case "keyframe/remove": {
        const params = action.params as {
          clipId: string;
          property: string;
          time: number;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  keyframes: clip.keyframes.filter(
                    (kf: Keyframe) =>
                      !(
                        kf.property === params.property &&
                        kf.time === params.time
                      ),
                  ),
                }
              : clip,
          ),
        }));
        break;
      }

      case "keyframe/update": {
        const params = action.params as {
          clipId: string;
          property: string;
          time: number;
          value?: unknown;
          easing?: EasingType;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  keyframes: clip.keyframes.map((kf: Keyframe) =>
                    kf.property === params.property && kf.time === params.time
                      ? {
                          ...kf,
                          ...(params.value !== undefined && {
                            value: params.value,
                          }),
                          ...(params.easing !== undefined && {
                            easing: params.easing,
                          }),
                        }
                      : kf,
                  ),
                }
              : clip,
          ),
        }));
        break;
      }

      case "keyframe/setAll": {
        const params = action.params as {
          clipId: string;
          keyframes: Keyframe[];
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? { ...clip, keyframes: [...params.keyframes] }
              : clip,
          ),
        }));
        break;
      }
    }
  }

  private applyTransitionAction(
    action:
      | TransitionAction
      | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "transition/add": {
        const params = action.params as {
          clipAId: string;
          clipBId: string;
          transitionType: TransitionId;
          duration: number;
          transitionParams?: Record<string, unknown>;
        };
        const clipA = this.findClip(timeline, params.clipAId);
        if (clipA) {
          const track = timeline.tracks.find(
            (t: MutableTrack) => t.id === clipA.trackId,
          );
          if (track) {
            const newTransition: Transition = {
              id: this.addedIdsByAction.get(action) ?? nextId("transition"),
              clipAId: params.clipAId,
              clipBId: params.clipBId,
              // A no-op once `Transition.type` is `TransitionId` too.
              type: params.transitionType as Transition["type"],
              duration: params.duration,
              // A wipe with no direction and a slide with no easing are not the
              // transitions the caller asked for.
              params: (params.transitionParams ?? {}) as Transition["params"],
            };
            track.transitions = [...(track.transitions || []), newTransition];
            this.lastAddedIds.set("transition", newTransition.id);
            this.addedIdsByAction.set(action, newTransition.id);
          }
        }
        break;
      }

      case "transition/remove": {
        const params = action.params as { transitionId: string };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          transitions: (track.transitions || []).filter(
            (t: Transition) => t.id !== params.transitionId,
          ),
        }));
        break;
      }

      case "transition/restore": {
        const params = action.params as { transition: Transition };
        const clipA = this.findClip(timeline, params.transition.clipAId);
        if (clipA) {
          timeline.tracks = timeline.tracks.map((track: MutableTrack) =>
            track.id === clipA.trackId
              ? {
                  ...track,
                  transitions: [
                    ...(track.transitions || []),
                    params.transition,
                  ],
                }
              : track,
          );
        }
        break;
      }

      case "transition/update": {
        const params = action.params as {
          transitionId: string;
          duration?: number;
          transitionType?: TransitionId;
          params?: Record<string, unknown>;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          transitions: (track.transitions || []).map((t: Transition) =>
            t.id === params.transitionId
              ? {
                  ...t,
                  ...(params.duration !== undefined && {
                    duration: params.duration,
                  }),
                  ...(params.transitionType !== undefined && {
                    type: params.transitionType as Transition["type"],
                  }),
                  ...(params.params !== undefined && {
                    params: { ...t.params, ...params.params },
                  }),
                }
              : t,
          ),
        }));
        break;
      }
    }
  }

  private applyAudioAction(
    action: AudioAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "audio/setVolume": {
        const params = action.params as { clipId: string; volume: number };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? { ...clip, volume: params.volume }
              : clip,
          ),
        }));
        break;
      }

      case "audio/setFade": {
        const params = action.params as {
          clipId: string;
          fadeIn?: number;
          fadeOut?: number;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  fade: {
                    fadeIn:
                      params.fadeIn !== undefined
                        ? params.fadeIn
                        : clip.fade?.fadeIn || 0,
                    fadeOut:
                      params.fadeOut !== undefined
                        ? params.fadeOut
                        : clip.fade?.fadeOut || 0,
                  },
                }
              : clip,
          ),
        }));
        break;
      }

      case "audio/addAutomation": {
        const params = action.params as {
          clipId: string;
          points: Array<{ time: number; value: number }>;
        };
        timeline.tracks = timeline.tracks.map((track: MutableTrack) => ({
          ...track,
          clips: track.clips.map((clip: MutableClip) =>
            clip.id === params.clipId
              ? {
                  ...clip,
                  automation: {
                    ...clip.automation,
                    volume: params.points,
                  },
                }
              : clip,
          ),
        }));
        break;
      }
    }
  }

  private applySubtitleAction(
    action: SubtitleAction | { type: string; params: Record<string, unknown> },
    project: Project,
  ): void {
    const timeline = project.timeline as MutableTimeline;

    switch (action.type) {
      case "subtitle/add": {
        const params = action.params as {
          text: string;
          startTime: number;
          endTime: number;
        };
        const newSubtitle = {
          id: this.addedIdsByAction.get(action) ?? nextId("subtitle"),
          text: params.text,
          startTime: params.startTime,
          endTime: params.endTime,
        };
        timeline.subtitles = [...(timeline.subtitles || []), newSubtitle];
        this.lastAddedIds.set("subtitle", newSubtitle.id);
        this.addedIdsByAction.set(action, newSubtitle.id);
        break;
      }

      case "subtitle/remove": {
        const params = action.params as { subtitleId: string };
        timeline.subtitles = (timeline.subtitles || []).filter(
          (s: Subtitle) => s.id !== params.subtitleId,
        );
        break;
      }

      case "subtitle/restore": {
        const params = action.params as { subtitle: Subtitle };
        timeline.subtitles = [...(timeline.subtitles || []), params.subtitle];
        break;
      }

      case "subtitle/restoreAll": {
        const params = action.params as { subtitles: Subtitle[] };
        timeline.subtitles = params.subtitles;
        break;
      }

      case "subtitle/update": {
        const params = action.params as {
          subtitleId: string;
          text?: string;
          startTime?: number;
          endTime?: number;
        };
        timeline.subtitles = (timeline.subtitles || []).map((s: Subtitle) =>
          s.id === params.subtitleId
            ? {
                ...s,
                ...(params.text !== undefined && { text: params.text }),
                ...(params.startTime !== undefined && {
                  startTime: params.startTime,
                }),
                ...(params.endTime !== undefined && {
                  endTime: params.endTime,
                }),
              }
            : s,
        );
        break;
      }

      case "subtitle/setStyle": {
        const params = action.params as { style: SubtitleStyle };
        timeline.subtitles = (timeline.subtitles || []).map((s: Subtitle) => ({
          ...s,
          style: params.style,
        }));
        break;
      }

      case "subtitle/import": {
        const params = action.params as { srtContent: string };
        const srtRegex =
          /(\d+)\n(\d{2}:\d{2}:\d{2},\d{3}) --> (\d{2}:\d{2}:\d{2},\d{3})\n([\s\S]*?)(?=\n\n|\n*$)/g;
        let match;
        const newSubtitles = [];

        // CRLF (Windows) and CR files would otherwise match nothing.
        const srtContent = params.srtContent.replace(/\r\n?/g, "\n");
        while ((match = srtRegex.exec(srtContent)) !== null) {
          const startTime = this.parseSrtTime(match[2]);
          const endTime = this.parseSrtTime(match[3]);
          const text = match[4].trim();

          newSubtitles.push({
            id: `subtitle-${Date.now()}-${match[1]}`,
            text,
            startTime,
            endTime,
          });
        }

        if (newSubtitles.length > 0) {
          timeline.subtitles = [...(timeline.subtitles || []), ...newSubtitles];
        }
        break;
      }
    }
  }

  private parseSrtTime(timeString: string): number {
    const [time, ms] = timeString.split(",");
    const [hours, minutes, seconds] = time.split(":").map(Number);
    return hours * 3600 + minutes * 60 + seconds + Number(ms) / 1000;
  }

  private findClip(
    timeline: MutableTimeline,
    clipId: string,
  ): MutableClip | null {
    for (const track of timeline.tracks) {
      const clip = track.clips.find((c: MutableClip) => c.id === clipId);
      if (clip) return clip;
    }
    return null;
  }
}
