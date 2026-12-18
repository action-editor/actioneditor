import React, { useCallback, useMemo, useState } from "react";
import { Route, Trash2, Plus, Eye, EyeOff } from "lucide-react";
import { useTranslations } from "use-intl";
import { useProjectStore } from "../../stores/project-store";
import { useUIStore } from "../../stores/ui-store";
import { useEngineStore } from "../../stores/engine-store";
import type { MotionPathNode } from "@actioneditor/core";
import { Button, Switch } from "@actioneditor/ui";
import {
  clearMotionPath,
  defaultMotionPathPoints,
  getMotionPath,
  setMotionPath,
  setMotionPathPoints,
} from "../../bridges/motion-path-bridge";

interface MotionPathSectionProps {
  clipId: string;
}

export const MotionPathSection: React.FC<MotionPathSectionProps> = ({
  clipId,
}) => {
  const t = useTranslations("inspectorSections.motionPathSection");
  const { getClip, project } = useProjectStore();
  const { motionPathMode, motionPathClipId, setMotionPathMode } = useUIStore();
  const getGraphicsEngine = useEngineStore((state) => state.getGraphicsEngine);
  const getTitleEngine = useEngineStore((state) => state.getTitleEngine);
  const [forceUpdate, setForceUpdate] = useState(0);

  const clip = useMemo(() => {
    const timelineClip = getClip(clipId);
    if (timelineClip) return timelineClip;

    const graphicsEngine = getGraphicsEngine();
    const svgClip = graphicsEngine?.getSVGClip(clipId);
    if (svgClip) return svgClip;

    const shapeClip = graphicsEngine?.getShapeClip(clipId);
    if (shapeClip) return shapeClip;

    const stickerClip = graphicsEngine?.getStickerClip(clipId);
    if (stickerClip) return stickerClip;

    const titleEngine = getTitleEngine();
    const textClip = titleEngine?.getTextClip(clipId);
    if (textClip) return textClip;

    return undefined;
  }, [clipId, getClip, getGraphicsEngine, getTitleEngine, project.modifiedAt]);

  // Read through the bridge: it recovers a path from the clip's keyframes when
  // the motion-path engine has none, which is every reopened project.
  const motionPath = useMemo(() => {
    return getMotionPath(clipId);
  }, [clipId, forceUpdate]);

  const isEditing = motionPathMode && motionPathClipId === clipId;

  const handleEnableToggle = useCallback(
    (enabled: boolean) => {
      const existing = getMotionPath(clipId);
      if (enabled) {
        setMotionPath(clipId, {
          enabled: true,
          pathType: existing?.pathType ?? "bezier",
          points: existing?.points ?? defaultMotionPathPoints(clipId),
          showPath: existing?.showPath ?? true,
          autoOrient: existing?.autoOrient ?? false,
          alignOrigin: existing?.alignOrigin ?? [0.5, 0.5],
        });
      } else if (existing) {
        // Turning the path off has to remove the keyframes it wrote, or the clip
        // keeps travelling along a path the panel says is disabled.
        clearMotionPath(clipId);
      }
      setForceUpdate((v) => v + 1);
    },
    [clipId]
  );

  const handleShowPathToggle = useCallback(
    (show: boolean) => {
      const path = getMotionPath(clipId);
      if (path) {
        setMotionPath(clipId, { ...path, showPath: show });
        setForceUpdate((v) => v + 1);
      }
    },
    [clipId]
  );

  const handleAutoOrientToggle = useCallback(
    (autoOrient: boolean) => {
      const path = getMotionPath(clipId);
      if (path) {
        setMotionPath(clipId, { ...path, autoOrient });
        setForceUpdate((v) => v + 1);
      }
    },
    [clipId]
  );

  const handlePathTypeChange = useCallback(
    (pathType: "linear" | "bezier" | "catmull-rom") => {
      const path = getMotionPath(clipId);
      if (path) {
        setMotionPath(clipId, { ...path, pathType });
        setForceUpdate((v) => v + 1);
      }
    },
    [clipId]
  );

  const handleEditMode = useCallback(() => {
    if (isEditing) {
      setMotionPathMode(false);
    } else {
      setMotionPathMode(true, clipId);
    }
  }, [isEditing, clipId, setMotionPathMode]);

  const handleAddPoint = useCallback(() => {
    const path = getMotionPath(clipId);
    if (!path) return;

    const lastPoint = path.points[path.points.length - 1];
    const prev = path.points[path.points.length - 2] ?? lastPoint;
    // Continue in the direction the path was already going, so the new point
    // extends the curve rather than always stepping right by a fixed amount that
    // means something different on a media clip than on a graphic.
    const newPoint: MotionPathNode = {
      x: lastPoint.x + (lastPoint.x - prev.x || (path.points[1]?.x ?? 0) * 0.2),
      y: lastPoint.y + (lastPoint.y - prev.y),
      time: Math.min(1, lastPoint.time + 0.2),
    };

    setMotionPathPoints(clipId, [...path.points, newPoint]);
    setForceUpdate((v) => v + 1);
  }, [clipId]);

  const handleClearPath = useCallback(() => {
    clearMotionPath(clipId);
    setMotionPathMode(false);
    setForceUpdate((v) => v + 1);
  }, [clipId, setMotionPathMode]);

  if (!clip) {
    return (
      <div className="text-center py-8 text-text-muted text-1">
        {t("noClip")}
      </div>
    );
  }

  const isEnabled = motionPath?.enabled ?? false;
  const showPath = motionPath?.showPath ?? true;
  const autoOrient = motionPath?.autoOrient ?? false;
  const pathType = motionPath?.pathType ?? "bezier";
  const pointCount = motionPath?.points.length ?? 0;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Route size={14} className="text-primary" />
          <span className="text-1 font-medium text-text-primary">
            {t("title")}
          </span>
        </div>
        <Switch checked={isEnabled} onCheckedChange={handleEnableToggle} />
      </div>

      {isEnabled && (
        <>
          <div className="p-3 bg-background-tertiary rounded-lg space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-10px text-text-secondary">{t("showPath")}</span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => handleShowPathToggle(!showPath)}
                  title={showPath ? t("hidePath") : t("showPath")}
                  aria-label={showPath ? t("hidePath") : t("showPath")}
                  className={`p-1.5 rounded transition-colors ${
                    showPath
                      ? "bg-primary/20 text-primary"
                      : "bg-background-elevated text-text-muted"
                  }`}
                >
                  {showPath ? <Eye size={12} /> : <EyeOff size={12} />}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between">
              <span className="text-10px text-text-secondary">
                {t("autoOrient")}
              </span>
              <Switch
                checked={autoOrient}
                onCheckedChange={handleAutoOrientToggle}
              />
            </div>

            <div className="space-y-1">
              <span className="text-10px text-text-secondary">{t("pathType")}</span>
              <div className="grid grid-cols-3 gap-1">
                {(["linear", "bezier", "catmull-rom"] as const).map((type) => (
                  <button
                    key={type}
                    onClick={() => handlePathTypeChange(type)}
                    className={`py-1.5 rounded text-9px capitalize transition-colors ${
                      pathType === type
                        ? "bg-primary text-primary-foreground"
                        : "bg-background-elevated border border-border text-text-secondary hover:text-text-primary"
                    }`}
                  >
                    {t(`pathTypes.${type === "catmull-rom" ? "smooth" : type}` as never)}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between p-3 bg-background-tertiary rounded-lg">
            <div>
              <span className="text-10px text-text-secondary">
                {t("pathPoints")}
              </span>
              <p className="text-2 font-medium text-text-primary">
                {t("pointCount", { count: pointCount })}
              </p>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={handleAddPoint}
                className="p-1.5 rounded bg-primary/20 text-primary hover:bg-primary/30 transition-colors"
                title={t("addPoint")}
                aria-label={t("addPoint")}
              >
                <Plus size={12} />
              </button>
              <button
                onClick={handleClearPath}
                className="p-1.5 rounded bg-red-9/20 text-red-11 hover:bg-red-10/30 transition-colors"
                title={t("clearPath")}
                aria-label={t("clearPath")}
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>

          <Button
            onClick={handleEditMode}
            className={`w-full ${
              isEditing
                ? "bg-primary text-primary-foreground"
                : "bg-background-tertiary text-text-primary border border-border hover:bg-background-elevated"
            }`}
            size="sm"
          >
            <Route size={14} className="mr-2" />
            {isEditing ? t("exitEditMode") : t("editOnCanvas")}
          </Button>

          {isEditing && (
            <div className="p-2 bg-primary/10 border border-primary/30 rounded-lg">
              <p className="text-9px text-primary">
                <span className="font-medium">{t("editingLabel")}</span>{" "}
                {t("editingHelp")}
              </p>
            </div>
          )}

          <div className="p-2 bg-background-tertiary/50 border border-border rounded-lg">
            <p className="text-9px text-text-muted">
              <span className="text-text-secondary font-medium">{t("tipLabel")}</span>{" "}
              {t("tip")}
            </p>
          </div>
        </>
      )}
    </div>
  );
};

export default MotionPathSection;
