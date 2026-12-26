import type { Vector3D } from "../types/composition";
import type { Transform, Keyframe } from "../types/timeline";
import type { Camera, Transform3D } from "../types/transform-3d";

/**
 * World units are metres, ground is `y = 0`. A VRM human is ~1.7 m tall and is
 * the ruler everything else is sized against — see `docs/mcp/scene3d.md`.
 */
export const METERS_PER_UNIT = 1;

/** Nominal height of a VRM/humanoid avatar, used to size props relatively. */
export const HUMAN_HEIGHT_METERS = 1.7;

/**
 * Metres per second each locomotion cycle covers, used both to slide an
 * in-place clip across the ground and, in reverse, to pick the cycle that
 * matches how fast a recorded performance was actually moving.
 */
export const GAIT_SPEED: Record<string, number> = { walk: 1.4, jog: 2.6, run: 4.2 };

/** Actions that go on for as long as they are asked for; the others play once and hold. */
export const CYCLE_ACTIONS: ReadonlySet<string> = new Set(["idle", "talk", "walk", "jog", "run", "eat"]);

/**
 * Ties the camera to an object, so it keeps framing something that moves.
 *
 * Resolved against where the target actually is on the frame being drawn —
 * after its keyframes and after a walk action has slid it along the ground —
 * which is what separates a follow from a guess at the path. There is
 * deliberately no smoothing: a damped follow depends on the frames before it,
 * and everything else in a scene is a function of its own timestamp.
 */
export interface CameraFollow {
  readonly clipId: string;
  /**
   * `aim` pans and tilts in place, like a locked-off camera turning to watch
   * someone cross a room. `track` keeps `offset` between the camera and the
   * target, so the camera rides along with them.
   */
  readonly mode: "aim" | "track";
  /** `track` only: where the camera sits relative to the target, in metres. */
  readonly offset?: Vector3D;
  /**
   * Fraction of the target's height to aim at. The default frames the head;
   * an object's origin is at its feet, so aiming at 0 stares at the floor.
   */
  readonly aimHeight?: number;
}

/**
 * Perspective camera for a scene. Reuses the `Camera` position/pointOfInterest
 * pair from `transform-3d.ts`, but those are metres here rather than the
 * After Effects pixel space, and framing is `fov` rather than `zoom`.
 */
export interface SceneCamera extends Pick<Camera, "position" | "pointOfInterest"> {
  /** Vertical field of view in degrees. */
  readonly fov: number;
  readonly near: number;
  readonly far: number;
  /** Overrides `pointOfInterest` (and in `track` mode, `position`). */
  readonly follow?: CameraFollow;
}

export interface SceneLights {
  readonly ambient: number;
  readonly directional: {
    readonly color: string;
    readonly intensity: number;
    readonly position: Vector3D;
  };
}

export type SceneBackground = "transparent" | { readonly color: string };

/**
 * A 2D viewport on the canvas that shows a Three.js world.
 *
 * `viewport` is the 2D placement of the rectangle (the same normalized
 * `Transform` graphics clips use) — it is *not* the size of the 3D world. World
 * extent is set by where the camera sits and what it is pointed at.
 */
export interface SceneClip {
  readonly id: string;
  readonly trackId: string;
  readonly startTime: number;
  readonly duration: number;
  readonly name?: string;
  readonly viewport: Transform;
  readonly camera: SceneCamera;
  readonly background: SceneBackground;
  readonly lights: SceneLights;
  /** Keyframes on `camera.position.*` / `camera.pointOfInterest.*`. */
  readonly keyframes: Keyframe[];
}

export type PrimitiveKind = "box" | "sphere" | "plane" | "cylinder" | "cone";

/** Oculus viseme timeline entry — structurally the app's `VisemeKeyframe`. */
export interface SceneVisemeKeyframe {
  readonly v: string;
  readonly t: number;
  readonly d: number;
}

/**
 * What a mouth can be driven with, decided when the asset is loaded. `none`
 * means the file has neither VRM expressions nor mappable morph targets, so
 * nothing may promise that it talks.
 */
export type LipSyncCapability = "vrm" | "morphs" | "none";

/** Rest-pose measurements written on the GLB. The walk scales to these; the mesh does not. */
export interface BodyProfile {
  readonly widthOverHeight: number;
  readonly depthOverHeight: number;
  readonly frontOverhang: number;
  readonly chestOverhang: number;
  readonly hipWidth: number;
  readonly legLength: number;
  readonly height: number;
  readonly high: boolean;
}

export interface RiggingInfo {
  readonly kind: "vrm" | "gltf-skinned" | "none";
  readonly clipNames: readonly string[];
  /**
   * Canonical verbs (`walk`, `wave`, …) that resolved to one of `clipNames`.
   * Files name their clips anything — `mixamo.com|Walking`, `Armature|run_01` —
   * so this is the vocabulary that can actually be asked for by name.
   */
  readonly actions: readonly string[];
  readonly humanoid: boolean;
  readonly lipSync: LipSyncCapability;
}

export type Object3DSource =
  | { readonly kind: "primitive"; readonly primitive: PrimitiveKind; readonly color: string }
  | {
      readonly kind: "glb";
      readonly mediaId?: string;
      readonly url?: string;
      /**
       * Instance only this child of the file instead of the whole thing, which
       * is how one imported set becomes several addressable props. The clip's
       * transform is then an *offset* from where the node sits in the file, so
       * a default transform leaves it exactly where the set put it.
       */
      readonly node?: string;
      /** Children to drop, by name — the debris in an otherwise usable set. */
      readonly hiddenNodes?: readonly string[];
    }
  | {
      readonly kind: "avatar";
      readonly mediaId?: string;
      readonly url?: string;
      /**
       * Speech turns for this character. Presence in the scene is the clip's
       * own `startTime`/`duration`; these windows are only when the mouth
       * moves, so a listening character stays on screen with a closed mouth.
       */
      readonly speech?: readonly SpeechTurn[];
    };

