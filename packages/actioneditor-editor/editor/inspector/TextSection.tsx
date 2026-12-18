import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlignLeft,
  AlignCenter,
  AlignRight,
  AlignHorizontalJustifyCenter,
  AlignVerticalJustifyCenter,
  AlignVerticalJustifyStart,
  AlignVerticalJustifyEnd,
  Crosshair,
  Bold,
  Italic,
  Underline,
  Type,
  Braces,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { useProjectStore } from "../../stores/project-store";
import { useShotstackMetadataStore } from "../../stores/shotstack-metadata-store";
import { MergeFieldSection } from "./MergeFieldSection";
import { ClipTimingSection } from "./ClipTimingSection";
import { StyledTextBox, type TextSelection } from "./StyledTextBox";
import {
  clearRange,
  looksOver,
  restyleRange,
  runsForText,
  type RunLookChange,
  type TextRun,
} from "@actioneditor/core/text/styled-runs";
import { mergeToken, normalizeMergeKey } from "@/lib/bulk-generate/merge-keys";
import type { TextStyle, FontWeight } from "@actioneditor/core";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
  SelectGroup,
  SelectLabel,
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

const NumberInput: React.FC<{
  label: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
}> = ({ label, value, onChange, min = 0, max = 1000, step = 1, unit = "" }) => (
  <div className="flex items-center justify-between">
    <span className="text-10px text-text-secondary">{label}</span>
    <div className="flex items-center gap-1">
      <input
        type="number"
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value) || 0)}
        min={min}
        max={max}
        step={step}
        className="w-16 px-2 py-1 text-10px font-mono text-text-primary bg-background-tertiary border border-border rounded text-right outline-none focus:border-primary"
      />
      {unit && <span className="text-10px text-text-muted">{unit}</span>}
    </div>
  </div>
);

const ToggleButtonGroup: React.FC<{
  options: { value: string; icon: React.ReactNode; label: string }[];
  value: string;
  onChange: (value: string) => void;
}> = ({ options, value, onChange }) => (
  <div className="flex gap-1">
    {options.map((option) => (
      <button
        key={option.value}
        onClick={() => onChange(option.value)}
        className={`p-1.5 rounded transition-colors ${
          value === option.value
            ? "bg-primary text-primary-foreground"
            : "bg-background-tertiary border border-border text-text-secondary hover:text-text-primary"
        }`}
        title={option.label}
      >
        {option.icon}
      </button>
    ))}
  </div>
);

import { useFontCategories } from "@/lib/fonts/use-font-categories";

/** FONT_CATEGORIES group names, for their translated label. A font pack's category shows its own name. */
const FONT_CATEGORY_KEY: Record<string, string> = {
  Popular: "popular",
  "Display & Headlines": "display",
  "Elegant & Serif": "elegant",
  "Modern & Clean": "modern",
  "Handwritten & Script": "handwritten",
  "Fun & Creative": "fun",
  Monospace: "monospace",
  System: "system",
};

