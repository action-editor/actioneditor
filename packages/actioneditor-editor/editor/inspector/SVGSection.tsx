import React, { useCallback, useMemo } from "react";
import { Hand } from "lucide-react";
import { useTranslations } from "use-intl";
import { useProjectStore } from "../../stores/project-store";
import { assetUrl } from "@actioneditor/core/utils/asset-origin";
import type { GraphicAnimation, GraphicAnimationType } from "@actioneditor/core";
import { usePresetList } from "./usePresetList";
import {
  svgAnimationFromPreset,
  svgAnimationPresetRegistry,
  WHITEBOARD_HAND_SKINS,
  WHITEBOARD_OVERLAY_TOOLS,
  overlayToolFromHandStyle,
} from "@actioneditor/core";
import {
  LabeledSlider as Slider,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@actioneditor/ui";

const ColorPicker: React.FC<{
  label: string;
  value: string;
  onChange: (color: string) => void;
}> = ({ label, value, onChange }) => (
  <div className="flex items-center justify-between">
    <span className="text-10px text-text-secondary">{label}</span>
    <div className="flex items-center gap-2">
      <input
        type="color"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-6 h-6 rounded border border-border cursor-pointer"
      />
      <span className="text-10px font-mono text-text-muted uppercase">
        {value}
      </span>
    </div>
  </div>
);


interface SVGSectionProps {
  clipId: string;
}

export const SVGSection: React.FC<SVGSectionProps> = ({ clipId }) => {
  const t = useTranslations("inspectorPanels.svgSection");
  const animationLabel = (preset: { value: string; label: string }) =>
    t.has(`animations.${preset.value}` as never)
      ? t(`animations.${preset.value}` as never)
      : preset.label;
  const handSkinLabel = (skin: { id: string; label: string }) =>
    t.has(`handSkins.${skin.id}` as never)
      ? t(`handSkins.${skin.id}` as never)
      : skin.label;
  const { getSVGClipById, updateSVGClip, project } = useProjectStore();
  // The built-in animation types, then the timed variants preset packs added.
  // A built-in's value is its type; a pack entry's is its own owner/name id.
  const animationPresets = usePresetList(svgAnimationPresetRegistry);
  const ANIMATION_PRESETS = useMemo(
    () =>
      animationPresets.map((preset) => ({
        value: preset.id,
        label: preset.name,
        description: preset.description,
      })),
    [animationPresets],
  );
  /**
   * The animation a picker value stands for. A built-in type keeps the clip's
   * current timing, as it always has; a pack entry brings its own type,
   * duration and easing, copied into the clip so nothing refers back to the
   * pack.
   */
  const animationFor = useCallback(
    (value: string, current: GraphicAnimation | undefined): GraphicAnimation => {
      const preset = svgAnimationPresetRegistry.get(value);
      if (preset && !svgAnimationPresetRegistry.isBuiltin(value)) {
        return svgAnimationFromPreset(preset);
      }
      return {
        type: value as GraphicAnimationType,
        duration: current?.duration || 0.5,
        easing: current?.easing || "ease-out",
      };
    },
    [],
  );

  const svgClip = useMemo(
    () => getSVGClipById(clipId),
    [clipId, getSVGClipById, project.modifiedAt],
  );

  const colorStyle = svgClip?.colorStyle || {
    colorMode: "none" as const,
    tintColor: "#ffffff",
    tintOpacity: 1,
  };

  const entryAnimation = svgClip?.entryAnimation;
  const exitAnimation = svgClip?.exitAnimation;
  const handEnabled = !!svgClip?.hand?.enabled;
  const handStyle = svgClip?.hand?.style || "realistic-hand";
  const handTool = overlayToolFromHandStyle(handStyle);

  const handleColorModeChange = useCallback(
    (mode: "none" | "tint" | "replace") => {
      if (!svgClip) {
        console.warn(`[SVGSection] No SVG clip found for ${clipId}`);
        return;
      }
      const newColorStyle = {
        ...colorStyle,
        colorMode: mode,
      };
      updateSVGClip(clipId, {
        colorStyle: newColorStyle,
      });
    },
    [clipId, svgClip, colorStyle, updateSVGClip],
  );

  const handleTintColorChange = useCallback(
    (color: string) => {
      if (!svgClip) return;
      updateSVGClip(clipId, {
        colorStyle: {
          ...colorStyle,
          tintColor: color,
        },
      });
    },
    [clipId, svgClip, colorStyle, updateSVGClip],
  );

  const handleTintOpacityChange = useCallback(
    (opacity: number) => {
      if (!svgClip) return;
      updateSVGClip(clipId, {
        colorStyle: {
          ...colorStyle,
          tintOpacity: opacity,
        },
      });
    },
    [clipId, svgClip, colorStyle, updateSVGClip],
  );

  const handleEntryAnimationChange = useCallback(
    (type: string) => {
      if (!svgClip) {
        console.warn(`[SVGSection] No SVG clip found for ${clipId}`);
        return;
      }
      const animation = animationFor(type, entryAnimation);
      updateSVGClip(clipId, { entryAnimation: animation });
    },
    [clipId, svgClip, entryAnimation, updateSVGClip, animationFor],
  );

  const handleHandEnabledChange = useCallback(
    (enabled: boolean) => {
      if (!svgClip) return;
      updateSVGClip(clipId, {
        hand: {
          enabled,
          style: svgClip.hand?.style || "realistic-hand",
        },
      });
    },
    [clipId, svgClip, updateSVGClip],
  );

  const handleHandStyleChange = useCallback(
    (style: string) => {
      if (!svgClip) return;
      updateSVGClip(clipId, {
        hand: { enabled: true, style },
      });
    },
    [clipId, svgClip, updateSVGClip],
  );

  const handleExitAnimationChange = useCallback(
    (type: string) => {
      if (!svgClip) return;
      const animation = animationFor(type, exitAnimation);
      updateSVGClip(clipId, { exitAnimation: animation });
    },
    [clipId, svgClip, exitAnimation, updateSVGClip, animationFor],
  );

  const handleEntryDurationChange = useCallback(
    (duration: number) => {
      if (!svgClip || !entryAnimation) return;
      updateSVGClip(clipId, {
        entryAnimation: { ...entryAnimation, duration },
      });
    },
    [clipId, svgClip, entryAnimation, updateSVGClip],
  );

  const handleExitDurationChange = useCallback(
    (duration: number) => {
      if (!svgClip || !exitAnimation) return;
      updateSVGClip(clipId, {
        exitAnimation: { ...exitAnimation, duration },
      });
    },
    [clipId, svgClip, exitAnimation, updateSVGClip],
  );

  const handleSVGContentChange = useCallback(
    (content: string) => {
      if (!svgClip) return;
      updateSVGClip(clipId, { svgContent: content });
    },
    [clipId, svgClip, updateSVGClip],
  );

  if (!svgClip) {
    return (
      <div className="text-center py-8 text-text-muted text-1">
        {t("noClip")}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="space-y-3">
        <span className="text-10px font-medium text-text-secondary">
          {t("source")}
        </span>
        <textarea
          value={svgClip.svgContent}
          onChange={(e) => handleSVGContentChange(e.target.value)}
          className="w-full h-32 px-3 py-2 bg-background-tertiary border border-border rounded-lg text-9px font-mono text-text-primary resize-y focus:outline-none focus:border-primary"
          placeholder="<svg>...</svg>"
          spellCheck={false}
        />
        <p className="text-9px text-text-muted">
          {t("sourceHint")}
        </p>
      </div>

      <div className="space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-10px text-text-secondary">{t("mode")}</span>
            <div className="flex gap-1">
              {(["none", "tint", "replace"] as const).map((mode) => (
                <button
                  key={mode}
                  onClick={() => handleColorModeChange(mode)}
                  className={`px-2 py-1 text-9px rounded capitalize transition-colors ${
                    colorStyle.colorMode === mode
                      ? "bg-primary text-primary-foreground"
                      : "bg-background-tertiary border border-border text-text-secondary hover:text-text-primary"
                  }`}
                >
                  {t(`modes.${mode}`)}
                </button>
              ))}
            </div>
          </div>

          {colorStyle.colorMode !== "none" && (
            <>
              <ColorPicker
                label={t("color")}
                value={colorStyle.tintColor || "#ffffff"}
                onChange={handleTintColorChange}
              />
              <Slider
                label={t("opacity")}
                value={colorStyle.tintOpacity || 1}
                onChange={handleTintOpacityChange}
                min={0}
                max={1}
                step={0.1}
              />
            </>
          )}
        </div>

      <div className="space-y-3">
        <span className="text-10px font-medium text-text-secondary">
          {t("entryAnimation")}
        </span>
        <Select
          value={entryAnimation?.type || "none"}
          onValueChange={(v) => handleEntryAnimationChange(v)}
        >
          <SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-background-secondary border-border">
            {ANIMATION_PRESETS.map((preset) => (
              <SelectItem key={preset.value} value={preset.value}>
                {animationLabel(preset)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {entryAnimation && entryAnimation.type !== "none" && (
          <Slider
            label={t("duration")}
            value={entryAnimation.duration}
            onChange={handleEntryDurationChange}
            min={0.1}
            max={entryAnimation.type === "draw" ? 10 : 3}
            step={0.1}
          />
        )}

        {entryAnimation?.type === "draw" && (
          <div className="space-y-2 pt-1 border-t border-border">
            <label className="flex items-center justify-between text-10px text-text-secondary">
              <span className="flex items-center gap-1">
                <Hand className="w-3 h-3" />
                {t("handOverlay")}
              </span>
              <span className="relative inline-flex items-center cursor-pointer">
                <input
                  type="checkbox"
                  className="sr-only peer"
                  checked={handEnabled}
                  onChange={(e) => handleHandEnabledChange(e.target.checked)}
                />
                <span className="w-7 h-4 bg-border rounded-full peer peer-checked:bg-primary transition-colors after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:bg-white after:rounded-full after:h-3 after:w-3 after:transition-transform peer-checked:after:translate-x-3 after:shadow-sm" />
              </span>
            </label>
            {handEnabled && (
              <div className="space-y-2">
                <div className="grid grid-cols-4 gap-1">
                  {WHITEBOARD_OVERLAY_TOOLS.map((tool) => (
                    <button
                      key={tool}
                      type="button"
                      onClick={() =>
                        handleHandStyleChange(tool === "hand" ? "realistic-hand" : tool)
                      }
                      className={`text-9px capitalize px-1 py-1 rounded border transition-colors ${
                        handTool === tool
                          ? "border-primary bg-primary/10 text-primary font-medium"
                          : "border-border bg-background-tertiary text-text-muted hover:border-primary/50"
                      }`}
                    >
                      {t(`tools.${tool}`)}
                    </button>
                  ))}
                </div>
                {handTool === "hand" && (
                  <div className="grid grid-cols-3 gap-1.5">
                    {WHITEBOARD_HAND_SKINS.map((h) => {
                      const selected = handStyle === h.id;
                      return (
                        <button
                          key={h.id}
                          type="button"
                          onClick={() => handleHandStyleChange(h.id)}
                          title={handSkinLabel(h)}
                          className={`relative flex flex-col items-center gap-0.5 p-1 rounded-md border transition-colors ${
                            selected
                              ? "border-primary ring-1 ring-primary/40 bg-primary/5"
                              : "border-border bg-background-tertiary hover:border-primary/50"
                          }`}
                        >
                          <span className="w-full aspect-square rounded bg-background-secondary flex items-center justify-center overflow-hidden">
                            <img
                              src={assetUrl(`/whiteboard-hands/${h.id}.png`)}
                              alt={handSkinLabel(h)}
                              className="max-w-full max-h-full object-contain"
                            />
                          </span>
                          <span className="text-8px text-text-muted leading-tight">
                            {handSkinLabel(h)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="space-y-4">
        <span className="text-10px font-medium text-text-secondary">
          {t("exitAnimation")}
        </span>
        <Select
          value={exitAnimation?.type || "none"}
          onValueChange={(v) => handleExitAnimationChange(v as GraphicAnimationType)}
        >
          <SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-background-secondary border-border">
            {ANIMATION_PRESETS.map((preset) => (
              <SelectItem key={preset.value} value={preset.value}>
                {animationLabel(preset)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {exitAnimation && exitAnimation.type !== "none" && (
          <Slider
            label={t("duration")}
            value={exitAnimation.duration}
            onChange={handleExitDurationChange}
            min={0.1}
            max={3}
            step={0.1}
          />
        )}
      </div>
    </div>
  );
};
