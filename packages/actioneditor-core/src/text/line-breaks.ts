/**
 * Where a paragraph of a title breaks into lines: at spaces, and between two
 * emoji or CJK characters, which need no space between them (a row of emoji
 * from a slide is one long "word" otherwise, and ran off the frame). Latin
 * text breaks exactly as before: a word wider than the box stays whole.
 *
 * With `breakWords` (a text style's own setting, as PowerPoint wraps), a word
 * wider than the box is cut between characters instead.
 *
 * Used by the export's title engine, the preview, and styled runs, so the
 * three break the same lines.
 */

// Emoji (pictographs, symbols, flags, keycaps) and CJK / kana / hangul.
const IDEOGRAPHIC = /[\p{Extended_Pictographic}\p{Regional_Indicator}⺀-鿿가-힯豈-﫿＀-￯]/u;

type Seg = { segment: string; index: number };

function graphemes(text: string): Seg[] {
  const Segmenter = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(t: string): Iterable<Seg> } }).Segmenter;
  if (Segmenter) return [...new Segmenter(undefined, { granularity: "grapheme" }).segment(text)];
  const out: Seg[] = [];
  let i = 0;
  for (const ch of text) {
    out.push({ segment: ch, index: i });
    i += ch.length;
  }
  return out;
}

/**
 * Offsets in `word` (0 < offset < length) where a line may break with no
 * space: before and after each emoji or CJK grapheme.
 */
export function breaksInside(word: string): number[] {
  if (!IDEOGRAPHIC.test(word)) return [];
  const out: number[] = [];
  const gs = graphemes(word);
  for (let i = 1; i < gs.length; i++) {
    if (IDEOGRAPHIC.test(gs[i - 1]!.segment) || IDEOGRAPHIC.test(gs[i]!.segment)) out.push(gs[i]!.index);
  }
  return out;
}

/**
 * The lines of one paragraph (no "\n" in it) as offsets into it, end
 * exclusive. `fits(start, end, first)` says whether text[start, end) fits the
 * box as the paragraph's first line or a later one (a hanging indent makes
 * the later ones narrower).
 * A space where a line breaks is dropped; spaces inside a line are kept. An
 * empty paragraph is one empty line.
 */
export function breakParagraph(
  para: string,
  fits: (start: number, end: number, first: boolean) => boolean,
  options: { breakWords?: boolean } = {},
): { start: number; end: number }[] {
  if (para === "") return [{ start: 0, end: 0 }];
  // Units: the pieces between break opportunities.
  const units: { start: number; end: number }[] = [];
  let at = 0;
  for (const word of para.split(" ")) {
    const ws = at;
    at += word.length + 1;
    const cuts = [0, ...breaksInside(word), word.length];
    for (let i = 0; i < cuts.length - 1; i++) {
      const u = { start: ws + cuts[i]!, end: ws + cuts[i + 1]! };
      if (options.breakWords && u.end - u.start > 1 && !fits(u.start, u.end, false)) units.push(...cutToFit(para, u, fits));
      else units.push(u);
    }
  }
  const lines: { start: number; end: number }[] = [];
  let lineStart = -1;
  let lineEnd = 0;
  for (const u of units) {
    if (lineStart < 0) {
      lineStart = u.start;
      lineEnd = u.end;
      continue;
    }
    if (lineEnd > lineStart && !fits(lineStart, u.end, lines.length === 0)) {
      lines.push({ start: lineStart, end: lineEnd });
      lineStart = u.start;
    }
    lineEnd = u.end;
  }
  if (lineStart >= 0 && lineEnd > lineStart) lines.push({ start: lineStart, end: lineEnd });
  return lines;
}

/** A word wider than the box as pieces that each fit, cut between graphemes (at least one per piece). */
function cutToFit(
  para: string,
  u: { start: number; end: number },
  fits: (start: number, end: number, first: boolean) => boolean,
): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let start = u.start;
  let end = u.start;
  for (const g of graphemes(para.slice(u.start, u.end))) {
    const gEnd = u.start + g.index + g.segment.length;
    if (end > start && !fits(start, gEnd, false)) {
      out.push({ start, end });
      start = end;
    }
    end = gEnd;
  }
  if (end > start) out.push({ start, end });
  return out;
}
