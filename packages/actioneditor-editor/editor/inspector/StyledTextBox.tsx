import React, { useCallback, useRef, useState } from "react";
import type { TextRun } from "@actioneditor/core/text/styled-runs";

/**
 * The text panel's text box, showing words that have a style of their own
 * (styled runs) in their colour, weight, underline and highlight.
 *
 * A textarea can draw only one style, so the words are drawn by a layer
 * behind it with the same box, font and wrapping, and the textarea's own
 * letters are transparent: typing, the caret, selection, spell check, undo
 * and IME all stay the browser's. Only what keeps each letter's width is
 * drawn, so the layer's letters stay under the caret: bold is a thin outline,
 * not a bolder face, and italic slants each word without moving it. Another
 * font or size would change the widths, so those words get a dotted
 * underline instead, and show as they are in the preview. A near-black or
 * near-white word gets a halo, to stay readable on either theme.
 *
 * While the box is not focused the selection the panel is styling is marked
 * in the layer, since a textarea hides its selection when it loses focus.
 */

export interface TextSelection {
  start: number;
  end: number;
}

interface StyledTextBoxProps {
  value: string;
  runs: readonly TextRun[];
  /** The clip's own weight and decoration, for the words no run covers. */
  baseBold: boolean;
  baseUnderline: boolean;
  fontFamily?: string;
  placeholder?: string;
  selection: TextSelection;
  onChange: (text: string) => void;
  onSelectionChange: (selection: TextSelection) => void;
}

const BOX =
  "w-full h-20 px-3 py-2 text-2 border rounded-lg whitespace-pre-wrap break-words [scrollbar-gutter:stable]";

export const StyledTextBox: React.FC<StyledTextBoxProps> = ({
  value,
  runs,
  baseBold,
  baseUnderline,
  fontFamily,
  placeholder,
  selection,
  onChange,
  onSelectionChange,
}) => {
  const layer = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);
  const styled = runs.length > 0;
  const showSelection = !focused && selection.end > selection.start;
  const layered = styled || showSelection;

  const report = useCallback(
    (el: HTMLTextAreaElement) => onSelectionChange({ start: el.selectionStart, end: el.selectionEnd }),
    [onSelectionChange],
  );

  return (
    <div className="relative">
      {layered && (
        <div
          ref={layer}
          aria-hidden
          className={`${BOX} absolute inset-0 overflow-hidden pointer-events-none border-transparent text-text-primary`}
          style={{ fontFamily }}
        >
          {pieces(value, runs, showSelection ? selection : null).map((p) => {
            const r = p.run;
            const bold = (r?.fontWeight ?? (baseBold ? 700 : 400)) >= 600;
            const underline = r?.underline ?? baseUnderline;
            // Another font or size, which the box cannot draw: marked with a dotted line.
            const elsewhere = !!(r?.fontFamily || r?.fontSize);
            const lines = [(underline || elsewhere) && "underline", r?.strike && "line-through"].filter(Boolean).join(" ");
            const italic = styled && r?.fontStyle === "italic";
            const piece = value.slice(p.start, p.end);
            return (
              <span
                key={p.start}
                className={p.selected ? "bg-primary/30 rounded-sm" : undefined}
                style={{
                  color: styled ? r?.color : "transparent",
                  backgroundColor: p.selected ? undefined : r?.highlight,
                  WebkitTextStroke: styled && bold ? "0.6px currentColor" : undefined,
                  textDecorationLine: styled && lines ? lines : undefined,
                  textDecorationStyle: styled && elsewhere && !underline ? "dotted" : undefined,
                  textShadow: styled ? haloFor(r?.color) : undefined,
                }}
              >
                {italic ? slanted(piece) : piece}
              </span>
            );
          })}
          {/* A trailing newline needs a character after it to take up its line. */}
          {"​"}
        </div>
      )}
      <textarea
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          report(e.target);
        }}
        onSelect={(e) => report(e.currentTarget)}
        onScroll={(e) => {
          if (layer.current) layer.current.scrollTop = e.currentTarget.scrollTop;
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder={placeholder}
        spellCheck
        className={`${BOX} relative block resize-none outline-none focus:border-primary border-border ${
          layered ? "bg-transparent" : "bg-background-tertiary"
        } ${styled ? "text-transparent" : "text-text-primary"}`}
        style={{ fontFamily, caretColor: "var(--or-text-primary)" }}
      />
    </div>
  );
};

/** The text cut at every run edge and at the marked selection's edges. */
function pieces(
  text: string,
  runs: readonly TextRun[],
  selection: TextSelection | null,
): { start: number; end: number; run: TextRun | null; selected: boolean }[] {
  const cuts = new Set([0, text.length]);
  for (const r of runs) {
    cuts.add(Math.min(r.start, text.length));
    cuts.add(Math.min(r.end, text.length));
  }
  if (selection) {
    cuts.add(Math.min(selection.start, text.length));
    cuts.add(Math.min(selection.end, text.length));
  }
  const at = [...cuts].sort((a, b) => a - b);
  const out: { start: number; end: number; run: TextRun | null; selected: boolean }[] = [];
  for (let i = 0; i < at.length - 1; i++) {
    const start = at[i]!;
    const end = at[i + 1]!;
    if (end <= start) continue;
    const run = runs.find((r) => r.start <= start && r.end >= end) ?? null;
    const selected = !!selection && selection.start <= start && selection.end >= end;
    out.push({ start, end, run, selected });
  }
  return out;
}

/**
 * Italic words, each slanted in place. A transform needs an inline-block,
 * which keeps its width and so its place on the line; the spaces between stay
 * plain text, so the lines break where the textarea's do.
 */
function slanted(piece: string): React.ReactNode {
  return piece.split(/(\s+)/).map((part, i) =>
    part && !/^\s+$/.test(part) ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed string
      <span key={i} className="inline-block" style={{ transform: "skewX(-12deg)" }}>
        {part}
      </span>
    ) : (
      part
    ),
  );
}

/** A halo for a word close to black or white, which would vanish on the dark or light theme. */
function haloFor(color: string | undefined): string | undefined {
  const m = color && /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(color.trim());
  if (!m) return undefined;
  const hex = m[1]!.length === 3 ? [...m[1]!].map((c) => c + c).join("") : m[1]!;
  const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
  const luma = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  if (luma < 0.12) return halo("255,255,255");
  if (luma > 0.88) return halo("0,0,0");
  return undefined;
}

/** A tight outline of stacked shadows, close enough to read as an edge round each letter. */
function halo(rgb: string): string {
  return [
    "0 0 1px",
    "0 0 1px",
    "1px 0 1px",
    "-1px 0 1px",
    "0 1px 1px",
    "0 -1px 1px",
  ]
    .map((at) => `${at} rgb(${rgb})`)
    .join(", ");
}
