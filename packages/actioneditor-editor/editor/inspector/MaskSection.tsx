import React, { useState, useCallback, useMemo, useEffect, useId } from "react";
import {
  Square,
  Circle,
  Pentagon,
  Pen,
  Trash2,
  Eye,
  EyeOff,
  ChevronDown,
  ChevronRight,
  Copy,
  RefreshCw,
  type LucideIcon,
} from "lucide-react";
import { Slider } from "@actioneditor/ui";
import { useEngineStore } from "../../stores/engine-store";
import { useProjectStore } from "../../stores/project-store";
import { useUIStore } from "../../stores/ui-store";
import type { Mask, MaskShape } from "@actioneditor/core";
import { useTranslations } from "use-intl";

interface MaskSectionProps {
  clipId: string;
}

type MaskShapeType = "rectangle" | "ellipse" | "polygon";

const MASK_SHAPES: { id: MaskShapeType; icon: LucideIcon }[] = [
  { id: "rectangle", icon: Square },
  { id: "ellipse", icon: Circle },
  { id: "polygon", icon: Pentagon },
];

/**
 * One axis of a mask point, shown as a percentage of the canvas.
 *
 * Commits on blur/Enter rather than per keystroke: the engine path is the source
 * of truth and rewriting it on every character makes partial input ("1" on the
 * way to "12") snap the point across the frame.
 */
const PointAxisInput: React.FC<{
  label: string;
  value: number;
  onCommit: (normalized: number) => void;
}> = ({ label, value, onCommit }) => {
  const asPercent = useCallback((v: number) => (v * 100).toFixed(1), []);
  const [draft, setDraft] = useState(() => asPercent(value));

  useEffect(() => {
    setDraft(asPercent(value));
  }, [value, asPercent]);

  const commit = useCallback(() => {
    const parsed = Number.parseFloat(draft);
    if (Number.isFinite(parsed)) {
      onCommit(Math.min(1, Math.max(0, parsed / 100)));
    } else {
      setDraft(asPercent(value));
    }
  }, [draft, onCommit, value, asPercent]);

  return (
    <label className="flex items-center gap-0.5 flex-1 min-w-0">
      <span className="text-8px text-text-muted">{label}</span>
      <input
        type="number"
        value={draft}
        min={0}
        max={100}
        step={0.5}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        className="w-full min-w-0 bg-background-secondary border border-border rounded px-1 py-0.5 text-9px text-text-primary tabular-nums"
      />
    </label>
  );
};

