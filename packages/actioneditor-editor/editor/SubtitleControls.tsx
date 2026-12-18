/**
 * SubtitleControls — reusable caption/subtitle style controls.
 *
 * Renders preset swatches, animation, font family/size, colors, and a live
 * mini preview. Emits partial patches so callers can merge into their own
 * scoped state. Shared by the pipeline drawer's Generate tab (pipeline-wide
 * caption settings) and any other surface that edits a `SubtitleSettings`.
 */

import React, { useEffect, useId, useMemo, useState } from "react";
import { useTranslations } from "use-intl";
import { onCaptionAnimationsChanged, onCaptionStylesChanged } from "@actioneditor/core";
import {
  type SubtitleSettings as SubtitleSettingsType,
  PRESET_HIGHLIGHT_COLORS,
  FONT_SCALE_OPTIONS,
  getColorsFromPreset,
  listCaptionPresets,
  listPipelineAnimationStyles,
} from "@/lib/caption/subtitle-builder";
import { useFontCategories } from "@/lib/fonts/use-font-categories";

/** Re-render when something is added to or taken from a core registry. */
function useRegistryVersion(subscribe: (fn: () => void) => () => void): number {
  const [version, setVersion] = useState(0);
  useEffect(() => subscribe(() => setVersion((v) => v + 1)), [subscribe]);
  return version;
}

