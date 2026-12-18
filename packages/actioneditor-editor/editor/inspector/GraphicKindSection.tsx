/**
 * GraphicKindSection — what the selected graphic *is*, and the settings for it.
 *
 * A shape, an SVG and an emoji are three separate clip kinds in three separate
 * engine maps, but to the person editing they are one thing: the graphic sitting
 * on the canvas. Deciding it should be an emoji instead of a circle used to mean
 * deleting it, going back to the Assets panel, adding a new one and positioning
 * it again. Here it is a switch, and the clip keeps its id, timing, transform
 * and animation across it.
 *
 * The settings below the switch are the Assets panel's, for the kind the clip
 * currently is — the same pickers, pointed at this clip rather than at a new one.
 */

import { PLACEHOLDER_SVG_CONTENT, stickerLibrary } from "@actioneditor/core";
import type { GraphicConversionTarget } from "@actioneditor/core";
import { FileCode, Shapes, Smile } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useTranslations } from "use-intl";
import React, { useCallback } from "react";
import { useProjectStore } from "../../stores/project-store";
import { EmojiQuickGrid, SvgImportButton } from "../graphics/GraphicPickers";
import { ShapeSection } from "./ShapeSection";
import { SVGSection } from "./SVGSection";

/** The Inspector's name for each kind, and the target it converts to. */
const KINDS: ReadonlyArray<{
  id: GraphicConversionTarget;
  icon: LucideIcon;
}> = [
  { id: "shape", icon: Shapes },
  { id: "svg", icon: FileCode },
  { id: "sticker", icon: Smile },
];

interface GraphicKindSectionProps {
  clipId: string;
  /** The kind the Inspector resolved for this clip. */
  kind: GraphicConversionTarget;
}

export const GraphicKindSection: React.FC<GraphicKindSectionProps> = ({
  clipId,
  kind,
}) => {
  const t = useTranslations("inspector.graphicKindSection");
  const convertGraphicClip = useProjectStore(
    (state) => state.convertGraphicClip,
  );
  const updateStickerClip = useProjectStore((state) => state.updateStickerClip);
  const getStickerClip = useProjectStore((state) => state.getStickerClip);
  const getSVGClip = useProjectStore((state) => state.getSVGClip);
  // Subscribed for the re-render, not the value: the clip itself lives in the
  // GraphicsEngine, so a store bump is the only signal that it may have changed.
  useProjectStore((state) => state.project.modifiedAt);

  const stickerClip = kind === "sticker" ? getStickerClip(clipId) : undefined;
  // Still showing the placeholder glyph, so this is the first SVG the clip will
  // hold rather than a replacement — the timeline's `+` drops one here to be
  // filled in.
  const svgIsUnfilled =
    kind === "svg" &&
    getSVGClip(clipId)?.svgContent === PLACEHOLDER_SVG_CONTENT;

  const handleKindChange = useCallback(
    (next: GraphicConversionTarget) => {
      if (next === kind) return;
      convertGraphicClip(clipId, next);
    },
    [clipId, convertGraphicClip, kind],
  );

  const handleEmojiSelect = useCallback(
    (emoji: string) => {
      updateStickerClip(clipId, {
        imageUrl: stickerLibrary.emojiToDataUrl(emoji),
        name: emoji,
        category: "emojis",
      });
    },
    [clipId, updateStickerClip],
  );

  const handleSvgImport = useCallback(
    (svgContent: string) => {
      convertGraphicClip(clipId, "svg", { svgContent });
    },
    [clipId, convertGraphicClip],
  );

  return (
    <div className="space-y-4">
      <div>
        <span className="block text-10px font-medium text-text-muted mb-1.5">
          {t("graphicType")}
        </span>
        <div className="grid grid-cols-3 gap-1 p-1 bg-background-tertiary rounded-lg border border-border">
          {KINDS.map((option) => {
            const isActive = option.id === kind;
            const Icon = option.icon;
            return (
              <button
                key={option.id}
                type="button"
                onClick={() => handleKindChange(option.id)}
                aria-pressed={isActive}
                className={`flex items-center justify-center gap-1.5 py-1.5 rounded-md text-10px transition-colors ${
                  isActive
                    ? "bg-primary text-primary-foreground font-medium"
                    : "text-text-secondary hover:text-text-primary hover:bg-background-secondary"
                }`}
              >
                <Icon size={12} />
                {t(`kinds.${option.id}`)}
              </button>
            );
          })}
        </div>
      </div>

      {kind === "shape" && <ShapeSection clipId={clipId} />}

      {kind === "svg" && (
        <div className="space-y-4">
          <SvgImportButton
            onImport={handleSvgImport}
            label={svgIsUnfilled ? t("importSvgFile") : t("replaceWithSvgFile")}
          />
          <SVGSection clipId={clipId} />
        </div>
      )}

      {kind === "sticker" && (
        <EmojiQuickGrid
          onSelect={handleEmojiSelect}
          selected={stickerClip?.name}
        />
      )}
    </div>
  );
};

export default GraphicKindSection;
