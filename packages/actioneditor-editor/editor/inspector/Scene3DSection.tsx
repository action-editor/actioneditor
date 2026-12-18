import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  HUMAN_HEIGHT_METERS,
  sceneEngine,
  type MaterialOverride,
  type Object3DClip,
  type ObjectTexture,
  type PrimitiveKind,
  type SceneClip,
  type Vector3D,
} from "@actioneditor/core";
import { Diamond } from "lucide-react";
import { useTranslations } from "use-intl";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import { useAvatarsStore } from "../../stores/avatars-store";
import { setLivePose } from "../preview/scene3d-renderer";
import { TakeSession, type TakeGait } from "../preview/take-session";

const PRIMITIVES: PrimitiveKind[] = ["box", "sphere", "plane", "cylinder", "cone"];

/** Long enough for a wave or a gesture to read; trim it on the clip after. */
const DEFAULT_ACTION_SEC = 2;

/**
 * Keys one dotted property at the playhead. Clicking with keys already on the
 * channel keys the current value again at this time, which is how you hold a
 * pose: two identical keys mean "stay put between these times".
 */
const KeyframeButton: React.FC<{ clipId: string; property: string; keyed: boolean }> = ({
  clipId,
  property,
  keyed,
}) => {
  const t = useTranslations("inspectorSections.scene3DSection");
  const setScene3DKeyframe = useProjectStore((state) => state.setScene3DKeyframe);
  const playheadPosition = useTimelineStore((state) => state.playheadPosition);

  return (
    <button
      type="button"
      title={t("keyframeAt", { property, time: playheadPosition.toFixed(2) })}
      onClick={() => setScene3DKeyframe(clipId, property, playheadPosition)}
      className={`p-0.5 rounded transition-colors ${
        keyed
          ? "text-primary hover:text-primary/80"
          : "text-text-muted hover:text-text-primary"
      }`}
    >
      <Diamond size={11} fill={keyed ? "currentColor" : "none"} />
    </button>
  );
};

const NumberField: React.FC<{
  label: string;
  value: number;
  onChange: (value: number) => void;
  step?: number;
  min?: number;
  unit?: string;
  keyframe?: React.ReactNode;
}> = ({ label, value, onChange, step = 0.1, min, unit, keyframe }) => (
  <label className="flex items-center justify-between gap-2">
    <span className="flex items-center gap-1 text-10px text-text-secondary">
      {keyframe}
      {label}
    </span>
    <div className="flex items-center gap-1">
      <input
        type="number"
        value={Number.isFinite(value) ? Number(value.toFixed(4)) : 0}
        step={step}
        min={min}
        onChange={(event) => onChange(Number.parseFloat(event.target.value) || 0)}
        className="w-16 px-2 py-1 text-10px font-mono text-text-primary bg-background-tertiary border border-border rounded text-right outline-none focus:border-primary"
      />
      {unit && <span className="text-10px text-text-muted w-4">{unit}</span>}
    </div>
  </label>
);

const Vector3Field: React.FC<{
  label: string;
  value: Vector3D;
  onChange: (value: Vector3D) => void;
  step?: number;
  unit?: string;
  keyframe?: React.ReactNode;
}> = ({ label, value, onChange, step = 0.1, unit, keyframe }) => (
  <div className="space-y-1">
    <span className="flex items-center gap-1 text-10px text-text-secondary">
      {keyframe}
      {label}
    </span>
    <div className="grid grid-cols-3 gap-1">
      {(["x", "y", "z"] as const).map((axis) => (
        <div key={axis} className="flex items-center gap-1">
          <span className="text-9px text-text-muted uppercase">{axis}</span>
          <input
            type="number"
            step={step}
            value={Number(value[axis].toFixed(4))}
            onChange={(event) =>
              onChange({
                ...value,
                [axis]: Number.parseFloat(event.target.value) || 0,
              })
            }
            className="w-full px-1.5 py-1 text-10px font-mono text-text-primary bg-background-tertiary border border-border rounded text-right outline-none focus:border-primary"
          />
        </div>
      ))}
    </div>
    {unit && <span className="text-9px text-text-muted">{unit}</span>}
  </div>
);

const Row: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="space-y-2">{children}</div>
);

/**
 * What an object's surface is made of, and what is painted on it.
 *
 * A tiled image scrolled across a surface is the cheapest convincing water or
 * smoke there is — no video to decode, no shader — so it gets controls here
 * rather than living only behind the MCP. Video textures are seeked to the
 * playhead, so they scrub with everything else.
 */
