import { useTranslations } from "use-intl";
import React, { useState, useCallback, useMemo } from "react";
import {
  PictureInPicture2,
  Square,
  LayoutGrid,
  Move,
  Maximize2,
  RotateCcw,
} from "lucide-react";
import { useProjectStore } from "../../stores/project-store";
import type { Transform, PipPreset } from "@actioneditor/core";
import { usePresetList } from "./usePresetList";
import {
  pipPresetRegistry,
  matchPipPreset,
  resolvePipPreset,
} from "@actioneditor/core";

interface PiPSectionProps {
  clipId: string;
}

// Presets live in core, in fractions of the canvas, and are resolved to pixels
// here against the project's dimensions. They used to be a local constant holding
// fractions that were written straight into `transform.position` — which the
// renderers read as pixels, so every corner preset moved the clip by a third of
// one pixel and all of them looked identical.


const PresetIcon: React.FC<{ type: string; className?: string }> = ({
  type,
  className = "",
}) => {
  switch (type) {
    case "corner":
      return <Square size={14} className={className} />;
    case "split":
      return <LayoutGrid size={14} className={className} />;
    case "center":
      return <Maximize2 size={14} className={className} />;
    default:
      return <Move size={14} className={className} />;
  }
};

const ControlSlider: React.FC<{
  label: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
}> = ({
  label,
  value,
  onChange,
  min = -1,
  max = 1,
  step = 0.01,
  unit = "",
}) => {
  const percentage = ((value - min) / (max - min)) * 100;

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className="text-10px text-text-secondary">{label}</span>
        <span className="text-10px font-mono text-text-primary bg-background-tertiary px-1.5 py-0.5 rounded border border-border">
          {value.toFixed(2)}
          {unit}
        </span>
      </div>
      <div className="relative h-1.5">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(parseFloat(e.target.value))}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
        />
        <div className="absolute inset-0 bg-background-tertiary rounded-full overflow-hidden">
          <div
            className="h-full bg-primary rounded-full transition-all"
            style={{ width: `${percentage}%` }}
          />
        </div>
        <div
          className="absolute top-1/2 -translate-y-1/2 w-2.5 h-2.5 bg-white rounded-full shadow-sm pointer-events-none"
          style={{ left: `calc(${percentage}% - 5px)` }}
        />
      </div>
    </div>
  );
};

const PresetButton: React.FC<{
  preset: PipPreset;
  isActive: boolean;
  onClick: () => void;
}> = ({ preset, isActive, onClick }) => {
  const t = useTranslations("inspector.pip");
  const name = t.has(`presets.${preset.id}` as never) ? t(`presets.${preset.id}` as never) : preset.name;
  return (
  <button
    onClick={onClick}
    className={`flex flex-col items-center gap-1 p-2 rounded-lg border transition-colors ${
      isActive
        ? "bg-primary/20 border-primary text-primary"
        : "bg-background-tertiary border-border text-text-muted hover:text-text-primary hover:border-primary/50"
    }`}
    title={name}
  >
    <PresetIcon type={preset.kind} />
    <span className="text-8px truncate max-w-full">{name}</span>
  </button>
  );
};