const MaskItem: React.FC<{
  mask: Mask;
  isSelected: boolean;
  isExpanded: boolean;
  onSelect: () => void;
  onToggleExpand: () => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onUpdateFeathering: (value: number) => void;
  onUpdateExpansion: (value: number) => void;
  onUpdateOpacity: (value: number) => void;
  onToggleInvert: () => void;
  onUpdatePoint: (index: number, axis: "x" | "y", value: number) => void;
  onRemovePoint: (index: number) => void;
}> = ({
  mask,
  isSelected,
  isExpanded,
  onSelect,
  onToggleExpand,
  onDelete,
  onDuplicate,
  onUpdateFeathering,
  onUpdateExpansion,
  onUpdateOpacity,
  onToggleInvert,
  onUpdatePoint,
  onRemovePoint,
}) => {
  const t = useTranslations("inspectorSections.maskSection");
  const uid = useId();
  const maskTypeIcon = mask.type === "shape" ? Square : Pen;
  const MaskIcon = maskTypeIcon;

  return (
    <div
      className={`border rounded-lg overflow-hidden transition-colors ${
        isSelected ? "border-primary bg-primary/10" : "border-border"
      }`}
    >
      <button
        onClick={onSelect}
        className="w-full flex items-center gap-2 p-2 hover:bg-background-tertiary transition-colors"
      >
        <button
          onClick={(e) => {
            e.stopPropagation();
            onToggleExpand();
          }}
          className="p-0.5"
        >
          {isExpanded ? (
            <ChevronDown size={12} className="text-text-muted" />
          ) : (
            <ChevronRight size={12} className="text-text-muted" />
          )}
        </button>
        <MaskIcon size={12} className="text-primary" />
        <span className="flex-1 text-left text-10px font-medium text-text-primary">
          {mask.type === "shape" ? t("shapeMask") : t("drawnMask")}
        </span>
        <button
          onClick={(e) => {
            e.stopPropagation();
            onToggleInvert();
          }}
          className={`p-1 rounded transition-colors ${
            mask.inverted
              ? "bg-amber-9/20 text-amber-11"
              : "text-text-muted hover:text-text-primary"
          }`}
          title={mask.inverted ? t("maskInverted") : t("maskNormal")}
        >
          {mask.inverted ? <EyeOff size={10} /> : <Eye size={10} />}
        </button>
        <button
          onClick={(e) => {
            e.stopPropagation();
            onDuplicate();
          }}
          className="p-1 text-text-muted hover:text-text-primary transition-colors"
          title={t("duplicateMask")}
        >
          <Copy size={10} />
        </button>
        <button
          onClick={(e) => {
            e.stopPropagation();
            onDelete();
          }}
          className="p-1 text-text-muted hover:text-red-11 transition-colors"
          title={t("deleteMask")}
        >
          <Trash2 size={10} />
        </button>
      </button>

      {isExpanded && (
        <div className="p-2 space-y-3 border-t border-border bg-background-tertiary/50">
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span id={`${uid}-feather`} className="text-9px text-text-muted">{t("feathering")}</span>
              <span className="text-9px text-text-secondary">
                {mask.feathering}px
              </span>
            </div>
            <Slider
              aria-labelledby={`${uid}-feather`}
              min={0}
              max={100}
              step={1}
              value={[mask.feathering]}
              onValueChange={(value) => onUpdateFeathering(value[0])}
            />
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span id={`${uid}-expansion`} className="text-9px text-text-muted">{t("expansion")}</span>
              <span className="text-9px text-text-secondary">
                {mask.expansion}px
              </span>
            </div>
            <Slider
              aria-labelledby={`${uid}-expansion`}
              min={-100}
              max={100}
              step={1}
              value={[mask.expansion]}
              onValueChange={(value) => onUpdateExpansion(value[0])}
            />
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span id={`${uid}-opacity`} className="text-9px text-text-muted">{t("opacity")}</span>
              <span className="text-9px text-text-secondary">
                {Math.round(mask.opacity * 100)}%
              </span>
            </div>
            <Slider
              aria-labelledby={`${uid}-opacity`}
              min={0}
              max={100}
              step={1}
              value={[mask.opacity * 100]}
              onValueChange={(value) => onUpdateOpacity(value[0] / 100)}
            />
          </div>

          {mask.type === "drawn" && (
            <div className="space-y-1 pt-2 border-t border-border">
              <div className="flex items-center justify-between">
                <span className="text-9px text-text-muted">{t("points")}</span>
                <span className="text-9px text-text-secondary">
                  {mask.path.points.length}
                </span>
              </div>
              <div className="max-h-40 overflow-y-auto space-y-1 pr-1">
                {mask.path.points.map((point, index) => (
                  // Keyed by index on purpose: a point's identity here *is* its
                  // position in the path, and keying by coordinates would remount
                  // the row on every edit and steal focus mid-keystroke.
                  // biome-ignore lint/suspicious/noArrayIndexKey: see above
                  <div key={`point-${index}`} className="flex items-center gap-1">
                    <span className="w-5 text-8px text-text-muted tabular-nums">
                      {index + 1}
                    </span>
                    <PointAxisInput
                      label="X"
                      value={point.x}
                      onCommit={(v) => onUpdatePoint(index, "x", v)}
                    />
                    <PointAxisInput
                      label="Y"
                      value={point.y}
                      onCommit={(v) => onUpdatePoint(index, "y", v)}
                    />
                    <button
                      onClick={() => onRemovePoint(index)}
                      disabled={mask.path.points.length <= 3}
                      className="p-1 text-text-muted hover:text-red-11 transition-colors disabled:opacity-30 disabled:hover:text-text-muted"
                      title={
                        mask.path.points.length <= 3
                          ? t("needThreePoints")
                          : t("removePoint")
                      }
                    >
                      <Trash2 size={9} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center gap-2 pt-2 border-t border-border">
            <button
              onClick={onToggleInvert}
              className={`flex-1 flex items-center justify-center gap-1 py-1.5 text-9px rounded transition-colors ${
                mask.inverted
                  ? "bg-amber-9/20 text-amber-11"
                  : "bg-background-secondary text-text-secondary hover:text-text-primary"
              }`}
            >
              {mask.inverted ? <EyeOff size={10} /> : <Eye size={10} />}
              {mask.inverted ? t("inverted") : t("invert")}
            </button>
            <span className="text-8px text-text-muted">
              {mask.keyframes.length > 0
                ? t("keyframes", { count: mask.keyframes.length })
                : t("noKeyframes")}
            </span>
          </div>
        </div>
      )}
    </div>
  );
};

export const MaskSection: React.FC<MaskSectionProps> = ({ clipId }) => {
  const t = useTranslations("inspectorSections.maskSection");
  const getMaskEngine = useEngineStore((state) => state.getMaskEngine);
  const maskDrawMode = useUIStore((state) => state.maskDrawMode);
  const maskDrawClipId = useUIStore((state) => state.maskDrawClipId);
  const setMaskDrawMode = useUIStore((state) => state.setMaskDrawMode);
  const lastDrawnMaskId = useUIStore((state) => state.lastDrawnMaskId);
  const [selectedMaskId, setSelectedMaskId] = useState<string | null>(null);
  const [expandedMasks, setExpandedMasks] = useState<Set<string>>(new Set());
  const [refreshKey, setRefreshKey] = useState(0);
  const [maskEngine, setMaskEngine] =
    useState<import("@actioneditor/core").MaskEngine | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadEngine = async () => {
      const engine = await getMaskEngine();
      if (!cancelled) {
        setMaskEngine(engine);
      }
    };
    loadEngine();
    return () => {
      cancelled = true;
    };
  }, [getMaskEngine]);

  // Masks live in the engine, not in the project, so there is nothing to
  // subscribe to directly. `modifiedAt` stands in: mask edits and undo/redo both
  // bump it, which is what makes this list refresh after a Ctrl+Z.
  const projectModifiedAt = useProjectStore((state) => state.project.modifiedAt);

  const masks = useMemo(() => {
    if (!maskEngine) return [];
    return maskEngine.getMasksForClip(clipId);
  }, [maskEngine, clipId, refreshKey, projectModifiedAt]);

  const isDrawingThisClip = maskDrawMode && maskDrawClipId === clipId;

  const triggerRefresh = useCallback(() => {
    setRefreshKey((k) => k + 1);
    useProjectStore.setState((state) => ({
      project: { ...state.project, modifiedAt: Date.now() },
    }));
  }, []);

  const handleAddShapeMask = useCallback(
    (shapeType: MaskShapeType) => {
      if (!maskEngine) return;

      const shapes: Record<MaskShapeType, MaskShape> = {
        rectangle: {
          type: "rectangle",
          x: 0.25,
          y: 0.25,
          width: 0.5,
          height: 0.5,
        },
        ellipse: { type: "ellipse", cx: 0.5, cy: 0.5, rx: 0.25, ry: 0.25 },
        polygon: {
          type: "polygon",
          points: [
            { x: 0.5, y: 0.2 },
            { x: 0.8, y: 0.5 },
            { x: 0.5, y: 0.8 },
            { x: 0.2, y: 0.5 },
          ],
        },
      };

      const mask = maskEngine.createShapeMask(clipId, shapes[shapeType]);
      setSelectedMaskId(mask.id);
      setExpandedMasks((prev) => new Set([...prev, mask.id]));
      triggerRefresh();
    },
    [maskEngine, clipId, triggerRefresh],
  );

  // The preview owns the drawing gesture and commits straight to the engine, so
  // adopt the finished mask here. Keyed on the committed id rather than on the
  // mode turning off, so cancelling a stroke doesn't select an unrelated mask.
  useEffect(() => {
    if (!lastDrawnMaskId || !maskEngine) return;
    const mask = maskEngine.getMask(lastDrawnMaskId);
    if (!mask || mask.clipId !== clipId) return;
    setSelectedMaskId(mask.id);
    setExpandedMasks((prev) => new Set([...prev, mask.id]));
    triggerRefresh();
  }, [lastDrawnMaskId, maskEngine, clipId, triggerRefresh]);

  const handleUpdateMaskPoint = useCallback(
    (maskId: string, index: number, axis: "x" | "y", value: number) => {
      if (!maskEngine) return;
      const mask = maskEngine.getMask(maskId);
      if (!mask) return;
      const points = mask.path.points.map((p, i) =>
        i === index ? { ...p, [axis]: Math.min(1, Math.max(0, value)) } : p,
      );
      maskEngine.updateMaskPath(maskId, { ...mask.path, points });
      triggerRefresh();
    },
    [maskEngine, triggerRefresh],
  );

  const handleRemoveMaskPoint = useCallback(
    (maskId: string, index: number) => {
      if (!maskEngine) return;
      const mask = maskEngine.getMask(maskId);
      // Below three points there is no enclosed area left to render.
      if (!mask || mask.path.points.length <= 3) return;
      maskEngine.updateMaskPath(maskId, {
        ...mask.path,
        points: mask.path.points.filter((_, i) => i !== index),
      });
      triggerRefresh();
    },
    [maskEngine, triggerRefresh],
  );

  const handleDeleteMask = useCallback(
    (maskId: string) => {
      if (!maskEngine) return;
      maskEngine.deleteMask(maskId);
      if (selectedMaskId === maskId) {
        setSelectedMaskId(null);
      }
      setExpandedMasks((prev) => {
        const next = new Set(prev);
        next.delete(maskId);
        return next;
      });
      triggerRefresh();
    },
    [maskEngine, selectedMaskId, triggerRefresh],
  );

  const handleDuplicateMask = useCallback(
    (mask: Mask) => {
      if (!maskEngine) return;
      const newMask = maskEngine.createDrawnMask(clipId, { ...mask.path });
      maskEngine.setFeathering(newMask.id, mask.feathering);
      maskEngine.setExpansion(newMask.id, mask.expansion);
      maskEngine.setInverted(newMask.id, mask.inverted);
      setSelectedMaskId(newMask.id);
      triggerRefresh();
    },
    [maskEngine, clipId, triggerRefresh],
  );

  const handleUpdateFeathering = useCallback(
    (maskId: string, value: number) => {
      if (!maskEngine) return;
      maskEngine.setFeathering(maskId, value);
      triggerRefresh();
    },
    [maskEngine, triggerRefresh],
  );

  const handleUpdateExpansion = useCallback(
    (maskId: string, value: number) => {
      if (!maskEngine) return;
      maskEngine.setExpansion(maskId, value);
      triggerRefresh();
    },
    [maskEngine, triggerRefresh],
  );

  const handleUpdateOpacity = useCallback(
    (maskId: string, value: number) => {
      if (!maskEngine) return;
      maskEngine.setOpacity(maskId, value);
      triggerRefresh();
    },
    [maskEngine, triggerRefresh],
  );

  const handleToggleInvert = useCallback(
    (maskId: string) => {
      if (!maskEngine) return;
      const mask = maskEngine.getMask(maskId);
      if (mask) {
        maskEngine.setInverted(maskId, !mask.inverted);
        triggerRefresh();
      }
    },
    [maskEngine, triggerRefresh],
  );

  const toggleMaskExpanded = (maskId: string) => {
    setExpandedMasks((prev) => {
      const next = new Set(prev);
      if (next.has(maskId)) {
        next.delete(maskId);
      } else {
        next.add(maskId);
      }
      return next;
    });
  };

  const handleResetMasks = useCallback(() => {
    if (!maskEngine) return;
    for (const mask of masks) {
      maskEngine.deleteMask(mask.id);
    }
    setSelectedMaskId(null);
    setExpandedMasks(new Set());
    triggerRefresh();
  }, [maskEngine, masks, triggerRefresh]);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 p-2 bg-gradient-to-r bg-primary/10 rounded-lg border border-primary/30">
        <Square size={16} className="text-primary" />
        <div className="flex-1">
          <span className="text-11px font-medium text-text-primary">
            {t("title")}
          </span>
          <p className="text-9px text-text-muted">
            {t("subtitle")}
          </p>
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-10px font-medium text-text-secondary">
            {t("addMaskShape")}
          </span>
        </div>
        <div className="grid grid-cols-4 gap-1">
          {MASK_SHAPES.map((shape) => {
            const Icon = shape.icon;
            return (
              <button
                key={shape.id}
                onClick={() => handleAddShapeMask(shape.id)}
                className="flex flex-col items-center gap-1 p-2 rounded-lg bg-background-tertiary hover:bg-primary/20 border border-transparent hover:border-primary/30 transition-colors"
                title={t(`shapes.${shape.id}`)}
              >
                <Icon size={14} className="text-text-secondary" />
                <span className="text-8px text-text-muted">{t(`shapes.${shape.id}`)}</span>
              </button>
            );
          })}
          <button
            onClick={() => setMaskDrawMode(!isDrawingThisClip, clipId)}
            className={`flex flex-col items-center gap-1 p-2 rounded-lg border transition-colors ${
              isDrawingThisClip
                ? "bg-primary/20 border-primary/50"
                : "bg-background-tertiary hover:bg-primary/20 border-transparent hover:border-primary/30"
            }`}
            title={
              isDrawingThisClip
                ? t("cancelDrawing")
                : t("drawFreehand")
            }
          >
            <Pen
              size={14}
              className={isDrawingThisClip ? "text-primary" : "text-text-secondary"}
            />
            <span
              className={`text-8px ${isDrawingThisClip ? "text-primary" : "text-text-muted"}`}
            >
              {isDrawingThisClip ? t("drawing") : t("freehand")}
            </span>
          </button>
        </div>
      </div>

      {masks.length > 0 ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-10px font-medium text-text-secondary">
              {t("masksCount", { count: masks.length })}
            </span>
            <button
              onClick={handleResetMasks}
              className="flex items-center gap-1 px-2 py-1 text-9px text-red-11 hover:bg-red-10/10 rounded transition-colors"
            >
              <RefreshCw size={10} />
              {t("clearAll")}
            </button>
          </div>

          <div className="space-y-2">
            {masks.map((mask) => (
              <MaskItem
                key={mask.id}
                mask={mask}
                isSelected={selectedMaskId === mask.id}
                isExpanded={expandedMasks.has(mask.id)}
                onSelect={() => setSelectedMaskId(mask.id)}
                onToggleExpand={() => toggleMaskExpanded(mask.id)}
                onDelete={() => handleDeleteMask(mask.id)}
                onDuplicate={() => handleDuplicateMask(mask)}
                onUpdateFeathering={(v) => handleUpdateFeathering(mask.id, v)}
                onUpdateExpansion={(v) => handleUpdateExpansion(mask.id, v)}
                onUpdateOpacity={(v) => handleUpdateOpacity(mask.id, v)}
                onToggleInvert={() => handleToggleInvert(mask.id)}
                onUpdatePoint={(index, axis, v) =>
                  handleUpdateMaskPoint(mask.id, index, axis, v)
                }
                onRemovePoint={(index) => handleRemoveMaskPoint(mask.id, index)}
              />
            ))}
          </div>
        </div>
      ) : (
        <div className="text-center py-4">
          <Square
            size={24}
            className="mx-auto mb-2 text-text-muted opacity-50"
          />
          <p className="text-10px text-text-muted">{t("noMasks")}</p>
          <p className="text-9px text-text-muted mt-1">
            {t("clickShape")}
          </p>
        </div>
      )}

      <div className="pt-2 border-t border-border">
        <p className="text-9px text-text-muted text-center">
          {t("footer")}
        </p>
      </div>
    </div>
  );
};

export default MaskSection;