export const SubtitleControls: React.FC<{
  settings: SubtitleSettingsType;
  onPatch: (patch: Partial<SubtitleSettingsType>) => void;
}> = ({ settings, onPatch }) => {
  const t = useTranslations("editorDialogs.subtitleControls");
  const fieldId = useId();
  // The looks and animations of core's registries: the built-in ones, then any
  // a plugin registered. This file kept to the six built-in looks, so a
  // registered look could be applied in the inspector and not chosen here.
  const looksVersion = useRegistryVersion(onCaptionStylesChanged);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the version is the registry's change signal
  const presets = useMemo(() => listCaptionPresets(), [looksVersion]);
  const animationsVersion = useRegistryVersion(onCaptionAnimationsChanged);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the version is the registry's change signal
  const animationStyles = useMemo(() => listPipelineAnimationStyles(), [animationsVersion]);
  const presetFont = presets.find((p) => p.id === settings.presetId)?.style.font?.family ?? "Open Sans";
  const fontCategories = useFontCategories();
  const label = (key: string, fallback: string) =>
    t.has(key as never) ? t(key as never) : fallback;
  const selectPreset = (presetId: string) => {
    const colors = getColorsFromPreset(presetId);
    onPatch({
      presetId,
      textColor: colors.textColor,
      highlightColor: colors.highlightColor,
      backgroundColor: colors.backgroundColor,
      backgroundOpacity: colors.backgroundOpacity,
      animationStyle: colors.animationStyle,
    });
  };
  return (
    <div className="space-y-3">
      {/* Preset swatches */}
      <div>
        <span id={`${fieldId}-preset`} className="text-10px font-medium text-text-secondary mb-1.5 block">{t("stylePreset")}</span>
        <div role="group" aria-labelledby={`${fieldId}-preset`} className="grid grid-cols-3 gap-1.5">
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => selectPreset(preset.id)}
              className={`flex flex-col items-center gap-1 p-1.5 rounded-md border transition-all ${
                settings.presetId === preset.id
                  ? "border-primary bg-primary/10 shadow-sm"
                  : "border-border hover:border-primary/30 bg-background-secondary"
              }`}
              title={label(`presets.${preset.id}`, preset.name)}
            >
              <div
                className="w-full h-5 rounded flex items-center justify-center text-7px font-bold tracking-wide overflow-hidden"
                style={{
                  backgroundColor: preset.preview.bg,
                  color: preset.preview.text,
                  border: preset.preview.bg === "transparent" ? "1px solid var(--gray-a6)" : "none",
                }}
              >
                <span>{t("swatchHello")} </span>
                <span style={{ color: preset.preview.accent }}>{t("swatchWorld")}</span>
              </div>
              <span className="text-8px text-text-muted">{label(`presets.${preset.id}`, preset.name)}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Animation style */}
      <div>
        <label htmlFor={`${fieldId}-animation`} className="text-10px font-medium text-text-secondary mb-1 block">{t("animation")}</label>
        <select
          id={`${fieldId}-animation`}
          value={settings.animationStyle}
          onChange={(e) => onPatch({ animationStyle: e.target.value })}
          className="w-full rounded-md border border-border bg-background-secondary text-1 text-text-primary px-2.5 py-1.5 focus:border-primary focus:ring-1 focus:ring-primary"
        >
          {animationStyles.map((s) => (
            <option key={s.value} value={s.value}>{label(`animations.${s.value}`, s.label)}</option>
          ))}
        </select>
      </div>

      {/* Font Family */}
      <div>
        <label htmlFor={`${fieldId}-font`} className="text-10px font-medium text-text-secondary mb-1 block">{t("font")}</label>
        <select
          id={`${fieldId}-font`}
          value={settings.fontFamily ?? ""}
          onChange={(e) => onPatch({ fontFamily: e.target.value || undefined })}
          className="w-full rounded-md border border-border bg-background-secondary text-1 text-text-primary px-2.5 py-1.5 focus:border-primary focus:ring-1 focus:ring-primary"
          style={{ fontFamily: settings.fontFamily || undefined }}
        >
          <option value="">{t("presetDefault", { font: presetFont })}</option>
          {Object.entries(fontCategories).map(([category, fonts]) => (
            <optgroup key={category} label={category}>
              {fonts.map((font: string) => (
                <option key={font} value={font} style={{ fontFamily: font }}>{font}</option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>

      {/* Font Size Scale */}
      <div>
        <span id={`${fieldId}-size`} className="text-10px font-medium text-text-secondary mb-1 block">{t("fontSize")}</span>
        <div role="group" aria-labelledby={`${fieldId}-size`} className="flex gap-1">
          {FONT_SCALE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => onPatch({ fontScale: opt.value })}
              className={`flex-1 px-1 py-1.5 rounded-md text-10px font-semibold border transition-all ${
                (settings.fontScale ?? 1.0) === opt.value
                  ? "bg-primary text-primary-foreground border-primary shadow-sm"
                  : "bg-background-secondary text-text-secondary border-border hover:border-primary/30 hover:text-primary"
              }`}
              title={label(`sizes.${opt.label}`, opt.description)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Color customization */}
      <div role="group" aria-labelledby={`${fieldId}-colors`} className="space-y-2">
        <span id={`${fieldId}-colors`} className="text-10px font-medium text-text-secondary block">{t("colors")}</span>

        {/* Text color */}
        <div className="flex items-center justify-between">
          <span className="text-10px text-text-muted">{t("text")}</span>
          <div className="flex items-center gap-1.5">
            <input
              type="color"
              value={settings.textColor}
              onChange={(e) => onPatch({ textColor: e.target.value })}
              className="w-6 h-6 rounded border border-border cursor-pointer bg-transparent"
            />
            <span className="text-9px font-mono text-text-muted uppercase w-14 text-right">{settings.textColor}</span>
          </div>
        </div>

        {/* Highlight color with swatches */}
        <div className="flex items-center justify-between">
          <span className="text-10px text-text-muted">{t("highlight")}</span>
          <div className="flex items-center gap-1.5">
            <input
              type="color"
              value={settings.highlightColor}
              onChange={(e) => onPatch({ highlightColor: e.target.value })}
              className="w-6 h-6 rounded border border-border cursor-pointer bg-transparent"
            />
            <span className="text-9px font-mono text-text-muted uppercase w-14 text-right">{settings.highlightColor}</span>
          </div>
        </div>
        <div className="flex gap-1 pl-14">
          {PRESET_HIGHLIGHT_COLORS.map((color) => (
            <button
              key={color}
              type="button"
              onClick={() => onPatch({ highlightColor: color })}
              className={`w-4 h-4 rounded-full border-2 transition-transform hover:scale-110 ${
                settings.highlightColor === color
                  ? "border-primary scale-110"
                  : "border-border"
              }`}
              style={{ backgroundColor: color }}
              title={color}
            />
          ))}
        </div>

        {/* Background color + opacity */}
        <div className="flex items-center justify-between">
          <span className="text-10px text-text-muted">{t("background")}</span>
          <div className="flex items-center gap-1.5">
            <input
              type="color"
              value={settings.backgroundColor}
              onChange={(e) => onPatch({ backgroundColor: e.target.value })}
              className="w-6 h-6 rounded border border-border cursor-pointer bg-transparent"
            />
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(settings.backgroundOpacity * 100)}
              onChange={(e) => onPatch({ backgroundOpacity: parseInt(e.target.value) / 100 })}
              className="w-14 h-1 accent-primary"
            />
            <span className="text-9px text-text-muted w-7 text-right">{Math.round(settings.backgroundOpacity * 100)}%</span>
          </div>
        </div>
      </div>

      {/* Mini preview */}
      <div className="rounded-md overflow-hidden border border-border">
        <div className="relative bg-background-primary h-14 flex items-end justify-center pb-2">
          <div
            className="px-3 py-1 rounded font-bold"
            style={{
              backgroundColor: `${settings.backgroundColor}${Math.round(settings.backgroundOpacity * 255).toString(16).padStart(2, "0")}`,
              color: settings.textColor,
              fontSize: `${Math.round(11 * (settings.fontScale ?? 1.0))}px`,
              fontFamily: settings.fontFamily || presetFont,
            }}
          >
            <span>{t("previewHello")} </span>
            <span style={{ color: settings.highlightColor }}>{t("previewBeautiful")}</span>
            <span> {t("previewWorld")}</span>
          </div>
        </div>
      </div>
    </div>
  );
};