const FontSelector: React.FC<{
  value: string;
  onChange: (font: string) => void;
}> = ({ value, onChange }) => {
  const t = useTranslations("inspectorSections.textSection");
  const categories = useFontCategories();
  return (
    <div className="flex items-center justify-between">
      <span className="text-10px text-text-secondary">{t("font")}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="max-w-ui-140 bg-background-tertiary border-border text-text-primary text-10px">
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="bg-background-secondary border-border max-h-80">
          {Object.entries(categories).map(([category, fonts]) => (
            <SelectGroup key={category}>
              <SelectLabel className="text-text-muted text-10px font-medium">
                {FONT_CATEGORY_KEY[category]
                  ? t(`fontCategories.${FONT_CATEGORY_KEY[category]}` as never)
                  : category}
              </SelectLabel>
              {fonts.map((font) => (
                <SelectItem key={font} value={font} style={{ fontFamily: font }}>
                  {font}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
};

/**
 * One-click starting points for the common title shapes.
 *
 * Every preset spells out the background and shadow it wants — including the
 * off values — so switching from Lower Third to Heading clears the plate
 * instead of leaving it behind.
 */
const STYLE_PRESETS: ReadonlyArray<{
  /** Message key under textSection.presetNames. */
  readonly id: string;
  readonly style: Partial<TextStyle>;
}> = [
  {
    id: "heading",
    style: {
      fontSize: 72,
      fontWeight: 700,
      textAlign: "center",
      verticalAlign: "middle",
      backgroundColor: "transparent",
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
    },
  },
  {
    id: "subtitle",
    style: {
      fontSize: 36,
      fontWeight: 400,
      textAlign: "center",
      verticalAlign: "middle",
      backgroundColor: "transparent",
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
    },
  },
  {
    id: "lowerThird",
    style: {
      fontSize: 32,
      fontWeight: 600,
      textAlign: "left",
      verticalAlign: "bottom",
      backgroundColor: "rgba(0, 0, 0, 0.7)",
      shadowBlur: 0,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
    },
  },
  {
    id: "caption",
    style: {
      fontSize: 24,
      fontWeight: 400,
      textAlign: "center",
      verticalAlign: "bottom",
      backgroundColor: "transparent",
      shadowColor: "rgba(0, 0, 0, 0.8)",
      shadowBlur: 4,
      shadowOffsetX: 1,
      shadowOffsetY: 1,
    },
  },
];

interface TextSectionProps {
  clipId: string;
}

/**
 * TextSection Component
 *
 * - 15.1: Display text content editor and styling controls
 */
export const TextSection: React.FC<TextSectionProps> = ({ clipId }) => {
  const t = useTranslations("inspectorSections.textSection");
  const {
    getTextClip,
    updateTextContent,
    updateTextStyle,
    updateTextTransform,
    updateTextRuns,
    project,
  } = useProjectStore();

  const textClip = useMemo(
    () => getTextClip(clipId),
    [clipId, getTextClip, project.modifiedAt],
  );

  const defaultStyle: TextStyle = {
    fontFamily: "Inter",
    fontSize: 48,
    fontWeight: "normal" as FontWeight,
    fontStyle: "normal",
    color: "#ffffff",
    backgroundColor: "transparent",
    textAlign: "center",
    verticalAlign: "middle",
    lineHeight: 1.2,
    letterSpacing: 0,
    textDecoration: "none",
    strokeColor: "#000000",
    strokeWidth: 0,
    shadowColor: "#000000",
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    shadowBlur: 0,
  };

  const style = textClip?.style || defaultStyle;
  const text = textClip?.text || "";

  const addMergeEntry = useShotstackMetadataStore((s) => s.addMergeEntry);
  const [mergeName, setMergeName] = useState("");

  // Words with a style of their own, fitted to the text as it is now.
  const runs = useMemo(() => runsForText(textClip?.styledRuns, text), [textClip?.styledRuns, text]);
  const [selection, setSelection] = useState<TextSelection>({ start: 0, end: 0 });
  useEffect(() => setSelection({ start: 0, end: 0 }), [clipId]);
  const selStart = Math.min(selection.start, text.length);
  const selEnd = Math.min(selection.end, text.length);
  /** With words selected, the style buttons style only those words. */
  const onWords = selEnd > selStart;
  const selectedLooks = useMemo(
    () => (onWords ? looksOver(runs, selStart, selEnd) : []),
    [onWords, runs, selStart, selEnd],
  );

  const saveRuns = useCallback(
    (forText: string, next: readonly TextRun[]) => {
      updateTextRuns(clipId, next.length ? { text: forText, runs: next } : null);
    },
    [clipId, updateTextRuns],
  );

  const handleTextChange = useCallback(
    (newText: string) => {
      updateTextContent(clipId, newText);
      // Move the word styles with the edit now, so each later edit starts from where they are.
      if (textClip?.styledRuns?.runs.length) saveRuns(newText, runsForText(textClip.styledRuns, newText));
    },
    [clipId, updateTextContent, textClip?.styledRuns, saveRuns],
  );

  /**
   * Splice a `{{ KEY }}` placeholder into the middle of the copy and register it
   * as a column. The surrounding words are the fallback for the rest of the
   * string, so unlike a whole-clip bind there is nothing to capture here.
   */
  const insertMergeField = useCallback(() => {
    const key = normalizeMergeKey(mergeName);
    if (!key) return;
    const token = mergeToken(key);
    handleTextChange(text ? `${text} ${token}` : token);
    addMergeEntry({ find: key, replace: "", type: "text" });
    setMergeName("");
  }, [mergeName, text, handleTextChange, addMergeEntry]);

  const handleStyleChange = useCallback(
    async (changes: Partial<TextStyle>) => {
      if (changes.fontFamily) {
        try {
          const fontSize = style.fontSize || 48;
          await document.fonts.load(`${fontSize}px "${changes.fontFamily}"`);
        } catch {
          // Font load failed, continue anyway - browser will fallback
        }
      }
      updateTextStyle(clipId, changes);
    },
    [clipId, updateTextStyle, style.fontSize],
  );

  // The clip's own look, which words without a run of their own are drawn in.
  const baseWeight = weightOf(style.fontWeight);
  const baseItalic = style.fontStyle === "italic";
  const baseUnderline = style.textDecoration === "underline";
  const every = (test: (r: TextRun | null) => boolean) => selectedLooks.length > 0 && selectedLooks.every(test);
  const shownBold = onWords ? every((r) => (r?.fontWeight ?? baseWeight) >= 600) : baseWeight >= 600;
  const shownItalic = onWords ? every((r) => (r?.fontStyle ?? style.fontStyle) === "italic") : baseItalic;
  const shownUnderline = onWords ? every((r) => r?.underline ?? baseUnderline) : baseUnderline;
  const first = selectedLooks[0] ?? null;
  const shownFamily = (onWords && first?.fontFamily) || style.fontFamily;
  const shownSize = (onWords && first?.fontSize) || style.fontSize;
  const shownColor = (onWords && first?.color) || style.color;

  /**
   * A style change from the panel: on the selected words when some are
   * selected (a setting equal to the clip's own is handed back to it), else on
   * the whole clip as before.
   */
  const handleLook = useCallback(
    async (changes: Partial<TextStyle>) => {
      if (!onWords) return handleStyleChange(changes);
      const change: RunLookChange = {};
      if (changes.fontWeight !== undefined) {
        const w = weightOf(changes.fontWeight);
        change.fontWeight = w >= 600 === baseWeight >= 600 ? null : w;
      }
      if (changes.fontStyle !== undefined) {
        change.fontStyle = (changes.fontStyle === "italic") === baseItalic ? null : changes.fontStyle === "italic" ? "italic" : "normal";
      }
      if (changes.textDecoration !== undefined) {
        const on = changes.textDecoration === "underline";
        change.underline = on === baseUnderline ? null : on;
      }
      if (changes.fontFamily !== undefined) {
        change.fontFamily = changes.fontFamily === style.fontFamily ? null : changes.fontFamily;
        try {
          await document.fonts.load(`${shownSize || 48}px "${changes.fontFamily}"`);
        } catch {
          // The browser falls back until the font arrives.
        }
      }
      if (changes.fontSize !== undefined) change.fontSize = changes.fontSize === style.fontSize ? null : changes.fontSize;
      if (changes.color !== undefined) {
        change.color = changes.color.toLowerCase() === style.color?.toLowerCase() ? null : changes.color;
      }
      saveRuns(text, restyleRange(runs, selStart, selEnd, change));
    },
    [onWords, handleStyleChange, baseWeight, baseItalic, baseUnderline, style.fontFamily, style.fontSize, style.color, shownSize, saveRuns, text, runs, selStart, selEnd],
  );

  const clearWordStyles = useCallback(() => {
    saveRuns(text, onWords ? clearRange(runs, selStart, selEnd) : []);
  }, [saveRuns, text, onWords, runs, selStart, selEnd]);

  const handleCenterHorizontal = useCallback(() => {
    const currentY = textClip?.transform?.position?.y ?? 0.5;
    updateTextTransform(clipId, { position: { x: 0.5, y: currentY } });
  }, [clipId, textClip, updateTextTransform]);

  const handleCenterVertical = useCallback(() => {
    const currentX = textClip?.transform?.position?.x ?? 0.5;
    updateTextTransform(clipId, { position: { x: currentX, y: 0.5 } });
  }, [clipId, textClip, updateTextTransform]);

  const handleCenterBoth = useCallback(() => {
    updateTextTransform(clipId, { position: { x: 0.5, y: 0.5 } });
  }, [clipId, updateTextTransform]);

  if (!textClip) {
    return (
      <div className="p-4 text-center">
        <Type size={24} className="mx-auto mb-2 text-text-muted" />
        <p className="text-10px text-text-muted">{t("noTextClip")}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <span className="text-10px text-text-secondary">{t("textContent")}</span>
        <StyledTextBox
          value={text}
          runs={runs}
          baseBold={baseWeight >= 600}
          baseUnderline={baseUnderline}
          fontFamily={style.fontFamily}
          placeholder={t("textPlaceholder")}
          selection={selection}
          onChange={handleTextChange}
          onSelectionChange={setSelection}
        />
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-h-[18px] text-9px text-text-muted">
          <span className="flex-1 min-w-[8rem] truncate" title={onWords ? text.slice(selStart, selEnd) : undefined}>
            {onWords
              ? t("stylingWords", { words: quoteOf(text.slice(selStart, selEnd)) })
              : t("selectWordsHint")}
          </span>
          {onWords && (
            <button
              type="button"
              onClick={() => setSelection({ start: selEnd, end: selEnd })}
              className="hover:text-text-primary transition-colors"
            >
              {t("wholeTitle")}
            </button>
          )}
          {(onWords ? selectedLooks.some((r) => r) : runs.length > 0) && (
            <button
              type="button"
              onClick={clearWordStyles}
              className="hover:text-text-primary transition-colors"
            >
              {t("clearWordStyles")}
            </button>
          )}
        </div>
        {/*
          Binding the whole clip is the normal path (MergeFieldSection below).
          This stays for mixed copy — "Hi {{ FIRST_NAME }}" — which the inspector
          switch cannot express because it replaces the entire value.
        */}
        <details className="group">
          <summary className="text-9px text-text-muted cursor-pointer hover:text-text-secondary list-none flex items-center gap-1">
            <Braces size={9} /> {t("insertFieldInside")}
          </summary>
          <div className="flex items-center gap-1.5 pt-1.5">
            <input
              type="text"
              value={mergeName}
              onChange={(e) => setMergeName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  insertMergeField();
                }
              }}
              placeholder={t("mergeFieldName")}
              className="flex-1 px-2 py-1.5 text-11px font-mono text-text-primary bg-background-tertiary border border-border rounded-lg outline-none focus:border-primary"
            />
            <button
              type="button"
              onClick={insertMergeField}
              disabled={!normalizeMergeKey(mergeName)}
              className="px-2 py-1.5 rounded-lg border border-border bg-background-secondary text-10px font-semibold text-text-secondary hover:text-text-primary hover:border-primary/40 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              title={t("insertTitle")}
            >
              {t("insert")}
            </button>
          </div>
        </details>
      </div>

      <MergeFieldSection clipId={clipId} />

      {/* A lower-third that spans the video, or a CTA on the last five seconds,
          is a timing policy on this title — not a separate overlay track. */}
      <ClipTimingSection clipId={clipId} />

      <div className="space-y-2">
        <span className="text-10px text-text-secondary">{t("presets")}</span>
        <div className="grid grid-cols-2 gap-1.5">
          {STYLE_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => handleStyleChange(preset.style)}
              className="py-2 bg-background-tertiary rounded-lg border border-border hover:border-primary/50 hover:bg-primary/5 transition-all text-10px text-text-secondary hover:text-text-primary"
            >
              {t(`presetNames.${preset.id}` as never)}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
        <FontSelector
          value={shownFamily}
          onChange={(fontFamily) => handleLook({ fontFamily })}
        />
        <NumberInput
          label={t("size")}
          value={shownSize}
          onChange={(fontSize) => handleLook({ fontSize })}
          min={8}
          max={500}
          unit="px"
        />
        <div className="flex items-center justify-between">
          <span className="text-10px text-text-secondary">{t("style")}</span>
          <div className="flex gap-1">
            <button
              type="button"
              onMouseDown={keepSelection}
              onClick={() =>
                handleLook({
                  fontWeight: shownBold ? "normal" : "bold",
                })
              }
              className={`p-1.5 rounded transition-colors ${
                shownBold
                  ? "bg-primary text-primary-foreground"
                  : "bg-background-secondary border border-border text-text-secondary hover:text-text-primary"
              }`}
              title={t("bold")}
            >
              <Bold size={12} />
            </button>
            <button
              type="button"
              onMouseDown={keepSelection}
              onClick={() =>
                handleLook({
                  fontStyle: shownItalic ? "normal" : "italic",
                })
              }
              className={`p-1.5 rounded transition-colors ${
                shownItalic
                  ? "bg-primary text-primary-foreground"
                  : "bg-background-secondary border border-border text-text-secondary hover:text-text-primary"
              }`}
              title={t("italic")}
            >
              <Italic size={12} />
            </button>
            <button
              type="button"
              onMouseDown={keepSelection}
              onClick={() =>
                handleLook({
                  textDecoration: shownUnderline ? "none" : "underline",
                })
              }
              className={`p-1.5 rounded transition-colors ${
                shownUnderline
                  ? "bg-primary text-primary-foreground"
                  : "bg-background-secondary border border-border text-text-secondary hover:text-text-primary"
              }`}
              title={t("underline")}
            >
              <Underline size={12} />
            </button>
          </div>
        </div>
      </div>

      <div className="flex items-center justify-between">
        <span className="text-10px text-text-secondary">{t("textAlign")}</span>
        <ToggleButtonGroup
          options={[
            { value: "left", icon: <AlignLeft size={12} />, label: t("left") },
            {
              value: "center",
              icon: <AlignCenter size={12} />,
              label: t("center"),
            },
            { value: "right", icon: <AlignRight size={12} />, label: t("right") },
          ]}
          value={style.textAlign}
          onChange={(textAlign) =>
            handleStyleChange({
              textAlign: textAlign as "left" | "center" | "right",
            })
          }
        />
      </div>

      <div className="flex items-center justify-between">
        <span className="text-10px text-text-secondary">{t("verticalAlign")}</span>
        <ToggleButtonGroup
          options={[
            { value: "top", icon: <AlignVerticalJustifyStart size={12} />, label: t("top") },
            {
              value: "middle",
              icon: <AlignVerticalJustifyCenter size={12} />,
              label: t("middle"),
            },
            { value: "bottom", icon: <AlignVerticalJustifyEnd size={12} />, label: t("bottom") },
          ]}
          value={style.verticalAlign || "middle"}
          onChange={(verticalAlign) =>
            handleStyleChange({
              verticalAlign: verticalAlign as "top" | "middle" | "bottom",
            })
          }
        />
      </div>

      <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
        <span className="text-10px text-text-secondary font-medium">
          {t("positionOnCanvas")}
        </span>
        <div className="flex items-center justify-between">
          <span className="text-10px text-text-muted">{t("alignToCanvas")}</span>
          <div className="flex gap-1">
            <button
              onClick={handleCenterHorizontal}
              className="p-1.5 rounded bg-background-secondary border border-border text-text-secondary hover:text-text-primary transition-colors"
              title={t("centerHorizontally")}
            >
              <AlignHorizontalJustifyCenter size={12} />
            </button>
            <button
              onClick={handleCenterVertical}
              className="p-1.5 rounded bg-background-secondary border border-border text-text-secondary hover:text-text-primary transition-colors"
              title={t("centerVertically")}
            >
              <AlignVerticalJustifyCenter size={12} />
            </button>
            <button
              onClick={handleCenterBoth}
              className="p-1.5 rounded bg-primary text-primary-foreground transition-colors"
              title={t("centerBoth")}
            >
              <Crosshair size={12} />
            </button>
          </div>
        </div>
      </div>

      <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
        <ColorPicker
          label={t("textColor")}
          value={shownColor}
          onChange={(color) => handleLook({ color })}
        />
        <ColorPicker
          label={t("background")}
          value={style.backgroundColor || "transparent"}
          onChange={(backgroundColor) => handleStyleChange({ backgroundColor })}
        />
      </div>

      <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
        <span className="text-10px text-text-secondary font-medium">
          {t("stroke")}
        </span>
        <ColorPicker
          label={t("color")}
          value={style.strokeColor || "#000000"}
          onChange={(strokeColor) => handleStyleChange({ strokeColor })}
        />
        <NumberInput
          label={t("width")}
          value={style.strokeWidth || 0}
          onChange={(strokeWidth) => handleStyleChange({ strokeWidth })}
          min={0}
          max={20}
          unit="px"
        />
      </div>

      <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
        <span className="text-10px text-text-secondary font-medium">
          {t("shadow")}
        </span>
        <ColorPicker
          label={t("color")}
          value={style.shadowColor || "#000000"}
          onChange={(shadowColor) => handleStyleChange({ shadowColor })}
        />
        <NumberInput
          label={t("offsetX")}
          value={style.shadowOffsetX || 0}
          onChange={(shadowOffsetX) => handleStyleChange({ shadowOffsetX })}
          min={-50}
          max={50}
          unit="px"
        />
        <NumberInput
          label={t("offsetY")}
          value={style.shadowOffsetY || 0}
          onChange={(shadowOffsetY) => handleStyleChange({ shadowOffsetY })}
          min={-50}
          max={50}
          unit="px"
        />
        <NumberInput
          label={t("blur")}
          value={style.shadowBlur || 0}
          onChange={(shadowBlur) => handleStyleChange({ shadowBlur })}
          min={0}
          max={50}
          unit="px"
        />
      </div>

      <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
        <NumberInput
          label={t("lineHeight")}
          value={style.lineHeight || 1.2}
          onChange={(lineHeight) => handleStyleChange({ lineHeight })}
          min={0.5}
          max={3}
          step={0.1}
        />
        <NumberInput
          label={t("letterSpacing")}
          value={style.letterSpacing || 0}
          onChange={(letterSpacing) => handleStyleChange({ letterSpacing })}
          min={-10}
          max={50}
          unit="px"
        />
      </div>
    </div>
  );
};

export default TextSection;

/** A weight as a number: "bold" is 700 and "normal" (or none) is 400. */
function weightOf(w: FontWeight | undefined): number {
  if (w === "bold") return 700;
  if (w === "normal" || w === undefined) return 400;
  return w;
}

/** The selected words for the panel's "Styling" line, shortened past 40 characters. */
function quoteOf(words: string): string {
  const one = words.replace(/\s+/g, " ").trim();
  return one.length > 40 ? `${one.slice(0, 39)}…` : one;
}

/** A style button that leaves the text box focused, so its selection stays in view. */
function keepSelection(e: React.MouseEvent): void {
  e.preventDefault();
}