export interface SpeechTurn {
  readonly id: string;
  /** Timeline seconds when this line starts. */
  readonly start: number;
  readonly duration: number;
  readonly visemes: readonly SceneVisemeKeyframe[];
}

/**
 * An image or video painted onto a surface.
 *
 * A video texture is seeked from the timeline rather than played on its own
 * clock, so the frame is the same whether it was reached by playing, by
 * scrubbing, or by an exporter asking for it out of order.
 */
export interface ObjectTexture {
  readonly mediaId?: string;
  readonly url?: string;
  /** Tiling across the surface. 4 puts four copies along each axis. */
  readonly repeat?: { readonly x: number; readonly y: number };
  /**
   * UV units per second. Scrolling a tiled texture is what makes a still
   * image of water read as flowing, with no video and no shader.
   */
  readonly scroll?: { readonly x: number; readonly y: number };
  /** Video only: restart when it runs out (default true). */
  readonly loop?: boolean;
  /** Video only: seconds into the file that the clip's start maps to. */
  readonly offset?: number;
}

/**
 * Surface properties laid over whatever the asset ships with. Without a
 * `target` this covers every mesh in the object; with one it covers the single
 * mesh of that name, which is how the water in a woodland set gets treated
 * differently from the trees.
 */
export interface MaterialOverride {
  readonly target?: string;
  readonly color?: string;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly emissive?: string;
  readonly emissiveIntensity?: number;
  readonly texture?: ObjectTexture;
}

/** A queued animation clip from the asset's own skeleton. */
export interface ObjectAction {
  readonly id: string;
  /**
   * A clip name from the file, or a canonical verb from `RiggingInfo.actions`
   * — the renderer tries an exact clip match first, then the verb's pattern.
   */
  readonly clipName: string;
  readonly start: number;
  readonly duration?: number;
  readonly loop: boolean;
  /** Ground-plane locomotion for in-place cycles, metres. */
  readonly from?: { readonly x: number; readonly z: number };
  readonly to?: { readonly x: number; readonly z: number };
}

export interface Object3DClip {
  readonly id: string;
  readonly trackId: string;
  /** Parent `SceneClip.id`. Dangling ids render nothing. */
  readonly sceneId: string;
  readonly startTime: number;
  readonly duration: number;
  readonly name?: string;
  readonly source: Object3DSource;
  readonly transform: Transform3D;
  /** Property paths like `transform.position.y`, in timeline seconds. */
  readonly keyframes: Keyframe[];
  /** Axis-aligned size in metres after scale, filled in once the asset loads. */
  readonly boundsMeters?: Vector3D;
  readonly rigging?: RiggingInfo;
  readonly bodyProfile?: BodyProfile;
  readonly actions?: readonly ObjectAction[];
  readonly materials?: readonly MaterialOverride[];
  /**
   * Named children found in the file, filled in once it loads. This is what
   * turns an imported set from one opaque blob into parts that can be pulled
   * out with `source.node`, hidden, or given their own material.
   */
  readonly nodes?: readonly string[];
  /** The subset of `nodes` that are meshes, i.e. valid `MaterialOverride.target`s. */
  readonly meshNames?: readonly string[];
  /**
   * At rotation 0 a character faces +z, where the camera stands and where a walk's
   * heading starts from. Set on everything added since 2026-12-26: a VRM 0.x is
   * written facing the other way, and one saved before may have been turned round
   * by hand, so it is drawn as its file has it.
   */
  readonly facesFront?: true;
  /** Who this character faces. `camera` is the default talking-head behaviour. */
  readonly lookAt?: "camera" | "none" | { readonly clipId: string };
  /**
   * Parent this object's origin to a bone on another clip after that
   * character is posed. `bone` defaults to the right hand. This is a
   * parent constraint, not a grasp — the prop follows the hand.
   */
  readonly attachTo?: { readonly clipId: string; readonly bone?: string };
}

/**
 * Object scale is a multiplier on the file's native size (`1` = as authored),
 * unlike `DEFAULT_TRANSFORM_3D` which is After Effects percent.
 */
export const DEFAULT_OBJECT_TRANSFORM_3D: Transform3D = {
  position: { x: 0, y: 0, z: 0 },
  anchor: { x: 0, y: 0, z: 0 },
  scale: { x: 1, y: 1, z: 1 },
  rotation: { x: 0, y: 0, z: 0 },
  opacity: 1,
};

export const DEFAULT_SCENE_CAMERA: SceneCamera = {
  position: { x: 0, y: 1.6, z: 4 },
  pointOfInterest: { x: 0, y: 1.2, z: 0 },
  fov: 45,
  near: 0.1,
  far: 1000,
};

export const DEFAULT_SCENE_LIGHTS: SceneLights = {
  ambient: 0.6,
  directional: {
    color: "#ffffff",
    intensity: 1.2,
    position: { x: 3, y: 6, z: 4 },
  },
};

/** Full-canvas viewport — the default for a new scene track. */
export const DEFAULT_SCENE_VIEWPORT: Transform = {
  position: { x: 0.5, y: 0.5 },
  scale: { x: 1, y: 1 },
  rotation: 0,
  anchor: { x: 0.5, y: 0.5 },
  opacity: 1,
};
