import React, { useCallback, useMemo } from "react";
import { useProjectStore } from "../../stores/project-store";
import { useTranslations } from "use-intl";
import {
  getAvailableBlendModes,
  getBlendModeName,
  type BlendMode,
} from "@actioneditor/core";
import {
  LabeledSlider as Slider,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@actioneditor/ui";

interface BlendingSectionProps {
  clipId: string;
}

/** Message key for a blend mode value ("color-dodge" → "colorDodge"). */
const modeKey = (mode: string) =>
  mode.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());

export const BlendingSection: React.FC<BlendingSectionProps> = ({ clipId }) => {
  const t = useTranslations("inspector.blendingSection");
  const {
    getClip,
    getTextClip,
    getShapeClip,
    getSVGClip,
    getStickerClip,
    updateClipBlendMode,
    updateClipBlendOpacity,
    project,
  } = useProjectStore();

  const clip = useMemo(() => {
    const regularClip = getClip(clipId);
    if (regularClip) return regularClip;
    const textClip = getTextClip(clipId);
    if (textClip) return textClip;
    const shapeClip = getShapeClip(clipId);
    if (shapeClip) return shapeClip;
    const svgClip = getSVGClip(clipId);
    if (svgClip) return svgClip;
    const stickerClip = getStickerClip(clipId);
    if (stickerClip) return stickerClip;
    return null;
  }, [
    clipId,
    getClip,
    getTextClip,
    getShapeClip,
    getSVGClip,
    getStickerClip,
    project.modifiedAt,
  ]);

  const blendMode = clip?.blendMode || "normal";
  const blendOpacity = clip?.blendOpacity ?? 100;

  const availableBlendModes = useMemo(() => getAvailableBlendModes(), []);

  const handleBlendModeChange = useCallback(
    (mode: BlendMode) => {
      updateClipBlendMode(clipId, mode);
    },
    [clipId, updateClipBlendMode],
  );

  const handleOpacityChange = useCallback(
    (opacity: number) => {
      updateClipBlendOpacity(clipId, opacity);
    },
    [clipId, updateClipBlendOpacity],
  );

  if (!clip) {
    return (
      <div className="text-center py-8 text-text-muted text-1">
        {t("noClip")}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="space-y-1">
          <span className="text-10px text-text-secondary">{t("blendMode")}</span>
          <Select
            value={blendMode}
            onValueChange={(v) => handleBlendModeChange(v as BlendMode)}
          >
            <SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="bg-background-secondary border-border">
              {availableBlendModes.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {t.has(`modes.${modeKey(mode)}` as never)
                    ? t(`modes.${modeKey(mode)}` as never)
                    : getBlendModeName(mode)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-9px text-text-muted">
            {t.has(`descriptions.${modeKey(blendMode)}` as never)
              ? t(`descriptions.${modeKey(blendMode)}` as never)
              : null}
          </p>
        </div>

        <Slider
          label={t("opacity")}
          value={blendOpacity}
          onChange={handleOpacityChange}
          min={0}
          max={100}
          step={1}
          unit="%"
        />

      {blendMode !== "normal" && (
        <div className="p-2 bg-primary/5 border border-primary/20 rounded-lg">
          <p className="text-9px text-text-muted">
            <span className="text-primary font-medium">{t("tipLabel")}</span>{" "}
            {t("tip")}
          </p>
        </div>
      )}
    </div>
  );
};
