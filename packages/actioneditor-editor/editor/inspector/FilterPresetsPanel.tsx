import React, { useState, useCallback, useMemo } from "react";
import { useTranslations } from "use-intl";
import { Film, Camera, Moon, Palette, Wand2, Check } from "lucide-react";
import { Slider } from "@actioneditor/ui";
import { useProjectStore } from "../../stores/project-store";
import { useUIStore } from "../../stores/ui-store";
import { toast } from "../../stores/notification-store";
import { initializeEffectsBridge } from "../../bridges/effects-bridge";
import { usePresetList } from "./usePresetList";
import {
  filterPresetRegistry,
  FILTER_CATEGORIES,
  buildFilterPresetEffects,
  getFilterPresetEffectIds,
  matchFilterPreset,
  FILTER_PRESET_ID_PARAM,
  FILTER_PRESET_INTENSITY_PARAM,
  scaleFilterEffectParams,
  type FilterPreset,
  type FilterCategory,
} from "@actioneditor/core";

const CATEGORY_ICONS: Record<string, React.ElementType> = {
  cinematic: Film,
  vintage: Camera,
  mood: Moon,
  color: Palette,
  stylized: Wand2,
};

interface PresetCardProps {
  preset: FilterPreset;
  isApplied: boolean;
  onApply: () => void;
}

type FilterT = ReturnType<typeof useTranslations<"inspectorEffects.filterPresetsPanel">>;

/** The preset's name in the page's language; the data stays English and keyed by id. */
const presetName = (t: FilterT, preset: FilterPreset): string =>
  t.has(`presets.${preset.id}.name` as never)
    ? t(`presets.${preset.id}.name` as never)
    : preset.name;

const PresetCard: React.FC<PresetCardProps> = ({
  preset,
  isApplied,
  onApply,
}) => {
  const t = useTranslations("inspectorEffects.filterPresetsPanel");
  const [isHovered, setIsHovered] = useState(false);

  return (
    <button
      onClick={onApply}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      className={`relative w-full p-3 rounded-lg border transition-all text-left ${
        isApplied
          ? "border-primary bg-primary/10"
          : "border-border bg-background-tertiary hover:border-primary/50"
      }`}
    >
      <div className="flex items-start justify-between">
        <div className="flex-1">
          <div className="flex items-center gap-2">
            <span className="text-11px font-medium text-text-primary">
              {presetName(t, preset)}
            </span>
            {isApplied && <Check size={12} className="text-primary" />}
          </div>
          <p className="text-9px text-text-muted mt-0.5">
            {t.has(`presets.${preset.id}.description` as never)
              ? t(`presets.${preset.id}.description` as never)
              : preset.description}
          </p>
        </div>
      </div>
      <div className="mt-2 flex gap-1 flex-wrap">
        {preset.effects.slice(0, 3).map((effect, index) => (
          <span
            key={index}
            className="px-1.5 py-0.5 text-8px bg-background-secondary rounded text-text-muted"
          >
            {t.has(`effectTypes.${effect.type}` as never)
              ? t(`effectTypes.${effect.type}` as never)
              : effect.type}
          </span>
        ))}
        {preset.effects.length > 3 && (
          <span className="px-1.5 py-0.5 text-8px bg-background-secondary rounded text-text-muted">
            +{preset.effects.length - 3}
          </span>
        )}
      </div>
      {isHovered && !isApplied && (
        <div className="absolute inset-0 flex items-center justify-center bg-background-tertiary/80 rounded-lg">
          <span className="text-10px text-primary font-medium">
            {t("clickToApply")}
          </span>
        </div>
      )}
    </button>
  );
};

interface FilterPresetsPanelProps {
  clipId?: string;
  /**
   * Drops the standalone title card, for hosts that already label the panel —
   * the Inspector renders it inside its own "Filter Presets" section.
   */
  showHeader?: boolean;
}

