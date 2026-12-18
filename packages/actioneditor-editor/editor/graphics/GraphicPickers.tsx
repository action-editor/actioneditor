/**
 * The pickers that choose *what* a graphic is — a shape's geometry, an SVG file,
 * an emoji.
 *
 * They are shared because the same question gets asked twice: the Assets panel
 * asks it to add a new clip, and the Inspector asks it to change the selected
 * one. Each picker reports the choice and nothing more, so a caller can create
 * or convert with the same markup.
 */

import type { ShapeType } from "@actioneditor/core";
import {
  ArrowRight,
  Circle,
  FileCode,
  Hexagon,
  Square,
  Star,
  Triangle,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import React, { useCallback } from "react";

export interface ShapeOption {
  readonly type: ShapeType;
  readonly icon: LucideIcon;
  readonly label: string;
}

/**
 * The shapes offered in the UI. `ShapeType` also has `ellipse` and `line`,
 * which the timeline's own add menu exposes; these six are the ones that read
 * as distinct at icon size.
 */
export const SHAPE_OPTIONS: readonly ShapeOption[] = [
  { type: "rectangle", icon: Square, label: "Rectangle" },
  { type: "circle", icon: Circle, label: "Circle" },
  { type: "triangle", icon: Triangle, label: "Triangle" },
  { type: "star", icon: Star, label: "Star" },
  { type: "arrow", icon: ArrowRight, label: "Arrow" },
  { type: "polygon", icon: Hexagon, label: "Polygon" },
];

/** A short row of emoji, enough to pick from without a full browser. */
export const QUICK_EMOJIS: readonly string[] = [
  "\u{1F600}",
  "\u{1F389}",
  "\u2764\uFE0F",
  "\u2B50",
  "\u{1F525}",
  "\u{1F44D}",
  "\u{1F3AC}",
  "\u{1F3B5}",
];

interface ShapeTypeGridProps {
  /** Marks the current geometry when a clip is selected; omitted when adding. */
  selected?: ShapeType;
  onSelect: (shapeType: ShapeType) => void;
  disabled?: boolean;
}

export const ShapeTypeGrid: React.FC<ShapeTypeGridProps> = ({
  selected,
  onSelect,
  disabled,
}) => (
  <div className="grid grid-cols-4 gap-2">
    {SHAPE_OPTIONS.map((shape) => {
      const isSelected = selected === shape.type;
      return (
        <button
          key={shape.type}
          type="button"
          onClick={() => onSelect(shape.type)}
          disabled={disabled}
          aria-pressed={selected ? isSelected : undefined}
          className={`aspect-square rounded-lg border transition-all flex flex-col items-center justify-center gap-1 group disabled:opacity-50 ${
            isSelected
              ? "border-primary bg-primary/10"
              : "bg-background-tertiary border-border hover:border-primary/50 hover:bg-primary/5"
          }`}
          title={shape.label}
        >
          <shape.icon
            size={20}
            className={
              isSelected
                ? "text-primary"
                : "text-text-secondary group-hover:text-primary transition-colors"
            }
          />
          <span
            className={`text-9px ${
              isSelected
                ? "text-primary"
                : "text-text-muted group-hover:text-text-secondary"
            }`}
          >
            {shape.label}
          </span>
        </button>
      );
    })}
  </div>
);

interface SvgImportButtonProps {
  /** Receives the file's text; the caller decides create vs replace. */
  onImport: (svgContent: string) => void | Promise<void>;
  label?: string;
  disabled?: boolean;
}

export const SvgImportButton: React.FC<SvgImportButtonProps> = ({
  onImport,
  label = "Import SVG File",
  disabled,
}) => {
  const handleClick = useCallback(() => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".svg";
    input.onchange = async (event) => {
      const file = (event.target as HTMLInputElement).files?.[0];
      if (!file) return;
      await onImport(await file.text());
    };
    input.click();
  }, [onImport]);

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={disabled}
      className="w-full py-3 bg-background-tertiary rounded-lg border border-border hover:border-primary/50 hover:bg-primary/5 transition-all flex items-center justify-center gap-2 group disabled:opacity-50"
    >
      <FileCode
        size={16}
        className="text-text-secondary group-hover:text-primary transition-colors"
      />
      <span className="text-1 text-text-secondary group-hover:text-text-primary">
        {label}
      </span>
    </button>
  );
};

interface EmojiQuickGridProps {
  onSelect: (emoji: string) => void;
  /** Highlights the emoji a selected sticker clip is currently showing. */
  selected?: string;
  disabled?: boolean;
}

export const EmojiQuickGrid: React.FC<EmojiQuickGridProps> = ({
  onSelect,
  selected,
  disabled,
}) => (
  <div className="grid grid-cols-4 gap-2">
    {QUICK_EMOJIS.map((emoji) => {
      const isSelected = selected === emoji;
      return (
        <button
          key={emoji}
          type="button"
          onClick={() => onSelect(emoji)}
          disabled={disabled}
          aria-pressed={selected ? isSelected : undefined}
          className={`aspect-square rounded-lg border transition-all flex items-center justify-center text-5 cursor-pointer disabled:opacity-50 ${
            isSelected
              ? "border-primary bg-primary/10"
              : "bg-background-tertiary border-border hover:border-primary/50 hover:bg-primary/5"
          }`}
          title={emoji}
        >
          {emoji}
        </button>
      );
    })}
  </div>
);
