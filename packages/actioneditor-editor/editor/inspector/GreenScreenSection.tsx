import React, { useState, useCallback, useMemo } from "react";
import { Video, Pipette, RefreshCw, Eye, EyeOff, Layers } from "lucide-react";
import { useProjectStore } from "../../stores/project-store";
import type { RGB, ChromaKeySettings } from "@actioneditor/core";
import { useTranslations } from "use-intl";

interface GreenScreenSectionProps {
  clipId: string;
}

const ColorPreview: React.FC<{ color: RGB; onClick?: () => void }> = ({
  color,
  onClick,
}) => {
  const t = useTranslations("inspectorSections.greenScreenSection");
  return (
  <button
    onClick={onClick}
    className="w-8 h-8 rounded-lg border-2 border-border hover:border-primary transition-colors"
    style={{
      backgroundColor: `rgb(${Math.round(color.r * 255)}, ${Math.round(color.g * 255)}, ${Math.round(color.b * 255)})`,
    }}
    title={t("clickToPick")}
  />
  );
};

const ControlSlider: React.FC<{
  label: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
}> = ({ label, value, onChange, min = 0, max = 1, step = 0.01 }) => {
  const percentage = ((value - min) / (max - min)) * 100;

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className="text-10px text-text-secondary">{label}</span>
        <span className="text-10px font-mono text-text-primary bg-background-tertiary px-1.5 py-0.5 rounded border border-border">
          {Math.round(value * 100)}%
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

const ColorPresetButton: React.FC<{
  color: RGB;
  label: string;
  isActive: boolean;
  onClick: () => void;
}> = ({ color, label, isActive, onClick }) => (
  <button
    onClick={onClick}
    className={`flex items-center gap-1.5 px-2 py-1 rounded text-9px transition-colors ${
      isActive
        ? "bg-primary text-primary-foreground"
        : "bg-background-tertiary text-text-muted hover:text-text-primary"
    }`}
  >
    <div
      className="w-3 h-3 rounded-sm border border-border"
      style={{
        backgroundColor: `rgb(${Math.round(color.r * 255)}, ${Math.round(color.g * 255)}, ${Math.round(color.b * 255)})`,
      }}
    />
    {label}
  </button>
);

const COLOR_PRESETS: { color: RGB; id: "green" | "blue" | "magenta" | "cyan" }[] = [
  { color: { r: 0, g: 1, b: 0 }, id: "green" },
  { color: { r: 0, g: 0, b: 1 }, id: "blue" },
  { color: { r: 1, g: 0, b: 1 }, id: "magenta" },
  { color: { r: 0, g: 1, b: 1 }, id: "cyan" },
];

const DEFAULT_SETTINGS: ChromaKeySettings = {
  enabled: false,
  keyColor: { r: 0, g: 1, b: 0 },
  tolerance: 0.3,
  edgeSoftness: 0.1,
  spillSuppression: 0.5,
};

/**
 * Chroma key lives on `clip.effects` as a `chromaKey` effect, not in the
 * ChromaKeyEngine singleton.
 *
 * The engine held per-clip settings that nothing ever read — neither the preview
 * nor the exporter calls `applyChromaKey` — so the panel used to look like it
 * worked while keying nothing, and the settings died with the tab. The
 * `chromaKey` entry in `clip.effects` is applied by VideoEffectsEngine in both
 * the preview and the export path, and `clip.effects` already round-trips
 * through the template. The engine is still used for the eyedropper, which needs
 * its pixel-sampling canvas.
 */
export const GreenScreenSection: React.FC<GreenScreenSectionProps> = ({
  clipId,
}) => {
  const t = useTranslations("inspectorSections.greenScreenSection");
  const project = useProjectStore((state) => state.project);
  const addVideoEffect = useProjectStore((state) => state.addVideoEffect);
  const updateVideoEffect = useProjectStore((state) => state.updateVideoEffect);
  const toggleVideoEffect = useProjectStore((state) => state.toggleVideoEffect);
  const [isPickingColor, setIsPickingColor] = useState(false);

  const effect = useMemo(() => {
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        if (clip.id !== clipId) continue;
        return clip.effects.find((e) => e.type === "chromaKey") ?? null;
      }
    }
    return null;
  }, [project.timeline.tracks, clipId]);

  const settings = useMemo<ChromaKeySettings>(() => {
    if (!effect) return DEFAULT_SETTINGS;
    return {
      ...DEFAULT_SETTINGS,
      ...(effect.params as Partial<ChromaKeySettings>),
      enabled: effect.enabled,
    };
  }, [effect]);

  /** Write one or more params, creating the effect on first use. */
  const patchSettings = useCallback(
    (patch: Partial<Omit<ChromaKeySettings, "enabled">>) => {
      if (effect) {
        updateVideoEffect(clipId, effect.id, patch);
      } else {
        addVideoEffect(clipId, "chromaKey", { ...DEFAULT_SETTINGS, ...patch });
      }
    },
    [effect, clipId, addVideoEffect, updateVideoEffect],
  );

  const handleToggleEnabled = useCallback(() => {
    if (effect) {
      toggleVideoEffect(clipId, effect.id, !effect.enabled);
    } else {
      // A newly added effect is enabled, which is what toggling on means.
      addVideoEffect(clipId, "chromaKey", { ...DEFAULT_SETTINGS });
    }
  }, [effect, clipId, addVideoEffect, toggleVideoEffect]);

  const handleSetKeyColor = useCallback(
    (color: RGB) => patchSettings({ keyColor: color }),
    [patchSettings],
  );

  const handleSetTolerance = useCallback(
    (value: number) => patchSettings({ tolerance: value }),
    [patchSettings],
  );

  const handleSetEdgeSoftness = useCallback(
    (value: number) => patchSettings({ edgeSoftness: value }),
    [patchSettings],
  );

  const handleSetSpillSuppression = useCallback(
    (value: number) => patchSettings({ spillSuppression: value }),
    [patchSettings],
  );

  const handleResetToDefaults = useCallback(() => {
    patchSettings({
      keyColor: DEFAULT_SETTINGS.keyColor,
      tolerance: DEFAULT_SETTINGS.tolerance,
      edgeSoftness: DEFAULT_SETTINGS.edgeSoftness,
      spillSuppression: DEFAULT_SETTINGS.spillSuppression,
    });
  }, [patchSettings]);

  const isActiveColor = (preset: RGB) =>
    Math.abs(settings.keyColor.r - preset.r) < 0.1 &&
    Math.abs(settings.keyColor.g - preset.g) < 0.1 &&
    Math.abs(settings.keyColor.b - preset.b) < 0.1;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 p-2 bg-gradient-to-r from-green-9/20 to-emerald-9/20 rounded-lg border border-green-8/30">
        <Video size={16} className="text-green-11" />
        <div className="flex-1">
          <span className="text-11px font-medium text-text-primary">
            {t("title")}
          </span>
          <p className="text-9px text-text-muted">
            {t("subtitle")}
          </p>
        </div>
        <button
          onClick={handleToggleEnabled}
          className={`p-1.5 rounded transition-colors ${
            settings.enabled
              ? "bg-green-9/30 text-green-11"
              : "bg-background-tertiary text-text-muted hover:text-text-primary"
          }`}
          title={settings.enabled ? t("disableChromaKey") : t("enableChromaKey")}
        >
          {settings.enabled ? <Eye size={14} /> : <EyeOff size={14} />}
        </button>
      </div>

      {settings.enabled && (
        <>
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-10px font-medium text-text-primary">
                {t("keyColor")}
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setIsPickingColor(!isPickingColor)}
                  className={`p-1.5 rounded transition-colors ${
                    isPickingColor
                      ? "bg-primary text-primary-foreground"
                      : "bg-background-tertiary text-text-muted hover:text-text-primary"
                  }`}
                  title={t("pickColor")}
                >
                  <Pipette size={12} />
                </button>
                <ColorPreview color={settings.keyColor} />
              </div>
            </div>

            {isPickingColor && (
              <div className="p-2 bg-primary/10 border border-primary/30 rounded-lg">
                <p className="text-9px text-primary text-center">
                  {t("pickHint")}
                </p>
              </div>
            )}

            <div className="flex flex-wrap gap-1">
              {COLOR_PRESETS.map((preset) => (
                <ColorPresetButton
                  key={preset.id}
                  color={preset.color}
                  label={t(`presets.${preset.id}`)}
                  isActive={isActiveColor(preset.color)}
                  onClick={() => handleSetKeyColor(preset.color)}
                />
              ))}
            </div>
          </div>

          <div className="space-y-3 pt-2 border-t border-border">
            <ControlSlider
              label={t("tolerance")}
              value={settings.tolerance}
              onChange={handleSetTolerance}
            />

            <ControlSlider
              label={t("edgeSoftness")}
              value={settings.edgeSoftness}
              onChange={handleSetEdgeSoftness}
            />

            <ControlSlider
              label={t("spillSuppression")}
              value={settings.spillSuppression}
              onChange={handleSetSpillSuppression}
            />
          </div>

          <div className="flex items-center gap-2 pt-2 border-t border-border">
            <button
              onClick={handleResetToDefaults}
              className="flex-1 flex items-center justify-center gap-1.5 py-2 text-10px text-text-secondary hover:text-text-primary bg-background-tertiary rounded-lg transition-colors"
            >
              <RefreshCw size={12} />
              {t("resetToDefaults")}
            </button>
          </div>

          <div className="flex items-center gap-2 p-2 bg-background-tertiary rounded-lg">
            <Layers size={12} className="text-text-muted" />
            <p className="text-9px text-text-muted flex-1">
              {t("placeBelow")}
            </p>
          </div>
        </>
      )}

      {!settings.enabled && (
        <div className="text-center py-4">
          <Video
            size={24}
            className="mx-auto mb-2 text-text-muted opacity-50"
          />
          <p className="text-10px text-text-muted">
            {t("enableHint")}
          </p>
          <button
            onClick={handleToggleEnabled}
            className="mt-2 px-4 py-1.5 text-10px bg-green-9/20 text-green-11 hover:bg-green-10/30 rounded-lg transition-colors"
          >
            {t("enable")}
          </button>
        </div>
      )}
    </div>
  );
};

export default GreenScreenSection;