const SurfaceRow: React.FC<{ clip: Object3DClip }> = ({ clip }) => {
  const t = useTranslations("inspectorSections.scene3DSection");
  const updateObject3DClip = useProjectStore((state) => state.updateObject3DClip);
  const [target, setTarget] = React.useState("");

  const paintable = useProjectStore((state) =>
    state.project.mediaLibrary.items.filter(
      (item) => item.type === "image" || item.type === "video",
    ),
  );

  const overrides = clip.materials ?? [];
  const current = overrides.find((m) => (m.target ?? "") === target);
  const texture = current?.texture;

  const apply = (patch: Partial<MaterialOverride>) => {
    const next: MaterialOverride = {
      ...(current ?? {}),
      ...(target ? { target } : {}),
      ...patch,
    };
    updateObject3DClip(clip.id, {
      materials: [
        ...overrides.filter((m) => (m.target ?? "") !== target),
        next,
      ],
    });
  };

  const applyTexture = (patch: Partial<ObjectTexture>) =>
    apply({ texture: { ...(texture ?? {}), ...patch } });

  const meshNames = clip.meshNames ?? [];

  return (
    <Row>
      <div className="flex items-center justify-between">
        <span className="text-10px font-semibold text-text-primary">{t("surface.title")}</span>
        {current && (
          <button
            type="button"
            onClick={() =>
              updateObject3DClip(clip.id, {
                materials: overrides.filter((m) => (m.target ?? "") !== target),
              })
            }
            className="text-9px text-text-muted hover:text-text-primary"
          >
            {t("surface.clear")}
          </button>
        )}
      </div>

      {meshNames.length > 0 && (
        <label className="flex items-center justify-between gap-2">
          <span className="text-10px text-text-secondary">{t("surface.appliesTo")}</span>
          <select
            value={target}
            onChange={(event) => setTarget(event.target.value)}
            className="flex-1 px-2 py-1 text-10px bg-background-tertiary border border-border rounded outline-none focus:border-primary"
          >
            <option value="">{t("surface.everyMesh")}</option>
            {meshNames.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}

      <label className="flex items-center justify-between">
        <span className="text-10px text-text-secondary">{t("colour")}</span>
        <input
          type="color"
          value={current?.color ?? "#ffffff"}
          onChange={(event) => apply({ color: event.target.value })}
          className="w-6 h-6 rounded border border-border cursor-pointer"
        />
      </label>

      <NumberField
        label={t("surface.roughness")}
        value={current?.roughness ?? 0.6}
        step={0.05}
        min={0}
        onChange={(roughness) => apply({ roughness })}
      />
      <NumberField
        label={t("surface.metalness")}
        value={current?.metalness ?? 0.05}
        step={0.05}
        min={0}
        onChange={(metalness) => apply({ metalness })}
      />

      <label className="flex items-center justify-between gap-2">
        <span className="text-10px text-text-secondary">{t("surface.texture")}</span>
        <select
          value={texture?.mediaId ?? ""}
          onChange={(event) =>
            event.target.value
              ? applyTexture({ mediaId: event.target.value, url: undefined })
              : apply({ texture: undefined })
          }
          className="flex-1 px-2 py-1 text-10px bg-background-tertiary border border-border rounded outline-none focus:border-primary"
        >
          <option value="">{texture?.url ? t("surface.fromUrl") : t("surface.none")}</option>
          {paintable.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>

      {texture && (
        <>
          <NumberField
            label={t("surface.tile")}
            value={texture.repeat?.x ?? 1}
            step={1}
            min={1}
            onChange={(value) => applyTexture({ repeat: { x: value, y: value } })}
          />
          <NumberField
            label={t("surface.driftX")}
            value={texture.scroll?.x ?? 0}
            step={0.01}
            unit="/s"
            onChange={(x) =>
              applyTexture({ scroll: { x, y: texture.scroll?.y ?? 0 } })
            }
          />
          <NumberField
            label={t("surface.driftY")}
            value={texture.scroll?.y ?? 0}
            step={0.01}
            unit="/s"
            onChange={(y) =>
              applyTexture({ scroll: { x: texture.scroll?.x ?? 0, y } })
            }
          />
        </>
      )}
    </Row>
  );
};

/**
 * Scene properties: where the 3D rectangle sits on the canvas, and how the
 * world inside it is framed and lit.
 *
 * The viewport is a 2D box measured as a fraction of the canvas — it is not
 * the size of the world. The world stays whatever size it is; the camera
 * decides how much of it you see.
 */
const SceneInspector: React.FC<{ clip: SceneClip }> = ({ clip }) => {
  const t = useTranslations("inspectorSections.scene3DSection");
  const updateSceneClip = useProjectStore((state) => state.updateSceneClip);
  const settings = useProjectStore((state) => state.project.settings);
  const playheadPosition = useTimelineStore((state) => state.playheadPosition);

  const update = useCallback(
    (updates: Partial<Omit<SceneClip, "id">>) => {
      updateSceneClip(clip.id, updates);
    },
    [clip.id, updateSceneClip],
  );

  const setViewport = (updates: Partial<SceneClip["viewport"]>) =>
    update({ viewport: { ...clip.viewport, ...updates } });

  const setCamera = (updates: Partial<SceneClip["camera"]>) =>
    update({ camera: { ...clip.camera, ...updates } });

  const objects = sceneEngine.getObjectsForScene(clip.id);
  const liveCamera = sceneEngine.getSceneCameraAtTime(clip, playheadPosition);
  const keyedCamera = useMemo(
    () => new Set((clip.keyframes ?? []).map((kf) => kf.property)),
    [clip.keyframes],
  );

  const isTransparent = clip.background === "transparent";

  return (
    <div className="space-y-4">
      <Row>
        <span className="text-10px font-semibold text-text-primary">
          {t("scene.viewport")}
        </span>
        <NumberField
          label={t("scene.width")}
          unit="px"
          step={10}
          min={1}
          value={Math.round(settings.width * clip.viewport.scale.x)}
          onChange={(px) =>
            setViewport({
              scale: {
                ...clip.viewport.scale,
                x: Math.max(0.01, px / settings.width),
              },
            })
          }
        />
        <NumberField
          label={t("scene.height")}
          unit="px"
          step={10}
          min={1}
          value={Math.round(settings.height * clip.viewport.scale.y)}
          onChange={(px) =>
            setViewport({
              scale: {
                ...clip.viewport.scale,
                y: Math.max(0.01, px / settings.height),
              },
            })
          }
        />
        <NumberField
          label={t("scene.centerX")}
          step={0.01}
          value={clip.viewport.position.x}
          onChange={(x) =>
            setViewport({ position: { ...clip.viewport.position, x } })
          }
        />
        <NumberField
          label={t("scene.centerY")}
          step={0.01}
          value={clip.viewport.position.y}
          onChange={(y) =>
            setViewport({ position: { ...clip.viewport.position, y } })
          }
        />
        <NumberField
          label={t("opacity")}
          step={0.05}
          min={0}
          value={clip.viewport.opacity}
          onChange={(opacity) => setViewport({ opacity })}
        />
        <button
          type="button"
          onClick={() =>
            setViewport({
              scale: { x: 1, y: 1 },
              position: { x: 0.5, y: 0.5 },
            })
          }
          className="w-full py-1.5 text-10px bg-background-tertiary hover:bg-primary hover:text-white border border-border rounded transition-colors"
        >
          {t("scene.fillCanvas")}
        </button>
      </Row>

      <Row>
        <span className="text-10px font-semibold text-text-primary">
          {t("scene.camera")}
        </span>
        <Vector3Field
          label={t("positionM")}
          value={liveCamera.position}
          onChange={(position) => setCamera({ position })}
          keyframe={
            <KeyframeButton
              clipId={clip.id}
              property="camera.position"
              keyed={keyedCamera.has("camera.position")}
            />
          }
        />
        <Vector3Field
          label={t("scene.lookAtM")}
          value={liveCamera.pointOfInterest}
          onChange={(pointOfInterest) => setCamera({ pointOfInterest })}
          keyframe={
            <KeyframeButton
              clipId={clip.id}
              property="camera.pointOfInterest"
              keyed={keyedCamera.has("camera.pointOfInterest")}
            />
          }
        />
        <NumberField
          label={t("scene.fieldOfView")}
          unit="°"
          step={1}
          min={1}
          value={liveCamera.fov}
          onChange={(fov) => setCamera({ fov })}
          keyframe={
            <KeyframeButton
              clipId={clip.id}
              property="camera.fov"
              keyed={keyedCamera.has("camera.fov")}
            />
          }
        />
        <label className="flex items-center justify-between gap-2">
          <span className="text-10px text-text-secondary">{t("scene.follow")}</span>
          <select
            value={clip.camera.follow?.clipId ?? ""}
            onChange={(event) => {
              const clipId = event.target.value;
              if (!clipId) {
                const { follow, ...rest } = clip.camera;
                update({ camera: rest });
                return;
              }
              setCamera({
                follow: { clipId, mode: clip.camera.follow?.mode ?? "aim" },
              });
            }}
            className="flex-1 min-w-0 bg-background-tertiary border border-border rounded px-1.5 py-1 text-10px text-text-primary"
          >
            <option value="">{t("scene.followNothing")}</option>
            {objects.map((object) => (
              <option key={object.id} value={object.id}>
                {object.name || object.id}
              </option>
            ))}
          </select>
        </label>
        {clip.camera.follow && (
          <label className="flex items-center justify-between gap-2">
            <span className="text-10px text-text-secondary">{t("scene.followMotion")}</span>
            <select
              value={clip.camera.follow.mode}
              onChange={(event) => {
                const mode = event.target.value === "track" ? "track" : "aim";
                const follow = clip.camera.follow;
                if (!follow) return;
                // Entering track keeps the shot you already framed by freezing
                // the gap to the target, rather than snapping to its origin.
                const target = sceneEngine.getObjectClip(follow.clipId);
                const offset =
                  mode === "track" && target
                    ? {
                        x: clip.camera.position.x - target.transform.position.x,
                        y: clip.camera.position.y - target.transform.position.y,
                        z: clip.camera.position.z - target.transform.position.z,
                      }
                    : undefined;
                setCamera({
                  follow: {
                    ...follow,
                    mode,
                    ...(offset ? { offset } : {}),
                  },
                });
              }}
              className="flex-1 min-w-0 bg-background-tertiary border border-border rounded px-1.5 py-1 text-10px text-text-primary"
            >
              <option value="aim">{t("scene.followAim")}</option>
              <option value="track">{t("scene.followTrack")}</option>
            </select>
          </label>
        )}
        <p className="text-9px text-text-muted leading-relaxed">
          {t("scene.unitsHint", { height: HUMAN_HEIGHT_METERS })}
          {clip.camera.follow ? ` ${t("scene.followingHint")}` : ""}
        </p>
      </Row>

      <Row>
        <span className="text-10px font-semibold text-text-primary">
          {t("scene.background")}
        </span>
        <label className="flex items-center justify-between">
          <span className="text-10px text-text-secondary">{t("scene.transparent")}</span>
          <input
            type="checkbox"
            checked={isTransparent}
            onChange={(event) =>
              update({
                background: event.target.checked
                  ? "transparent"
                  : { color: "#101418" },
              })
            }
          />
        </label>
        {!isTransparent && (
          <label className="flex items-center justify-between">
            <span className="text-10px text-text-secondary">{t("colour")}</span>
            <input
              type="color"
              value={clip.background.color}
              onChange={(event) => update({ background: { color: event.target.value } })}
              className="w-6 h-6 rounded border border-border cursor-pointer"
            />
          </label>
        )}
      </Row>

      <Row>
        <span className="text-10px font-semibold text-text-primary">
          {t("scene.lights")}
        </span>
        <NumberField
          label={t("scene.ambient")}
          step={0.1}
          min={0}
          value={clip.lights.ambient}
          onChange={(ambient) => update({ lights: { ...clip.lights, ambient } })}
        />
        <NumberField
          label={t("scene.keyIntensity")}
          step={0.1}
          min={0}
          value={clip.lights.directional.intensity}
          onChange={(intensity) =>
            update({
              lights: {
                ...clip.lights,
                directional: { ...clip.lights.directional, intensity },
              },
            })
          }
        />
        <Vector3Field
          label={t("scene.keyPositionM")}
          step={0.5}
          value={clip.lights.directional.position}
          onChange={(position) =>
            update({
              lights: {
                ...clip.lights,
                directional: { ...clip.lights.directional, position },
              },
            })
          }
        />
      </Row>
    </div>
  );
};

/**
 * Object properties: which scene it belongs to, what it is, and where it sits
 * in metres.
 *
 * `boundsMeters` is filled in once the asset has actually loaded, which is the
 * only reliable way to catch a model authored in centimetres — a "building"
 * that measures 0.02 m needs scaling up, not repositioning.
 */
const ObjectInspector: React.FC<{ clip: Object3DClip }> = ({ clip }) => {
  const t = useTranslations("inspectorSections.scene3DSection");
  const updateObject3DClip = useProjectStore((state) => state.updateObject3DClip);
  const addObject3DAction = useProjectStore((state) => state.addObject3DAction);
  const removeObject3DAction = useProjectStore(
    (state) => state.removeObject3DAction,
  );
  const modifiedAt = useProjectStore((state) => state.project.modifiedAt);
  const playheadPosition = useTimelineStore((state) => state.playheadPosition);

  const scenes = useMemo(
    // biome-ignore lint/correctness/useExhaustiveDependencies: SceneEngine is a
    // singleton; modifiedAt is the signal that its contents changed.
    () => sceneEngine.getAllSceneClips(),
    [modifiedAt],
  );

  const models = useProjectStore((state) =>
    state.project.mediaLibrary.items.filter((item) => item.type === "model"),
  );
  const libraryAvatars = useAvatarsStore((state) => state.avatars);
  const fetchAvatars = useAvatarsStore((state) => state.fetchAvatars);
  const libraryLoaded = useAvatarsStore((state) => state.loaded);
  const libraryWithMesh = libraryAvatars.filter((avatar) => avatar.modelUrl);

  // Look-at candidates: anything else sharing this object's world.
  const others = useMemo(
    // biome-ignore lint/correctness/useExhaustiveDependencies: as above.
    () =>
      sceneEngine
        .getAllObjectClips()
        .filter((other) => other.id !== clip.id && other.sceneId === clip.sceneId),
    [modifiedAt, clip.id, clip.sceneId],
  );

  const update = (updates: Partial<Omit<Object3DClip, "id">>) =>
    updateObject3DClip(clip.id, updates);

  const setTransform = (updates: Partial<Object3DClip["transform"]>) =>
    update({ transform: { ...clip.transform, ...updates } });

  // Show the pose as it is at the playhead, so scrubbing an animated object
  // reads the interpolated value rather than the static base transform.
  const live = sceneEngine.getObjectTransformAtTime(clip, playheadPosition);
  const keyed = useMemo(
    () => new Set((clip.keyframes ?? []).map((kf) => kf.property)),
    [clip.keyframes],
  );
  const keyframeCount = clip.keyframes?.length ?? 0;

  const bounds = clip.boundsMeters;
  const source = clip.source;
  const sourceUrl = source.kind === "primitive" ? "" : (source.url ?? "");
  const [urlDraft, setUrlDraft] = useState(sourceUrl);

  useEffect(() => {
    if (!libraryLoaded) void fetchAvatars();
  }, [libraryLoaded, fetchAvatars]);

  useEffect(() => {
    setUrlDraft(sourceUrl);
  }, [sourceUrl]);

  const commitUrl = () => {
    if (source.kind === "primitive") return;
    const next = urlDraft.trim();
    const current = source.url ?? "";
    if (next === current) return;
    update({
      source: {
        ...source,
        url: next || undefined,
        mediaId: next ? undefined : source.mediaId,
      },
    });
  };

  return (
    <div className="space-y-4">
      <Row>
        <label className="flex items-center justify-between gap-2">
          <span className="text-10px text-text-secondary">{t("object.scene")}</span>
          <select
            value={clip.sceneId}
            onChange={(event) => update({ sceneId: event.target.value })}
            className="flex-1 px-2 py-1 text-10px bg-background-tertiary border border-border rounded outline-none focus:border-primary"
          >
            <option value="">{t("object.pickScene")}</option>
            {scenes.map((scene) => (
              <option key={scene.id} value={scene.id}>
                {scene.name ?? scene.id}
              </option>
            ))}
          </select>
        </label>
        {!clip.sceneId && (
          <p className="text-9px text-amber-11">
            {t("object.notBound")}
          </p>
        )}
      </Row>

      <Row>
        <div className="grid grid-cols-3 gap-1">
          {(
            [
              ["primitive", "shape"],
              ["glb", "model"],
              ["avatar", "presenter"],
            ] as const
          ).map(([kind, label]) => (
            <button
              key={kind}
              type="button"
              onClick={() =>
                update({
                  source:
                    kind === "primitive"
                      ? { kind, primitive: "box", color: "#4f9cf9" }
                      : {
                          kind,
                          mediaId: source.kind === "primitive" ? undefined : source.mediaId,
                          url: source.kind === "primitive" ? undefined : source.url,
                        },
                })
              }
              className={`py-1 text-10px rounded border transition-colors ${
                source.kind === kind
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-background-tertiary border-border hover:border-primary"
              }`}
            >
              {t(`object.kinds.${label}` as never)}
            </button>
          ))}
        </div>
      </Row>

      {source.kind === "primitive" && (
        <Row>
          <span className="text-10px font-semibold text-text-primary">
            {t("object.primitive")}
          </span>
          <div className="grid grid-cols-3 gap-1">
            {PRIMITIVES.map((primitive) => (
              <button
                key={primitive}
                type="button"
                onClick={() => update({ source: { ...source, primitive } })}
                className={`py-1 text-10px rounded border transition-colors ${
                  source.primitive === primitive
                    ? "bg-primary text-primary-foreground border-primary"
                    : "bg-background-tertiary border-border hover:border-primary"
                }`}
              >
                {t(`object.primitives.${primitive}` as never)}
              </button>
            ))}
          </div>
          <label className="flex items-center justify-between">
            <span className="text-10px text-text-secondary">{t("colour")}</span>
            <input
              type="color"
              value={source.color}
              onChange={(event) =>
                update({ source: { ...source, color: event.target.value } })
              }
              className="w-6 h-6 rounded border border-border cursor-pointer"
            />
          </label>
        </Row>
      )}

      {source.kind !== "primitive" && (
        <Row>
          <span className="text-10px font-semibold text-text-primary">
            {source.kind === "avatar" ? t("object.presenterModel") : t("object.model")}
          </span>
          {libraryWithMesh.length > 0 && (
            <label className="flex flex-col gap-1">
              <span className="text-10px text-text-secondary">{t("object.libraryCharacter")}</span>
              <select
                value={
                  libraryWithMesh.find((avatar) => avatar.modelUrl === source.url)
                    ?.id ?? ""
                }
                onChange={(event) => {
                  const row = libraryWithMesh.find(
                    (avatar) => avatar.id === event.target.value,
                  );
                  if (!row?.modelUrl) return;
                  update({
                    source: {
                      kind: "avatar",
                      url: row.modelUrl,
                      speech: source.kind === "avatar" ? source.speech : undefined,
                    },
                  });
                }}
                className="w-full px-2 py-1 text-10px bg-background-tertiary border border-border rounded outline-none focus:border-primary"
              >
                <option value="">{t("object.useLibraryCharacter")}</option>
                {libraryWithMesh.map((avatar) => (
                  <option key={avatar.id} value={avatar.id}>
                    {avatar.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="flex flex-col gap-1">
            <span className="text-10px text-text-secondary">{t("object.importedAsset")}</span>
            <select
              value={source.mediaId ?? ""}
              onChange={(event) =>
                update({
                  source: {
                    ...source,
                    mediaId: event.target.value || undefined,
                    url: undefined,
                  },
                })
              }
              className="w-full px-2 py-1 text-10px bg-background-tertiary border border-border rounded outline-none focus:border-primary"
            >
              <option value="">
                {source.url ? t("object.usingUrlBelow") : t("object.pickModel")}
              </option>
              {models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name}
                </option>
              ))}
            </select>
          </label>
          {models.length === 0 && !source.url && libraryWithMesh.length === 0 && (
            <p className="text-9px text-text-muted">
              {t("object.importHint")}
            </p>
          )}
          <label className="flex flex-col gap-1">
            <span className="text-10px text-text-secondary">{t("object.modelUrl")}</span>
            <textarea
              value={urlDraft}
              rows={3}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setUrlDraft(event.target.value)}
              onFocus={(event) => event.currentTarget.select()}
              onBlur={commitUrl}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  commitUrl();
                  event.currentTarget.blur();
                }
              }}
              placeholder="https://…/character.glb"
              className="w-full px-2 py-1 text-10px bg-background-tertiary border border-border rounded outline-none focus:border-primary font-mono select-text text-text-primary break-all resize-y min-h-[3.5rem]"
            />
            <button
              type="button"
              onClick={commitUrl}
              className="self-end px-2 py-0.5 text-10px rounded border border-border bg-background-tertiary hover:border-primary"
            >
              {t("object.applyUrl")}
            </button>
          </label>
          {clip.rigging && (
            <p className="text-9px text-text-muted">
              {t("object.rig", {
                kind: clip.rigging.kind,
                lipSync: clip.rigging.lipSync,
              })}
              {clip.rigging.clipNames.length > 0 &&
                ` · ${t("object.rigClips", { names: clip.rigging.clipNames.join(", ") })}`}
            </p>
          )}
          {clip.rigging?.lipSync === "none" && source.kind === "avatar" && (
            <p className="text-9px text-amber-11">
              {t("object.noMouthShapes")}
            </p>
          )}
          {source.kind === "glb" && source.node && (
            <p className="text-9px text-text-muted">
              {t("object.showingPart", { node: source.node })}
            </p>
          )}
          {source.kind === "glb" && !source.node && (clip.nodes?.length ?? 0) > 1 && (
            <label className="flex items-center justify-between gap-2">
              <span className="text-10px text-text-secondary">{t("object.useOnePart")}</span>
              <select
                value=""
                onChange={(event) =>
                  event.target.value &&
                  update({ source: { ...source, node: event.target.value } })
                }
                className="flex-1 px-2 py-1 text-10px bg-background-tertiary border border-border rounded outline-none focus:border-primary"
              >
                <option value="">{t("object.wholeModel", { count: clip.nodes?.length ?? 0 })}</option>
                {(clip.nodes ?? []).map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </Row>
      )}

      <SurfaceRow clip={clip} />

      {others.length > 0 && (
        <Row>
          <label className="flex items-center justify-between gap-2">
            <span className="text-10px text-text-secondary">{t("object.heldBy")}</span>
            <select
              value={clip.attachTo?.clipId ?? ""}
              onChange={(event) => {
                const value = event.target.value;
                update({
                  attachTo: value
                    ? { clipId: value, bone: clip.attachTo?.bone || "RightHand" }
                    : undefined,
                });
              }}
              className="flex-1 px-2 py-1 text-10px bg-background-tertiary border border-border rounded outline-none focus:border-primary"
            >
              <option value="">{t("object.notAttached")}</option>
              {others.map((other) => (
                <option key={other.id} value={other.id}>
                  {other.name ?? other.id}
                </option>
              ))}
            </select>
          </label>
          {clip.attachTo && (
            <label className="flex items-center justify-between gap-2">
              <span className="text-10px text-text-secondary">{t("object.bone")}</span>
              <input
                value={clip.attachTo.bone ?? "RightHand"}
                onChange={(event) =>
                  update({
                    attachTo: {
                      clipId: clip.attachTo!.clipId,
                      bone: event.target.value || "RightHand",
                    },
                  })
                }
                className="flex-1 px-2 py-1 text-10px bg-background-tertiary border border-border rounded outline-none focus:border-primary"
              />
            </label>
          )}
          <p className="text-9px text-text-muted">
            {t("object.heldByHint")}
          </p>
        </Row>
      )}

      {source.kind === "avatar" && (
        <Row>
          <label className="flex items-center justify-between gap-2">
            <span className="text-10px text-text-secondary">{t("object.lookingAt")}</span>
            <select
              value={
                clip.lookAt === undefined || clip.lookAt === "camera"
                  ? "camera"
                  : clip.lookAt === "none"
                    ? "none"
                    : clip.lookAt.clipId
              }
              onChange={(event) => {
                const value = event.target.value;
                update({
                  lookAt:
                    value === "camera" || value === "none"
                      ? value
                      : { clipId: value },
                });
              }}
              className="flex-1 px-2 py-1 text-10px bg-background-tertiary border border-border rounded outline-none focus:border-primary"
            >
              <option value="camera">{t("object.lookCamera")}</option>
              <option value="none">{t("object.lookStraight")}</option>
              {others.map((other) => (
                <option key={other.id} value={other.id}>
                  {other.name ?? other.id}
                </option>
              ))}
            </select>
          </label>
          <p className="text-9px text-text-muted">
            {t("object.lookHint")}
          </p>
          {(source.speech?.length ?? 0) > 0 && (
            <p className="text-9px text-text-muted">
              {t("object.speechLines", {
                count: source.speech!.length,
                end: Math.max(
                  ...source.speech!.map((turn) => turn.start + turn.duration),
                ).toFixed(1),
              })}
            </p>
          )}
        </Row>
      )}

      <Row>
        <div className="flex items-center justify-between">
          <span className="text-10px font-semibold text-text-primary">
            {t("object.transform")}
          </span>
          {keyframeCount > 0 && (
            <span className="text-9px text-text-muted">
              {t("object.keyframeCount", { count: keyframeCount })}
            </span>
          )}
        </div>
        <Vector3Field
          label={t("positionM")}
          value={live.position}
          onChange={(position) => setTransform({ position })}
          keyframe={
            <KeyframeButton
              clipId={clip.id}
              property="transform.position"
              keyed={keyed.has("transform.position")}
            />
          }
        />
        <Vector3Field
          label={t("object.rotationDeg")}
          step={5}
          value={live.rotation}
          onChange={(rotation) => setTransform({ rotation })}
          keyframe={
            <KeyframeButton
              clipId={clip.id}
              property="transform.rotation"
              keyed={keyed.has("transform.rotation")}
            />
          }
        />
        <Vector3Field
          label={t("object.scaleX")}
          step={0.1}
          value={live.scale}
          onChange={(scale) => setTransform({ scale })}
          keyframe={
            <KeyframeButton
              clipId={clip.id}
              property="transform.scale"
              keyed={keyed.has("transform.scale")}
            />
          }
        />
        <NumberField
          label={t("opacity")}
          step={0.05}
          min={0}
          value={live.opacity}
          onChange={(opacity) => setTransform({ opacity })}
          keyframe={
            <KeyframeButton
              clipId={clip.id}
              property="transform.opacity"
              keyed={keyed.has("transform.opacity")}
            />
          }
        />
        {keyframeCount > 0 && (
          <p className="text-9px text-text-muted leading-relaxed">
            {t("object.keyedHint")}
          </p>
        )}
      </Row>

      {(clip.rigging?.actions.length ?? 0) > 0 && (
        <Row>
          <span className="text-10px font-semibold text-text-primary">
            {t("object.actions")}
          </span>
          <div className="flex flex-wrap gap-1">
            {clip.rigging!.actions.map((action) => (
              <button
                key={action}
                type="button"
                onClick={() =>
                  addObject3DAction(clip.id, {
                    id: `action-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
                    clipName: action,
                    start: playheadPosition,
                    duration: DEFAULT_ACTION_SEC,
                    loop: action === "walk" || action === "run" || action === "jog" || action === "eat" || action === "idle",
                  })
                }
                className="px-2 py-1 text-10px rounded border border-border bg-background-tertiary hover:border-primary transition-colors"
              >
                + {action}
              </button>
            ))}
          </div>
          <p className="text-9px text-text-muted">
            {t("object.actionsHint")}
          </p>
          {(clip.actions ?? []).map((action) => (
            <div
              key={action.id}
              className="flex items-center justify-between gap-2 text-10px"
            >
              <span className="text-text-secondary">
                {action.clipName} @ {action.start.toFixed(1)}s
                {action.duration ? ` · ${action.duration.toFixed(1)}s` : ""}
                {action.to ? ` → x ${action.to.x.toFixed(1)}` : ""}
              </span>
              <button
                type="button"
                onClick={() => removeObject3DAction(clip.id, action.id)}
                className="px-1 text-text-muted hover:text-red-11"
              >
                ×
              </button>
            </div>
          ))}
        </Row>
      )}

      <TakeRow clip={clip} />

      {bounds && (
        <Row>
          <span className="text-10px font-semibold text-text-primary">
            {t("object.measuredSize")}
          </span>
          <p className="text-10px font-mono text-text-muted">
            {bounds.x.toFixed(2)} × {bounds.y.toFixed(2)} × {bounds.z.toFixed(2)} m
          </p>
          <p className="text-9px text-text-muted">
            {t("object.personHeight", {
              ratio: (bounds.y / HUMAN_HEIGHT_METERS).toFixed(2),
            })}
          </p>
        </Row>
      )}
    </div>
  );
};

/**
 * Record a performance: drive the character with the keyboard and keep what
 * you did as keyframes.
 *
 * The recording itself is live and frame-rate dependent, which nothing else in
 * a scene is. That is contained to the take — the moment it stops, the
 * performance is simplified into keyframes and the character goes back to
 * being driven by the timeline like everything else.
 */
const TakeRow: React.FC<{ clip: Object3DClip }> = ({ clip }) => {
  const t = useTranslations("inspectorSections.scene3DSection");
  const updateObject3DClip = useProjectStore((state) => state.updateObject3DClip);
  const playheadPosition = useTimelineStore((state) => state.playheadPosition);
  const [session, setSession] = useState<TakeSession | null>(null);
  const [samples, setSamples] = useState(0);
  const [gait, setGait] = useState<TakeGait>("walk");
  const [summary, setSummary] = useState<string | null>(null);

  const start = () => {
    setSummary(null);
    setSamples(0);
    const live = new TakeSession({
      startPosition: { ...clip.transform.position },
      startRotationY: clip.transform.rotation.y,
      startTime: playheadPosition,
      gait,
      onSample: (sample, count) => {
        setSamples(count);
        // Drive the preview from the take: the playhead advancing is what
        // re-renders the scene, and it keeps recorded times honest.
        setLivePose(clip.id, {
          position: sample.position,
          rotationY: sample.rotationY,
        });
        useTimelineStore.setState({ playheadPosition: sample.t });
      },
    });
    setSession(live);
  };

  const stop = () => {
    if (!session) return;
    const take = session.stop();
    setLivePose(clip.id, null);
    setSession(null);
    if (take.keyframes.length === 0) {
      setSummary(t("take.nothingRecorded"));
      return;
    }
    updateObject3DClip(clip.id, {
      keyframes: take.keyframes as never,
      actions: take.actions,
    });
    setSummary(
      t("take.summary", {
        duration: take.duration.toFixed(1),
        samples: take.sampleCount,
        keyframes: take.keyframes.length,
        cycles: take.actions.length,
      }),
    );
  };

  // A take left running when the panel closes would keep listening to the
  // keyboard with nothing on screen to show for it.
  useEffect(() => {
    return () => {
      if (!session) return;
      session.stop();
      setLivePose(clip.id, null);
    };
  }, [session, clip.id]);

  return (
    <Row>
      <span className="text-10px font-semibold text-text-primary">{t("take.title")}</span>
      {session ? (
        <>
          <button
            type="button"
            onClick={stop}
            className="w-full py-1.5 text-10px bg-red-9 text-white rounded transition-colors"
          >
            {t("take.stop", { count: samples })}
          </button>
          <p className="text-9px text-text-muted leading-relaxed">
            {t("take.recordingHint", { time: session.currentTime.toFixed(1) })}
          </p>
        </>
      ) : (
        <>
          <label className="flex items-center justify-between gap-2">
            <span className="text-10px text-text-secondary">{t("take.gait")}</span>
            <select
              value={gait}
              onChange={(event) => setGait(event.target.value as TakeGait)}
              className="flex-1 min-w-0 bg-background-tertiary border border-border rounded px-1.5 py-1 text-10px text-text-primary"
            >
              <option value="walk">{t("take.walk")}</option>
              <option value="jog">{t("take.jog")}</option>
              <option value="run">{t("take.run")}</option>
            </select>
          </label>
          <button
            type="button"
            onClick={start}
            className="w-full py-1.5 text-10px bg-background-tertiary hover:bg-primary hover:text-white border border-border rounded transition-colors"
          >
            {t("take.record", { time: playheadPosition.toFixed(1) })}
          </button>
          <p className="text-9px text-text-muted leading-relaxed">
            {t("take.replaceHint")}
          </p>
        </>
      )}
      {summary && <p className="text-9px text-text-muted">{summary}</p>}
    </Row>
  );
};

/**
 * Renders whichever 3D inspector matches the selection, or nothing when the
 * selected clip is not a scene or an object.
 */
export const Scene3DSection: React.FC<{ clipId: string }> = ({ clipId }) => {
  const modifiedAt = useProjectStore((state) => state.project.modifiedAt);

  const selection = useMemo(() => {
    const scene = sceneEngine.getSceneClip(clipId);
    if (scene) return { kind: "scene" as const, clip: scene };
    const object = sceneEngine.getObjectClip(clipId);
    if (object) return { kind: "object" as const, clip: object };
    return null;
    // biome-ignore lint/correctness/useExhaustiveDependencies: SceneEngine is a
    // singleton; modifiedAt is the signal that its contents changed.
  }, [clipId, modifiedAt]);

  if (!selection) return null;
  return selection.kind === "scene" ? (
    <SceneInspector clip={selection.clip} />
  ) : (
    <ObjectInspector clip={selection.clip} />
  );
};

/** True when the id belongs to a scene or object clip. */
export function isScene3DClipId(clipId: string): boolean {
  return Boolean(
    sceneEngine.getSceneClip(clipId) || sceneEngine.getObjectClip(clipId),
  );
}