export const FilterPresetsPanel: React.FC<FilterPresetsPanelProps> = ({
  clipId,
  showHeader = true,
}) => {
  const selectedClipIds = useUIStore((state) => state.getSelectedClipIds());
  const addVideoEffect = useProjectStore((state) => state.addVideoEffect);
  const getVideoEffects = useProjectStore((state) => state.getVideoEffects);
  const updateVideoEffect = useProjectStore((state) => state.updateVideoEffect);
  const removeVideoEffect = useProjectStore((state) => state.removeVideoEffect);
  const modifiedAt = useProjectStore((state) => state.project.modifiedAt);
  const t = useTranslations("inspectorEffects.filterPresetsPanel");

  const [selectedCategory, setSelectedCategory] =
    useState<FilterCategory>("cinematic");

  const targetClipId = clipId || selectedClipIds[0];
  // Built-in looks, then the ones installed preset packs added.
  const allPresets = usePresetList(filterPresetRegistry);
  const presets = useMemo(
    () => allPresets.filter((preset) => preset.category === selectedCategory),
    [allPresets, selectedCategory],
  );

  // Read back off the clip rather than remembering the last click, so the panel
  // follows the selection instead of describing whichever clip was edited last.
  const applied = useMemo(
    () => (targetClipId ? matchFilterPreset(getVideoEffects(targetClipId)) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetClipId, getVideoEffects, modifiedAt],
  );
  const appliedPresetId = applied?.preset.id ?? null;
  const intensityValue = Math.round((applied?.intensity ?? 1) * 100);

  const handleApplyPreset = useCallback(
    async (preset: FilterPreset) => {
      if (!targetClipId) return;

      await initializeEffectsBridge();

      // Only the outgoing preset goes; effects the user added in Video Effects
      // are theirs and stay, with the new preset grading on top of them.
      getFilterPresetEffectIds(getVideoEffects(targetClipId)).forEach((id) => {
        removeVideoEffect(targetClipId, id);
      });

      buildFilterPresetEffects(preset).forEach((effect) => {
        addVideoEffect(targetClipId, effect.type, effect.params);
      });

      toast.success(
        t("toastApplied"),
        t("toastAppliedBody", { name: presetName(t, preset) }),
      );
    },
    [targetClipId, addVideoEffect, getVideoEffects, removeVideoEffect, t],
  );

  const handleIntensityChange = useCallback(
    (percent: number) => {
      if (!targetClipId || !applied) return;

      const intensity = percent / 100;
      applied.preset.effects.forEach((filterEffect, index) => {
        updateVideoEffect(targetClipId, applied.effectIds[index], {
          ...scaleFilterEffectParams(filterEffect, intensity),
          [FILTER_PRESET_ID_PARAM]: applied.preset.id,
          [FILTER_PRESET_INTENSITY_PARAM]: intensity,
        });
      });
    },
    [targetClipId, applied, updateVideoEffect],
  );

  const handleRemovePreset = useCallback(async () => {
    if (!targetClipId) return;

    await initializeEffectsBridge();

    getFilterPresetEffectIds(getVideoEffects(targetClipId)).forEach((id) => {
      removeVideoEffect(targetClipId, id);
    });

    toast.info(t("toastRemoved"));
  }, [targetClipId, getVideoEffects, removeVideoEffect, t]);

  if (!targetClipId) {
    return (
      <div className="p-4 text-center">
        <Palette size={24} className="mx-auto mb-2 text-text-muted" />
        <p className="text-10px text-text-muted">
          {t("selectClip")}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {showHeader && (
        <div className="flex items-center gap-2 p-2 bg-primary/10 rounded-lg border border-primary/30">
          <Palette size={16} className="text-primary" />
          <div>
            <span className="text-11px font-medium text-text-primary">
              {t("title")}
            </span>
            <p className="text-9px text-text-muted">{t("subtitle")}</p>
          </div>
        </div>
      )}

      <div className="flex gap-1 overflow-x-auto pb-1">
        {FILTER_CATEGORIES.map((category) => {
          const Icon = CATEGORY_ICONS[category.id] || Palette;
          return (
            <button
              key={category.id}
              onClick={() => setSelectedCategory(category.id as FilterCategory)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-10px whitespace-nowrap transition-colors ${
                selectedCategory === category.id
                  ? "bg-primary text-primary-foreground font-medium"
                  : "bg-background-tertiary text-text-secondary hover:text-text-primary"
              }`}
            >
              <Icon size={12} />
              {t.has(`categories.${category.id}` as never)
                ? t(`categories.${category.id}` as never)
                : category.name}
            </button>
          );
        })}
      </div>

      <div className="space-y-2 max-h-64 overflow-y-auto">
        {presets.map((preset) => (
          <PresetCard
            key={preset.id}
            preset={preset}
            isApplied={appliedPresetId === preset.id}
            onApply={() => handleApplyPreset(preset)}
          />
        ))}
      </div>

      {appliedPresetId && (
        <div className="space-y-3 p-3 bg-background-tertiary rounded-lg">
          <div className="flex items-center justify-between">
            <span className="text-10px text-text-secondary">{t("intensity")}</span>
            <span className="text-10px font-mono text-text-primary">
              {intensityValue}%
            </span>
          </div>
          <Slider
            min={0}
            max={100}
            step={1}
            value={[intensityValue]}
            onValueChange={(value) => handleIntensityChange(value[0])}
          />
          <button
            onClick={handleRemovePreset}
            className="w-full py-2 text-10px text-red-11 hover:text-red-11 bg-red-9/10 rounded-lg transition-colors"
          >
            {t("remove")}
          </button>
        </div>
      )}

      <p className="text-9px text-text-muted text-center">
        {t("summary", {
          presets: allPresets.length,
          categories: FILTER_CATEGORIES.length,
        })}
      </p>
    </div>
  );
};

export default FilterPresetsPanel;