export const PiPSection: React.FC<PiPSectionProps> = ({ clipId }) => {
  const t = useTranslations("inspector.pip");
  const project = useProjectStore((state) => state.project);
  const updateClipTransform = useProjectStore(
    (state) => state.updateClipTransform,
  );

  const [showAdvanced, setShowAdvanced] = useState(false);

  const clip = useMemo(() => {
    for (const track of project.timeline.tracks) {
      const foundClip = track.clips.find((c) => c.id === clipId);
      if (foundClip) return foundClip;
    }
    return null;
  }, [project, clipId]);

  const currentTransform = useMemo<Transform>(() => {
    if (!clip) {
      return {
        position: { x: 0, y: 0 },
        scale: { x: 1, y: 1 },
        rotation: 0,
        anchor: { x: 0.5, y: 0.5 },
        opacity: 1,
      };
    }
    return clip.transform;
  }, [clip]);

  const canvas = useMemo(
    () => ({
      width: project.settings.width,
      height: project.settings.height,
    }),
    [project.settings.width, project.settings.height],
  );

  const activePresetId = useMemo(
    () => matchPipPreset(currentTransform, canvas)?.id ?? null,
    [currentTransform, canvas],
  );

  const handlePresetClick = useCallback(
    (preset: PipPreset) => {
      if (!clip) return;
      const newTransform: Transform = {
        ...currentTransform,
        ...resolvePipPreset(preset, canvas),
      };
      updateClipTransform(clipId, newTransform);
    },
    [clip, clipId, currentTransform, canvas, updateClipTransform],
  );

  // The slider works in fractions of the canvas, like the presets, and converts
  // to the pixels the transform stores. A pixel-valued slider would need its
  // range to depend on the project size, and -1..1 pixels — what this was — is
  // no range at all.
  const handlePositionChange = useCallback(
    (axis: "x" | "y", fraction: number) => {
      if (!clip) return;
      const extent = axis === "x" ? canvas.width : canvas.height;
      const newTransform: Transform = {
        ...currentTransform,
        position: {
          ...currentTransform.position,
          [axis]: fraction * extent,
        },
      };
      updateClipTransform(clipId, newTransform);
    },
    [clip, clipId, currentTransform, canvas, updateClipTransform],
  );

  const handleScaleChange = useCallback(
    (axis: "x" | "y" | "both", value: number) => {
      if (!clip) return;
      const newScale =
        axis === "both"
          ? { x: value, y: value }
          : { ...currentTransform.scale, [axis]: value };
      const newTransform: Transform = {
        ...currentTransform,
        scale: newScale,
      };
      updateClipTransform(clipId, newTransform);
    },
    [clip, clipId, currentTransform, updateClipTransform],
  );

  const handleBorderRadiusChange = useCallback(
    (value: number) => {
      if (!clip) return;
      const newTransform: Transform = {
        ...currentTransform,
        borderRadius: value,
      };
      updateClipTransform(clipId, newTransform);
    },
    [clip, clipId, currentTransform, updateClipTransform],
  );

  const handleOpacityChange = useCallback(
    (value: number) => {
      if (!clip) return;
      const newTransform: Transform = {
        ...currentTransform,
        opacity: value,
      };
      updateClipTransform(clipId, newTransform);
    },
    [clip, clipId, currentTransform, updateClipTransform],
  );

  const handleReset = useCallback(() => {
    if (!clip) return;
    const defaultTransform: Transform = {
      position: { x: 0, y: 0 },
      scale: { x: 1, y: 1 },
      rotation: 0,
      anchor: { x: 0.5, y: 0.5 },
      opacity: 1,
      borderRadius: 0,
    };
    updateClipTransform(clipId, defaultTransform);
  }, [clip, clipId, updateClipTransform]);

  // Built-in layouts, then the ones installed preset packs added.
  const pipPresets = usePresetList(pipPresetRegistry);
  const cornerPresets = pipPresets.filter((p) => p.kind === "corner");
  const splitPresets = pipPresets.filter((p) => p.kind === "split");
  const centerPresets = pipPresets.filter((p) => p.kind === "center");

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 p-2 bg-gradient-to-r bg-primary/10 rounded-lg border border-primary/30">
        <PictureInPicture2 size={16} className="text-primary" />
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
        <span className="text-10px font-medium text-text-secondary">
          {t("cornerPositions")}
        </span>
        <div className="grid grid-cols-4 gap-1">
          {cornerPresets.map((preset) => (
            <PresetButton
              key={preset.id}
              preset={preset}
              isActive={activePresetId === preset.id}
              onClick={() => handlePresetClick(preset)}
            />
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <span className="text-10px font-medium text-text-secondary">
          {t("splitScreen")}
        </span>
        <div className="grid grid-cols-4 gap-1">
          {splitPresets.map((preset) => (
            <PresetButton
              key={preset.id}
              preset={preset}
              isActive={activePresetId === preset.id}
              onClick={() => handlePresetClick(preset)}
            />
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <span className="text-10px font-medium text-text-secondary">
          {t("centerFull")}
        </span>
        <div className="grid grid-cols-3 gap-1">
          {centerPresets.map((preset) => (
            <PresetButton
              key={preset.id}
              preset={preset}
              isActive={activePresetId === preset.id}
              onClick={() => handlePresetClick(preset)}
            />
          ))}
        </div>
      </div>

      <button
        onClick={() => setShowAdvanced(!showAdvanced)}
        className="w-full py-1.5 text-10px text-text-secondary hover:text-text-primary bg-background-tertiary rounded-lg transition-colors"
      >
        {showAdvanced ? t("hideAdvanced") : t("showAdvanced")}
      </button>

      {showAdvanced && (
        <div className="space-y-3 pt-2 border-t border-border">
          <div className="space-y-2">
            <span className="text-10px font-medium text-text-secondary">
              {t("position")}
            </span>
            <ControlSlider
              label={t("xPosition")}
              value={currentTransform.position.x / canvas.width}
              onChange={(v) => handlePositionChange("x", v)}
              min={-1}
              max={1}
              unit="w"
            />
            <ControlSlider
              label={t("yPosition")}
              value={currentTransform.position.y / canvas.height}
              onChange={(v) => handlePositionChange("y", v)}
              min={-1}
              max={1}
              unit="h"
            />
          </div>

          <div className="space-y-2">
            <span className="text-10px font-medium text-text-secondary">
              {t("scale")}
            </span>
            <ControlSlider
              label={t("uniformScale")}
              value={currentTransform.scale.x}
              onChange={(v) => handleScaleChange("both", v)}
              min={0.1}
              max={2}
            />
            <ControlSlider
              label={t("xScale")}
              value={currentTransform.scale.x}
              onChange={(v) => handleScaleChange("x", v)}
              min={0.1}
              max={2}
            />
            <ControlSlider
              label={t("yScale")}
              value={currentTransform.scale.y}
              onChange={(v) => handleScaleChange("y", v)}
              min={0.1}
              max={2}
            />
          </div>

          <div className="space-y-2">
            <span className="text-10px font-medium text-text-secondary">
              {t("appearance")}
            </span>
            <ControlSlider
              label={t("borderRadius")}
              value={currentTransform.borderRadius || 0}
              onChange={handleBorderRadiusChange}
              min={0}
              max={50}
              unit="px"
            />
            <ControlSlider
              label={t("opacity")}
              value={currentTransform.opacity}
              onChange={handleOpacityChange}
              min={0}
              max={1}
            />
          </div>
        </div>
      )}

      <button
        onClick={handleReset}
        className="w-full flex items-center justify-center gap-1.5 py-2 text-10px text-text-secondary hover:text-text-primary bg-background-tertiary rounded-lg transition-colors"
      >
        <RotateCcw size={12} />
        {t("reset")}
      </button>

      <p className="text-9px text-text-muted text-center">
        {t("dragHint")}
      </p>
    </div>
  );
};

export default PiPSection;
