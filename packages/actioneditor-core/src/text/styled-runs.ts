/**
 * Words of a title in a colour, weight or slope of their own ("Big" in orange,
 * "concept" in white, one title): a PowerPoint paragraph keeps a style per run,
 * and a text clip had one style for all its text.
 *
 * The runs are kept with the text they were made for. A clip's text changes
 * (a person types, a merge field fills it, a typewriter shows a prefix), so the
 * runs are moved onto the text being drawn by its common start and end
 * ({@link runsForText}): text typed inside or at the end of a run takes the
 * run's style, a word replaced inside a run keeps it, and text added before a
 * run moves it along.
 *
 * Wrapping and drawing here are the title engine's (title-engine.ts) and the
 * preview's (canvas-renderers.ts): lines break at spaces, each line is aligned
 * as a whole, and each piece of a line is drawn in its own font and colour.
 */

import { canvasFont } from "./font-aliases";
import { breakParagraph } from "./line-breaks";

export interface TextRun {
  /** Offsets into the text, end exclusive. */
  readonly start: number;
  readonly end: number;
  readonly color?: string;
  readonly fontWeight?: number;
  readonly fontStyle?: "normal" | "italic";
  /** A colour behind the words (PowerPoint's highlight), a line high. */
  readonly highlight?: string;
  /** Px, when the words are another size than the clip's. They share the line's baseline. */
  readonly fontSize?: number;
  /** Another family than the clip's. */
  readonly fontFamily?: string;
  readonly underline?: boolean;
  readonly strike?: boolean;
}

export interface StyledRuns {
  /** The text the offsets were made for. */
  readonly text: string;
  readonly runs: readonly TextRun[];
}

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** The runs moved onto `text`: unchanged where the text is, gone where it was replaced. */
export function runsForText(styled: StyledRuns | undefined | null, text: string): TextRun[] {
  if (!styled?.runs?.length) return [];
  const old = styled.text;
  if (old === text) return clampRuns(styled.runs, text.length);
  let p = 0;
  const max = Math.min(old.length, text.length);
  while (p < max && old[p] === text[p]) p++;
  let s = 0;
  while (s < max - p && old[old.length - 1 - s] === text[text.length - 1 - s]) s++;
  const oldEnd = old.length - s;
  const delta = text.length - old.length;
  const newEnd = oldEnd + delta;
  const move = (o: number, isEnd: boolean): number => {
    if (o < p) return o;
    // At or after the change (a pure insertion included): shifted by what it added.
    if (o >= oldEnd) return o + delta;
    if (o === p) return o;
    // Inside a replaced middle: the same share of the new middle.
    const at = p + ((o - p) * (newEnd - p)) / (oldEnd - p);
    return isEnd ? Math.ceil(at) : Math.floor(at);
  };
  return clampRuns(
    styled.runs.map((r) => ({ ...r, start: move(r.start, false), end: move(r.end, true) })),
    text.length,
  );
}

