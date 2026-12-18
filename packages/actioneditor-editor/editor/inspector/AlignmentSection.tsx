import React, { useCallback } from "react";
import {
  AlignHorizontalJustifyStart,
  AlignHorizontalJustifyCenter,
  AlignHorizontalJustifyEnd,
  AlignVerticalJustifyStart,
  AlignVerticalJustifyCenter,
  AlignVerticalJustifyEnd,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { useProjectStore } from "../../stores/project-store";

interface AlignmentSectionProps {
  clipId: string;
}

export const AlignmentSection: React.FC<AlignmentSectionProps> = ({
  clipId,
}) => {
  const t = useTranslations("inspector.alignmentSection");
  const { updateClipTransform } = useProjectStore();

  /** Detect clip type to choose the right coordinate system. */
  const getClipInfo = useCallback(() => {
    const { project } = useProjectStore.getState();
    for (const track of project.timeline.tracks) {
      const clip = track.clips.find((c) => c.id === clipId);
      if (clip) {
        return {
          transform: clip.transform ?? { position: { x: 0.5, y: 0.5 } },
          trackType: track.type,
        };
      }
    }
    return {
      transform: { position: { x: 0.5, y: 0.5 } },
      trackType: "video" as string,
    };
  }, [clipId]);

  /**
   * Video/Image clips use pixel offset from center (0 = center).
   * Text/Shape/SVG/Sticker clips use normalized 0–1 (0.5 = center).
   */
  const handleAlign = useCallback(
    (axis: "x" | "y", normalizedValue: number) => {
      const { transform: current, trackType } = getClipInfo();
      const currentPos = current.position ?? { x: 0.5, y: 0.5 };
      const isPixelOffset =
        trackType === "video" || trackType === "image";

      // For pixel-offset clips, 0=center, ±half=edge.
      // For normalized clips, 0=left/top, 0.5=center, 1=right/bottom.
      const value = isPixelOffset ? 0 : normalizedValue;

      updateClipTransform(clipId, {
        position: { ...currentPos, [axis]: value },
      });
    },
    [clipId, updateClipTransform, getClipInfo],
  );

  const handleCenterBoth = useCallback(() => {
    const { trackType } = getClipInfo();
    const isPixelOffset =
      trackType === "video" || trackType === "image";
    updateClipTransform(clipId, {
      position: isPixelOffset ? { x: 0, y: 0 } : { x: 0.5, y: 0.5 },
    });
  }, [clipId, updateClipTransform, getClipInfo]);

  const buttonClass =
    "p-2 rounded-md bg-background-tertiary border border-border hover:border-primary/50 hover:bg-primary/5 transition-all text-text-secondary hover:text-primary";

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="text-10px text-text-muted w-16">{t("horizontal")}</span>
        <div className="flex gap-1">
          <button
            className={buttonClass}
            onClick={() => handleAlign("x", 0)}
            title={t("alignLeft")}
          >
            <AlignHorizontalJustifyStart size={14} />
          </button>
          <button
            className={buttonClass}
            onClick={() => handleAlign("x", 0.5)}
            title={t("centerHorizontally")}
          >
            <AlignHorizontalJustifyCenter size={14} />
          </button>
          <button
            className={buttonClass}
            onClick={() => handleAlign("x", 1)}
            title={t("alignRight")}
          >
            <AlignHorizontalJustifyEnd size={14} />
          </button>
        </div>
      </div>
      <div className="flex items-center gap-2">
        <span className="text-10px text-text-muted w-16">{t("vertical")}</span>
        <div className="flex gap-1">
          <button
            className={buttonClass}
            onClick={() => handleAlign("y", 0)}
            title={t("alignTop")}
          >
            <AlignVerticalJustifyStart size={14} />
          </button>
          <button
            className={buttonClass}
            onClick={() => handleAlign("y", 0.5)}
            title={t("centerVertically")}
          >
            <AlignVerticalJustifyCenter size={14} />
          </button>
          <button
            className={buttonClass}
            onClick={() => handleAlign("y", 1)}
            title={t("alignBottom")}
          >
            <AlignVerticalJustifyEnd size={14} />
          </button>
        </div>
      </div>
      <button
        className="w-full py-1.5 text-10px rounded-md bg-background-tertiary border border-border hover:border-primary/50 hover:bg-primary/5 transition-all text-text-secondary hover:text-primary"
        onClick={handleCenterBoth}
        title={t("centerOnCanvas")}
      >
        {t("centerOnCanvas")}
      </button>
    </div>
  );
};
