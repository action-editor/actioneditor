import React from "react";
import { useTranslations } from "use-intl";
import {
  Layers,
  Trash2,
  Shapes,
  Type,
} from "lucide-react";
import type {
  ShapeClip,
  SVGClip,
  StickerClip,
  LottieClip,
  PluginClip,
  TextClip,
} from "@actioneditor/core";
import { useProjectStore } from "../../stores/project-store";
import { shortcutLabel } from "../../services/keyboard-shortcuts";
import { ClipMoveMenuItems } from "./ClipMoveMenu";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuLabel,
} from "@actioneditor/ui";

type GraphicsClipType = ShapeClip | SVGClip | StickerClip | LottieClip | PluginClip | TextClip;

interface GraphicsClipContextMenuProps {
  clip: GraphicsClipType;
  clipType: "shape" | "svg" | "sticker" | "emoji" | "lottie" | "plugin" | "text";
  onClose?: () => void;
  onDelete?: () => void;
  onDuplicate?: () => void;
}

export const GraphicsClipContextMenu: React.FC<GraphicsClipContextMenuProps> = ({
  clip,
  clipType,
  onClose,
  onDelete,
  onDuplicate,
}) => {
  const t = useTranslations("timeline.clipContextMenu");
  const {
    deleteShapeClip,
    deleteSVGClip,
    deleteStickerClip,
    deleteLottieClip,
    deletePluginClip,
    deleteTextClip,
  } = useProjectStore();

  const handleDelete = () => {
    if (onDelete) {
      onDelete();
    } else {
      switch (clipType) {
        case "shape":
          deleteShapeClip(clip.id);
          break;
        case "svg":
          deleteSVGClip(clip.id);
          break;
        case "sticker":
        case "emoji":
          deleteStickerClip(clip.id);
          break;
        case "lottie":
          deleteLottieClip(clip.id);
          break;
        case "plugin":
          deletePluginClip(clip.id);
          break;
        case "text":
          deleteTextClip(clip.id);
          break;
      }
    }
    onClose?.();
  };

  const handleDuplicate = () => {
    onDuplicate?.();
    onClose?.();
  };

  const getClipTypeLabel = () => {
    switch (clipType) {
      case "shape":
        return t("graphicClipTypes.shape");
      case "svg":
        return t("graphicClipTypes.svg");
      case "sticker":
        return t("graphicClipTypes.sticker");
      case "emoji":
        return t("graphicClipTypes.emoji");
      case "lottie":
        return t("graphicClipTypes.lottie");
      case "text":
        return t("graphicClipTypes.text");
      default:
        return t("graphicClipTypes.graphics");
    }
  };

  const getClipTypeIcon = () => {
    switch (clipType) {
      case "text":
        return <Type className="mr-2 h-3 w-3 text-amber-11" />;
      default:
        return <Shapes className="mr-2 h-3 w-3 text-green-11" />;
    }
  };

  return (
    <ContextMenuContent className="min-w-ui-200">
      <ContextMenuLabel className="flex items-center text-10px text-text-muted">
        {getClipTypeIcon()}
        {getClipTypeLabel()}
      </ContextMenuLabel>
      <ContextMenuSeparator />

      {onDuplicate && (
        <>
          <ContextMenuItem onClick={handleDuplicate}>
            <Layers className="mr-2 h-4 w-4" />
            {t("duplicate")}
            <ContextMenuShortcut>{shortcutLabel("editing.duplicate")}</ContextMenuShortcut>
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      )}

      <ClipMoveMenuItems
        clipId={clip.id}
        name={
          clipType === "text" && "text" in clip && typeof clip.text === "string" && clip.text.trim()
            ? clip.text.trim().slice(0, 60)
            : getClipTypeLabel()
        }
        startTime={clip.startTime}
        separator="after"
      />

      <ContextMenuItem onClick={handleDelete} className="text-red-11">
        <Trash2 className="mr-2 h-4 w-4" />
        {t("delete")}
        <ContextMenuShortcut>{shortcutLabel("editing.delete")}</ContextMenuShortcut>
      </ContextMenuItem>
    </ContextMenuContent>
  );
};