function clampRuns(runs: readonly TextRun[], length: number): TextRun[] {
  const out: TextRun[] = [];
  for (const r of runs) {
    const start = Math.max(0, Math.min(length, r.start));
    const end = Math.max(start, Math.min(length, r.end));
    if (end > start) out.push({ ...r, start, end });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** The pieces of [from, to): each with the run over it, or none for the clip's own style. */
export function segmentsOf(runs: readonly TextRun[], from: number, to: number): { start: number; end: number; run: TextRun | null }[] {
  const out: { start: number; end: number; run: TextRun | null }[] = [];
  let at = from;
  for (const r of runs) {
    if (r.end <= at || r.start >= to) continue;
    if (r.start > at) out.push({ start: at, end: r.start, run: null });
    const end = Math.min(r.end, to);
    out.push({ start: Math.max(at, r.start), end, run: r });
    at = end;
    if (at >= to) break;
  }
  if (at < to) out.push({ start: at, end: to, run: null });
  return out;
}

export interface BaseFont {
  fontFamily: string;
  fontSize: number;
  fontWeight: number | string;
  fontStyle: string;
  color: string;
  /** The clip's own decoration (TextStyle.textDecoration), under any run's. */
  textDecoration?: string;
}

function setFont(ctx: Ctx, base: BaseFont, run: TextRun | null): void {
  ctx.font = canvasFont(run?.fontFamily ?? base.fontFamily, run?.fontWeight ?? base.fontWeight, run?.fontStyle ?? base.fontStyle, run?.fontSize ?? base.fontSize);
}

/** Whether a clip draws decorations: then it is drawn piece by piece, as runs are. */
export function hasDecoration(textDecoration: string | undefined): boolean {
  return textDecoration === "underline" || textDecoration === "line-through";
}

/** The width of [from, to) drawn piece by piece. Leaves the base font set. */
export function styledWidth(ctx: Ctx, text: string, runs: readonly TextRun[], from: number, to: number, base: BaseFont): number {
  let w = 0;
  for (const seg of segmentsOf(runs, from, to)) {
    setFont(ctx, base, seg.run);
    w += ctx.measureText(text.slice(seg.start, seg.end)).width;
  }
  setFont(ctx, base, null);
  return w;
}

/**
 * A line as offsets into the text, end exclusive; the paragraph ("\n"-separated)
 * it is in; whether it starts that paragraph; and its height as a share of the
 * clip's line height (above 1 where a run is bigger than the clip's size).
 */
export interface TextLine {
  start: number;
  end: number;
  para: number;
  first?: boolean;
  scale?: number;
  /** Px right of the clip's edge this line starts (a hanging bullet's later lines). */
  indent?: number;
  /** A bulleted first line: the text from offset `at` on starts `x` px from the edge (the tab after the bullet). */
  tab?: { at: number; x: number };
}

/**
 * A paragraph's opening bullet and space (`len` characters), and where the
 * text after it starts, px: at the tab stop (TextStyle.bulletTab), or right
 * after the bullet and space where they are wider. null without a bullet.
 */
export function bulletHang(para: string, width: (end: number) => number, tab = 0): { len: number; x: number } | null {
  const m = /^\S{1,4} +/.exec(para);
  if (!m || m[0].length >= para.length) return null;
  return { len: m[0].length, x: Math.max(width(m[0].length), tab > 0 ? tab : 0) };
}

/**
 * How wide text[a, b) of a paragraph is as drawn: on its first line the text
 * after a bullet starts at the tab, so the line is the tab plus the rest.
 */
export function hungWidth(hang: { len: number; x: number } | null, a: number, b: number, first: boolean, width: (a: number, b: number) => number): number {
  return first && hang && a === 0 && b > hang.len ? hang.x + width(hang.len, b) : width(a, b);
}

/** A line's height share: its biggest run's size over the clip's. */
function lineScale(runs: readonly TextRun[], start: number, end: number, base: BaseFont): number {
  let most = 1;
  for (const seg of segmentsOf(runs, start, Math.max(end, start + 1))) {
    if (seg.run?.fontSize && base.fontSize > 0) most = Math.max(most, seg.run.fontSize / base.fontSize);
  }
  return most;
}

/**
 * Lines as offsets into the text: hard breaks at "\n", and with a width, soft
 * breaks where the next word would not fit (line-breaks.ts, with each piece
 * measured in its own font).
 */
export function styledLines(
  ctx: Ctx,
  text: string,
  runs: readonly TextRun[],
  base: BaseFont,
  maxWidth?: number,
  options: { breakWords?: boolean; hangBullets?: boolean; bulletTab?: number } = {},
): TextLine[] {
  const lines: TextLine[] = [];
  const push = (start: number, end: number, para: number, first: boolean, indent: number, tab?: TextLine["tab"]) => {
    const scale = runs.length ? lineScale(runs, start, end, base) : 1;
    lines.push({ start, end, para, first, ...(scale !== 1 ? { scale } : {}), ...(indent ? { indent } : {}), ...(tab ? { tab } : {}) });
  };
  let ps = 0;
  text.split("\n").forEach((para, pi) => {
    const pe = ps + para.length;
    if (!maxWidth || para === "") {
      push(ps, pe, pi, true, 0);
    } else {
      const from = ps;
      const w = (a: number, b: number) => styledWidth(ctx, text, runs, from + a, from + b, base);
      const h = options.hangBullets ? bulletHang(para, (e) => w(0, e), options.bulletTab) : null;
      const hang = h?.x ?? 0;
      const parts = breakParagraph(para, (a, b, first) => hungWidth(h, a, b, first, w) <= (first ? maxWidth : maxWidth - hang), options);
      parts.forEach((l, i) =>
        push(from + l.start, from + l.end, pi, i === 0, i === 0 ? 0 : hang, i === 0 && h && l.end > h.len ? { at: from + h.len, x: hang } : undefined),
      );
    }
    ps = pe + 1;
  });
  return lines.length ? lines : [{ start: 0, end: 0, para: 0, first: true }];
}

/**
 * Where each line's middle sits below where a plain first line's would: one
 * line height per line (more for a line with a bigger run), and
 * `paragraphSpacing` more at each new paragraph. `height` is the whole block's.
 */
export function lineOffsets(
  lines: readonly { para: number; scale?: number }[],
  lineHeight: number,
  paragraphSpacing = 0,
): { y: number[]; height: number } {
  const y: number[] = [];
  let top = 0;
  lines.forEach((l, i) => {
    if (i > 0 && l.para !== lines[i - 1]!.para) top += paragraphSpacing;
    const h = lineHeight * (l.scale ?? 1);
    y.push(top + h / 2 - lineHeight / 2);
    top += h;
  });
  return { y, height: top };
}

/**
 * Where an underline and a line-through go for the font now set, measured
 * from the middle of the line (canvas textBaseline "middle"), and how thick.
 */
export function decorationYs(ctx: Ctx, fontSize: number): { under: number; strike: number; thick: number } {
  const baseline = baselineOf(ctx, 0);
  return { under: baseline + fontSize * 0.1, strike: baseline - fontSize * 0.28, thick: Math.max(1, fontSize / 16) };
}

/**
 * The alphabetic baseline of a line drawn with its middle at `y`, for the
 * biggest font on it: pieces of several sizes, or underlined, are drawn on it.
 */
function baselineOf(ctx: Ctx, y: number): number {
  const saved = ctx.textBaseline;
  ctx.textBaseline = "alphabetic";
  const m = ctx.measureText("Hg") as TextMetrics & { emHeightAscent?: number; emHeightDescent?: number };
  ctx.textBaseline = saved;
  const ascent = m.emHeightAscent ?? m.fontBoundingBoxAscent ?? m.actualBoundingBoxAscent;
  const descent = m.emHeightDescent ?? m.fontBoundingBoxDescent ?? m.actualBoundingBoxDescent;
  return typeof ascent === "number" && typeof descent === "number" ? y + (ascent - descent) / 2 : y;
}

/**
 * One line at (x, y), aligned as a whole by `align` (x is the aligned edge, as
 * with canvas textAlign), each piece in its own font and colour. Leaves the
 * base font set and the canvas alignment as it found it.
 */
export function drawStyledLine(
  ctx: Ctx,
  text: string,
  runs: readonly TextRun[],
  line: { start: number; end: number },
  x: number,
  y: number,
  align: string,
  base: BaseFont,
  stroke?: { color: string; width: number },
  lineHeight = base.fontSize * 1.2,
): void {
  const width = styledWidth(ctx, text, runs, line.start, line.end, base);
  const x0 = align === "center" ? x - width / 2 : align === "right" || align === "end" ? x - width : x;
  let cx = x0;
  const savedAlign = ctx.textAlign;
  ctx.textAlign = "left";
  // Highlights first, so a highlight never covers the end of the word before it.
  for (const seg of segmentsOf(runs, line.start, line.end)) {
    setFont(ctx, base, seg.run);
    const w = ctx.measureText(text.slice(seg.start, seg.end)).width;
    if (seg.run?.highlight) {
      ctx.fillStyle = seg.run.highlight;
      ctx.fillRect(cx, y - lineHeight / 2, w, lineHeight);
    }
    cx += w;
  }
  cx = x0;
  const segs = segmentsOf(runs, line.start, line.end);
  const baseUnder = base.textDecoration === "underline";
  const baseStrike = base.textDecoration === "line-through";
  const decorated = baseUnder || baseStrike || segs.some((g) => g.run?.underline || g.run?.strike);
  const mixed = segs.some((g) => g.run?.fontSize && g.run.fontSize !== base.fontSize);
  // Pieces of several sizes, or with lines under or through them, sit on one
  // baseline (the biggest font's); otherwise each is centred on the line as before.
  let baseline: number | null = null;
  const savedBaseline = ctx.textBaseline;
  if (decorated || mixed) {
    let biggest: TextRun | null = null;
    for (const g of segs) if ((g.run?.fontSize ?? base.fontSize) > (biggest?.fontSize ?? base.fontSize)) biggest = g.run;
    setFont(ctx, base, biggest);
    baseline = baselineOf(ctx, y);
    ctx.textBaseline = "alphabetic";
  }
  for (const seg of segs) {
    const piece = text.slice(seg.start, seg.end);
    setFont(ctx, base, seg.run);
    const py = baseline ?? y;
    if (stroke) {
      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = stroke.width;
      ctx.strokeText(piece, cx, py);
    }
    const color = seg.run?.color ?? base.color;
    ctx.fillStyle = color;
    ctx.fillText(piece, cx, py);
    const w = ctx.measureText(piece).width;
    if (baseline !== null && piece.trim()) {
      const size = seg.run?.fontSize ?? base.fontSize;
      const thick = Math.max(1, size / 16);
      if (seg.run?.underline ?? baseUnder) ctx.fillRect(cx, baseline + size * 0.1, w, thick);
      if (seg.run?.strike ?? baseStrike) ctx.fillRect(cx, baseline - size * 0.28, w, thick);
    }
    cx += w;
  }
  ctx.textBaseline = savedBaseline;
  ctx.textAlign = savedAlign;
  setFont(ctx, base, null);
}

/** The style a character at `offset` is drawn in (for per-character animations). */
export function runAt(runs: readonly TextRun[], offset: number): TextRun | null {
  for (const r of runs) if (offset >= r.start && offset < r.end) return r;
  return null;
}

/**
 * A run as a tool call names it: by the words it covers (`match`, the
 * `occurrence`-th time they appear, 1 by default, or "all"), or by offsets.
 */
export interface RunSpec {
  match?: string;
  occurrence?: number | "all";
  start?: number;
  end?: number;
  color?: string;
  fontWeight?: number | string;
  bold?: boolean;
  italic?: boolean;
  fontStyle?: "normal" | "italic";
  fontFamily?: string;
  fontSize?: number;
  underline?: boolean;
  strike?: boolean;
  highlight?: string;
}

const STYLE_KEYS = ["color", "fontWeight", "bold", "italic", "fontStyle", "fontFamily", "fontSize", "underline", "strike", "highlight"] as const;

/**
 * Runs for `text` from a tool call's specs, or an error that says what was
 * wrong (words not found, offsets out of range, no style given). Later specs
 * win where they overlap.
 */
export function runsFromSpecs(text: string, specs: readonly RunSpec[]): { runs: TextRun[] } | { error: string } {
  const runs: TextRun[] = [];
  for (const [i, spec] of specs.entries()) {
    const at = `runs[${i}]`;
    if (!spec || typeof spec !== "object") return { error: `${at} must be an object` };
    const style: { -readonly [K in keyof TextRun]?: TextRun[K] } = {};
    if (typeof spec.color === "string" && spec.color) style.color = spec.color;
    if (typeof spec.highlight === "string" && spec.highlight) style.highlight = spec.highlight;
    if (typeof spec.fontFamily === "string" && spec.fontFamily.trim()) style.fontFamily = spec.fontFamily.trim();
    if (typeof spec.fontSize === "number" && spec.fontSize > 0) style.fontSize = spec.fontSize;
    const weight = spec.bold === true ? 700 : spec.bold === false ? 400 : spec.fontWeight === "bold" ? 700 : spec.fontWeight === "normal" ? 400 : Number(spec.fontWeight);
    if (Number.isFinite(weight) && weight >= 100 && weight <= 1000) style.fontWeight = weight;
    const slope = spec.italic === true ? "italic" : spec.italic === false ? "normal" : spec.fontStyle;
    if (slope === "italic" || slope === "normal") style.fontStyle = slope;
    if (typeof spec.underline === "boolean") style.underline = spec.underline;
    if (typeof spec.strike === "boolean") style.strike = spec.strike;
    if (!Object.keys(style).length) return { error: `${at} sets no style: give one of ${STYLE_KEYS.join(", ")}` };

    const ranges: [number, number][] = [];
    if (typeof spec.match === "string" && spec.match) {
      const found: number[] = [];
      for (let from = text.indexOf(spec.match); from >= 0; from = text.indexOf(spec.match, from + spec.match.length)) found.push(from);
      if (!found.length) return { error: `${at}: "${spec.match}" is not in the text` };
      if (spec.occurrence === "all") for (const f of found) ranges.push([f, f + spec.match.length]);
      else {
        const n = spec.occurrence ?? 1;
        const f = found[n - 1];
        if (!Number.isInteger(n) || n < 1 || f === undefined) return { error: `${at}: "${spec.match}" appears ${found.length} time(s), not ${n}` };
        ranges.push([f, f + spec.match.length]);
      }
    } else if (Number.isInteger(spec.start) && Number.isInteger(spec.end)) {
      const s = spec.start!;
      const e = spec.end!;
      if (s < 0 || e > text.length || e <= s) return { error: `${at}: start ${s} and end ${e} must satisfy 0 <= start < end <= ${text.length}` };
      ranges.push([s, e]);
    } else {
      return { error: `${at} needs match (the words to style) or start and end (offsets into the text)` };
    }
    for (const [s, e] of ranges) runs.push({ start: s, end: e, ...style });
  }
  return { runs: flattenRuns(runs) };
}

/** Overlapping runs as non-overlapping ones; where two overlap, the later one's settings win. */
function flattenRuns(runs: readonly TextRun[]): TextRun[] {
  const cuts = [...new Set(runs.flatMap((r) => [r.start, r.end]))].sort((a, b) => a - b);
  const out: TextRun[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const s = cuts[i]!;
    const e = cuts[i + 1]!;
    let merged: Omit<TextRun, "start" | "end"> | null = null;
    for (const r of runs) {
      if (r.start <= s && r.end >= e) {
        const { start: _s, end: _e, ...look } = r;
        merged = { ...(merged ?? {}), ...look };
      }
    }
    if (!merged) continue;
    const prev = out[out.length - 1];
    if (prev && prev.end === s && lookKey(prev) === lookKey(merged)) {
      out[out.length - 1] = { ...prev, end: e };
    } else out.push({ start: s, end: e, ...merged });
  }
  return out;
}

/** A run's settings as one string, offsets left out, for telling two looks apart. */
function lookKey(r: Partial<TextRun>): string {
  return JSON.stringify(Object.entries(r).filter(([k, v]) => k !== "start" && k !== "end" && v !== undefined).sort(([a], [b]) => a.localeCompare(b)));
}

/** A run's settings without its offsets. */
export type RunLook = Omit<TextRun, "start" | "end">;

/** Changes to the words in a range: a value sets it, null hands it back to the clip's own style. */
export type RunLookChange = { -readonly [K in keyof RunLook]?: RunLook[K] | null };

/**
 * `runs` with [start, end) restyled by `change` (the text panel's buttons on a
 * selection). Settings the change leaves out stay as they were; a run left
 * with no settings is dropped, and neighbours that now look the same join.
 */
export function restyleRange(runs: readonly TextRun[], start: number, end: number, change: RunLookChange): TextRun[] {
  if (end <= start) return [...runs];
  const merged = flattenRuns([...runs, { start, end, ...(change as RunLook) }]);
  const out: TextRun[] = [];
  for (const r of merged) {
    const look = Object.fromEntries(Object.entries(r).filter(([k, v]) => k !== "start" && k !== "end" && v !== null && v !== undefined)) as RunLook;
    if (!Object.keys(look).length) continue;
    const prev = out[out.length - 1];
    if (prev && prev.end === r.start && lookKey(prev) === lookKey(look)) out[out.length - 1] = { ...prev, end: r.end };
    else out.push({ start: r.start, end: r.end, ...look });
  }
  return out;
}

/** Every setting cleared over [start, end): those words back in the clip's own style. */
export function clearRange(runs: readonly TextRun[], start: number, end: number): TextRun[] {
  const all: RunLookChange = { color: null, fontWeight: null, fontStyle: null, highlight: null, fontSize: null, fontFamily: null, underline: null, strike: null };
  return restyleRange(runs, start, end, all);
}

/** The pieces of [start, end) as they are drawn: each with the run over it, or null where the clip's style shows. */
export function looksOver(runs: readonly TextRun[], start: number, end: number): (TextRun | null)[] {
  return segmentsOf(runs, start, end).map((s) => s.run);
}
