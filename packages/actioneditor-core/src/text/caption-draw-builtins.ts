/**
 * How each built-in caption animation is drawn on a canvas.
 *
 * Two kinds of drawing live here:
 *
 * - `drawCaptionFrame` draws the frame an animation's `render` returns (a list
 *   of words, each with its opacity, scale, offset and colour). It is the
 *   drawing the editor's preview has always used for every animation, and the
 *   one the export uses for an animation that has no drawing of its own: the
 *   three newer built-ins (pop, fade, slide) and every registered one.
 * - `drawKaraokeCaption` … `drawTypewriterCaption` are the export's own
 *   drawings of the five older built-ins, moved here unchanged from
 *   `VideoEngine` (where a `switch` picked between them) so that the registry
 *   entry of an animation holds both what it previews as and what it exports
 *   as. test/caption-export-draw.test.ts holds every call they made before the
 *   move.
 *
 * Nothing here knows which animation it is drawing for: caption-draw.ts asks
 * the registry (caption-animation-renderer.ts) and calls in.
 */

import type { CaptionStyle, Subtitle } from "../types/timeline";
import type { AnimatedCaptionFrame, WordSegment } from "./caption-animation-renderer";
import {
  captionPopScale,
  joinCaptionWords,
  layoutCaptionRow,
  poppedWordX,
  spaceWidth,
} from "./caption-layout";
import { fontFamilyStack } from "./font-aliases";

/** The canvas a caption is drawn on: the export's, or the preview's. */
export type CaptionCanvas = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/**
 * A copy of a CaptionStyle with every pixel value multiplied by `scale`, for a
 * frame that is not the size the project was laid out at.
 */
export function scaleCaptionStyle(cs: CaptionStyle, scale: number): CaptionStyle {
  const sn = (v: number | undefined): number | undefined =>
    v !== undefined ? Math.round(v * scale) : undefined;
  return {
    ...cs,
    font: cs.font ? { ...cs.font, size: sn(cs.font.size) } : cs.font,
    stroke: cs.stroke
      ? { ...cs.stroke, width: sn(cs.stroke.width) }
      : cs.stroke,
    shadow: cs.shadow
      ? { ...cs.shadow, blur: sn(cs.shadow.blur), x: sn(cs.shadow.x), y: sn(cs.shadow.y) }
      : cs.shadow,
    border: cs.border
      ? { ...cs.border, width: sn(cs.border.width), radius: sn(cs.border.radius) }
      : cs.border,
    background: cs.background
      ? { ...cs.background, padding: sn(cs.background.padding), borderRadius: sn(cs.background.borderRadius) }
      : cs.background,
    padding: cs.padding
      ? { top: sn(cs.padding.top), right: sn(cs.padding.right), bottom: sn(cs.padding.bottom), left: sn(cs.padding.left) }
      : cs.padding,
    active: cs.active
      ? { ...cs.active, stroke: cs.active.stroke ? { ...cs.active.stroke, width: sn(cs.active.stroke.width) } : cs.active.stroke }
      : cs.active,
  };
}

// ─── The frame drawing: what the preview draws, for any animation ────────────

function segmentColor(segment: WordSegment, baseColor: string, highlightColor?: string): string {
  if (segment.color) {
    if (segment.color.startsWith("linear-gradient")) return highlightColor || "#ffff00";
    if (segment.color === "transparent") return "rgba(0,0,0,0)";
    return segment.color;
  }
  switch (segment.style) {
    case "highlighted":
    case "active":
      return highlightColor || "#ffff00";
    case "hidden":
      return "rgba(0,0,0,0)";
    default:
      return baseColor;
  }
}

export interface CaptionFrameDrawOptions {
  /**
   * Canvas pixels per caption pixel (the export's render scale). Sizes in the
   * style, the padding round the words and a word's offsets are multiplied by it.
   */
  readonly scale?: number;
  /** The animation the frame came from, for the room its active word needs. Default: the subtitle's own. */
  readonly animationId?: string;
}

/**
 * Draw one frame of an animated caption: the words in rows of
 * `display.wordsPerLine`, on one plate, each word with the opacity, scale,
 * offset and colour the animation gave it.
 *
 * The same steps, in the same order, as `renderAnimatedSubtitle` in the
 * editor's preview (editor/preview/canvas-renderers.ts), so that an animation
 * exports the way it previews. Two things are read the export's way: a
 * caption with no `style.position` is placed by `captionStyle.align.vertical`,
 * and sizes follow `scale`.
 */
export function drawCaptionFrame(
  ctx: CaptionCanvas,
  subtitle: Subtitle,
  frame: AnimatedCaptionFrame,
  canvasWidth: number,
  canvasHeight: number,
  options: CaptionFrameDrawOptions = {},
): void {
  if (!frame.visible || frame.segments.length === 0) return;

  const scale = options.scale ?? 1;
  const style = subtitle.style;
  const cs = subtitle.captionStyle && scale !== 1
    ? scaleCaptionStyle(subtitle.captionStyle, scale)
    : subtitle.captionStyle;

  ctx.save();

  const textTransform = cs?.textTransform;
  const applyTransform = (t: string) =>
    textTransform === "uppercase" ? t.toUpperCase() : textTransform === "lowercase" ? t.toLowerCase() : t;

  // The size is scaled from the unscaled style: `cs` has it rounded already.
  const fontSize = (subtitle.captionStyle?.font?.size || style?.fontSize || 24) * scale;
  const fontFamily = cs?.font?.family || style?.fontFamily || "Inter";
  const fontWeight = cs?.font?.weight || 700;
  const baseColor = cs?.font?.color || style?.color || "#ffffff";
  const backgroundColor = style?.backgroundColor || "rgba(0, 0, 0, 0.7)";
  const alignOffsetX = cs?.align?.offsetX;
  const alignOffsetY = cs?.align?.offsetY;
  const hasOffsets = alignOffsetX != null || alignOffsetY != null;
  const position = hasOffsets
    ? "center"
    : style?.position || (cs?.align?.vertical === "middle" ? "center" : cs?.align?.vertical) || "bottom";
  const wordsPerLine = cs?.display?.wordsPerLine || style?.wordsPerLine || 4;
  const maxLines = cs?.display?.lines || 0; // 0 = show all
  const hAlign = hasOffsets ? "center" : cs?.align?.horizontal || "center";

  if (hasOffsets) {
    const dx = alignOffsetX != null ? (alignOffsetX - 0.5) * canvasWidth : 0;
    const dy = alignOffsetY != null ? (alignOffsetY - 0.5) * canvasHeight : 0;
    ctx.translate(dx, dy);
  }

  ctx.font = `${fontWeight} ${fontSize}px ${fontFamilyStack(fontFamily)}`;
  ctx.textBaseline = "middle";

  const lineHeight = fontSize * 1.5;
  const linePadX = 20 * scale;
  const linePadY = 10 * scale;

  // Split segments into rows of wordsPerLine
  const allRows: WordSegment[][] = [];
  for (let i = 0; i < frame.segments.length; i += wordsPerLine) {
    allRows.push(frame.segments.slice(i, i + wordsPerLine));
  }

  // Max-lines limit: a window of N rows around the active word
  let rows = allRows;
  if (maxLines > 0 && allRows.length > maxLines) {
    let activeRowIdx = 0;
    for (let ri = 0; ri < allRows.length; ri++) {
      if (allRows[ri].some((seg) => seg.style === "highlighted" || seg.style === "active")) {
        activeRowIdx = ri;
        break;
      }
    }
    let startRow = Math.max(0, activeRowIdx - Math.floor(maxLines / 2));
    if (startRow + maxLines > allRows.length) {
      startRow = Math.max(0, allRows.length - maxLines);
    }
    rows = allRows.slice(startRow, startRow + maxLines);
  }

  const numLines = rows.length;

  // Each row is laid out once, with room for the word that grows.
  const pop = captionPopScale(options.animationId ?? subtitle.animationStyle);
  const space = spaceWidth(ctx);
  const rowLayouts = rows.map((row) =>
    layoutCaptionRow(
      row.map((seg) => ctx.measureText(applyTransform(seg.text)).width),
      space,
      pop,
      row.map((seg) => seg.text),
    ),
  );
  const maxRowWidth = Math.max(...rowLayouts.map((l) => l.width));

  const totalHeight = numLines * lineHeight;
  const bgWidth = maxRowWidth + linePadX * 2;
  const bgHeight = totalHeight + linePadY * 2;

  let blockTopY: number;
  if (position === "top") {
    blockTopY = fontSize * 1.5;
  } else if (position === "center") {
    blockTopY = canvasHeight / 2 - bgHeight / 2;
  } else {
    blockTopY = canvasHeight - fontSize * 1.5 - bgHeight;
  }

  // Plate
  const bgRadius = cs?.background?.borderRadius || cs?.border?.radius || Math.min(12 * scale, bgHeight / 2);
  let bgX: number;
  if (hAlign === "left") bgX = linePadX;
  else if (hAlign === "right") bgX = canvasWidth - bgWidth - linePadX;
  else bgX = canvasWidth / 2 - bgWidth / 2;
  const bgOpacity = cs?.background?.opacity;
  if (bgOpacity == null || bgOpacity > 0) {
    ctx.globalAlpha = bgOpacity ?? 1;
    ctx.fillStyle = cs?.background?.color || backgroundColor;
    ctx.beginPath();
    ctx.roundRect(bgX, blockTopY, bgWidth, bgHeight, Math.min(bgRadius, bgHeight / 2));
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  // Border outline
  const border = cs?.border;
  if (border && border.width && border.width > 0) {
    ctx.globalAlpha = border.opacity ?? 1;
    ctx.strokeStyle = border.color || "#ffffff";
    ctx.lineWidth = border.width;
    ctx.beginPath();
    ctx.roundRect(bgX, blockTopY, bgWidth, bgHeight, Math.min(bgRadius, bgHeight / 2));
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Shadow for the words
  if (cs?.shadow && (cs.shadow.blur || cs.shadow.x || cs.shadow.y)) {
    ctx.shadowColor = cs.shadow.color || "#000000";
    ctx.shadowBlur = cs.shadow.blur || 0;
    ctx.shadowOffsetX = cs.shadow.x || 0;
    ctx.shadowOffsetY = cs.shadow.y || 0;
  }

  for (let lineIdx = 0; lineIdx < rows.length; lineIdx++) {
    const row = rows[lineIdx];
    const layout = rowLayouts[lineIdx];
    const rowW = layout.width;
    let rowX: number;
    if (hAlign === "left") rowX = bgX + linePadX;
    else if (hAlign === "right") rowX = bgX + bgWidth - linePadX - rowW;
    else rowX = canvasWidth / 2 - rowW / 2;
    const lineY = blockTopY + linePadY + lineIdx * lineHeight + lineHeight / 2;

    for (let si = 0; si < row.length; si++) {
      const segment = row[si];
      const displayText = applyTransform(segment.text);
      const wordWidth = ctx.measureText(displayText).width;
      const xOffset = rowX + layout.offsets[si] + (segment.offsetX ?? 0) * scale;
      const wordY = lineY + segment.offsetY * scale;

      ctx.save();
      ctx.globalAlpha = segment.opacity * (cs?.font?.opacity ?? 1);

      const centerX = xOffset + wordWidth / 2;
      const centerY = wordY;

      ctx.translate(centerX, centerY);
      ctx.scale(segment.scale, segment.scale);
      ctx.translate(-centerX, -centerY);

      const isActive = segment.style === "highlighted" || segment.style === "active";
      const strokeConfig = isActive && cs?.active?.stroke?.width
        ? cs.active.stroke
        : cs?.stroke;
      if (strokeConfig && strokeConfig.width && strokeConfig.width > 0) {
        ctx.strokeStyle = strokeConfig.color || "#000000";
        ctx.lineWidth = strokeConfig.width;
        ctx.lineJoin = "round";
        ctx.strokeText(displayText, xOffset, wordY);
      }

      ctx.fillStyle = segmentColor(
        segment,
        baseColor,
        cs?.active?.font?.color || style?.highlightColor,
      );
      ctx.textAlign = "left";
      ctx.fillText(displayText, xOffset, wordY);

      ctx.restore();
    }
  }

  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;

  ctx.restore();
}

// ─── The export's own drawings of the five older animations ─────────────────

/**
 * What caption-draw.ts has worked out about a subtitle before it hands the
 * frame to an animation's own drawing: the words (text transform applied),
 * the style values in canvas pixels, and where the frame is in time.
 */
export interface CaptionDrawArgs {
  readonly words: readonly { text: string; startTime: number; endTime: number }[];
  /** The word being spoken; between words the next one, after the last the last. */
  readonly activeWordIdx: number;
  readonly time: number;
  readonly fontSize: number;
  readonly fontFamily: string;
  readonly fontWeight: number;
  readonly color: string;
  readonly fontOpacity: number;
  readonly highlightColor: string;
  readonly upcomingColor: string;
  readonly backgroundColor: string;
  readonly bgPadding: number;
  readonly bgRadius: number;
  readonly bgOpacity: number | undefined;
  readonly hAlign: string;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
  readonly position: string;
  readonly wordsPerLine: number;
  readonly linesToShow: number;
  readonly renderScale: number;
  /** The caption's rich style, already scaled. */
  readonly cs?: CaptionStyle;
}

/** Plain text subtitle — no animation */
export function drawPlainCaption(
  ctx: CaptionCanvas,
  text: string,
  fontSize: number,
  fontFamily: string,
  fontWeight: number,
  color: string,
  fontOpacity: number,
  backgroundColor: string,
  bgPadding: number,
  bgRadius: number,
  bgOpacity: number | undefined,
  hAlign: string,
  canvasWidth: number,
  canvasHeight: number,
  position: string,
  cs?: CaptionStyle,
): void {
  ctx.font = `${fontWeight} ${fontSize}px ${fontFamilyStack(fontFamily)}`;
  ctx.textAlign = hAlign as CanvasTextAlign;
  ctx.textBaseline = "middle";

  const lines = text.split("\n");
  const lineHeight = fontSize * 1.3;
  const totalHeight = lines.length * lineHeight;

  let baseY: number;
  if (position === "top") {
    baseY = fontSize * 2;
  } else if (position === "center") {
    baseY = canvasHeight / 2 - totalHeight / 2;
  } else {
    baseY = canvasHeight - fontSize * 2 - totalHeight;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.length === 0) continue;

    const y = baseY + i * lineHeight + lineHeight / 2;
    const metrics = ctx.measureText(line);
    const bgWidth = metrics.width + bgPadding * 2;
    const bgHeight = lineHeight + bgPadding;

    // Compute positions based on hAlign
    let textX: number;
    let bgX: number;
    if (hAlign === "left") {
      bgX = bgPadding;
      textX = bgX + bgPadding;
    } else if (hAlign === "right") {
      bgX = canvasWidth - bgWidth - bgPadding;
      textX = bgX + bgWidth - bgPadding;
    } else {
      bgX = canvasWidth / 2 - bgWidth / 2;
      textX = canvasWidth / 2;
    }

    // Background
    if (bgOpacity == null || bgOpacity > 0) {
      ctx.globalAlpha = bgOpacity ?? 1;
      ctx.fillStyle = backgroundColor;
      if (bgRadius > 0) {
        ctx.beginPath();
        (ctx as any).roundRect(bgX, y - bgHeight / 2, bgWidth, bgHeight, Math.min(bgRadius, bgHeight / 2));
        ctx.fill();
      } else {
        ctx.fillRect(bgX, y - bgHeight / 2, bgWidth, bgHeight);
      }
    }

    // Border
    const border = cs?.border;
    if (border && border.width && border.width > 0) {
      ctx.globalAlpha = border.opacity ?? 1;
      ctx.strokeStyle = border.color || "#ffffff";
      ctx.lineWidth = border.width;
      ctx.beginPath();
      (ctx as any).roundRect(bgX, y - bgHeight / 2, bgWidth, bgHeight, Math.min(bgRadius, bgHeight / 2));
      ctx.stroke();
    }

    ctx.globalAlpha = fontOpacity;

    // Shadow
    if (cs?.shadow && (cs.shadow.blur || cs.shadow.x || cs.shadow.y)) {
      ctx.shadowColor = cs.shadow.color || "#000000";
      ctx.shadowBlur = cs.shadow.blur || 0;
      ctx.shadowOffsetX = cs.shadow.x || 0;
      ctx.shadowOffsetY = cs.shadow.y || 0;
    }

    // Stroke
    if (cs?.stroke && cs.stroke.width && cs.stroke.width > 0) {
      ctx.strokeStyle = cs.stroke.color || "#000000";
      ctx.lineWidth = cs.stroke.width;
      ctx.globalAlpha = fontOpacity * (cs.stroke.opacity ?? 1);
      ctx.lineJoin = "round";
      ctx.strokeText(line, textX, y);
      ctx.globalAlpha = fontOpacity;
    }

    // Text
    ctx.fillStyle = color;
    ctx.fillText(line, textX, y);

    // Reset shadow
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
  }
}

/**
 * Karaoke: chunked word display (ShotStack style).
 * Shows wordsPerLine words per line, linesToShow lines at once.
 * Active word highlighted, spoken words revert, upcoming words dimmed.
 */
export function drawKaraokeCaption(
  ctx: CaptionCanvas,
  words: readonly { text: string; startTime: number; endTime: number }[],
  activeWordIdx: number,
  time: number,
  fontSize: number,
  fontFamily: string,
  fontWeight: number,
  color: string,
  fontOpacity: number,
  highlightColor: string,
  upcomingColor: string,
  backgroundColor: string,
  bgPadding: number,
  bgRadius: number,
  bgOpacity: number | undefined,
  hAlign: string,
  canvasWidth: number,
  canvasHeight: number,
  position: string,
  wordsPerLine: number,
  linesToShow: number,
  cs?: CaptionStyle,
): void {
  ctx.font = `${fontWeight} ${fontSize}px ${fontFamilyStack(fontFamily)}`;
  ctx.textBaseline = "middle";

  const lineHeight = fontSize * 1.3;
  const totalChunkWords = wordsPerLine * linesToShow;

  // Determine which chunk to show based on active word
  const chunkIndex = Math.floor(Math.max(0, activeWordIdx) / totalChunkWords);
  const chunkStart = chunkIndex * totalChunkWords;
  const chunkEnd = Math.min(chunkStart + totalChunkWords, words.length);
  const chunkWords = words.slice(chunkStart, chunkEnd);

  if (chunkWords.length === 0) return;

  // Split chunk into lines
  const lines: typeof chunkWords[] = [];
  for (let i = 0; i < chunkWords.length; i += wordsPerLine) {
    lines.push(chunkWords.slice(i, i + wordsPerLine) as unknown as typeof chunkWords);
  }

  const totalHeight = lines.length * lineHeight;
  let baseY: number;
  if (position === "top") {
    baseY = fontSize * 2;
  } else if (position === "center") {
    baseY = canvasHeight / 2 - totalHeight / 2;
  } else {
    baseY = canvasHeight - fontSize * 2 - totalHeight;
  }

  // Shadow setup
  if (cs?.shadow && (cs.shadow.blur || cs.shadow.x || cs.shadow.y)) {
    ctx.shadowColor = cs.shadow.color || "#000000";
    ctx.shadowBlur = cs.shadow.blur || 0;
    ctx.shadowOffsetX = cs.shadow.x || 0;
    ctx.shadowOffsetY = cs.shadow.y || 0;
  }

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const lineWords = lines[lineIdx];
    const y = baseY + lineIdx * lineHeight + lineHeight / 2;

    // Word positions come from the shared layout so the line does not move as
    // the pop travels along it, and so the popped word has somewhere to grow.
    const wordWidths = lineWords.map((w) => ctx.measureText(w.text).width);
    const layout = layoutCaptionRow(
      wordWidths,
      spaceWidth(ctx),
      captionPopScale("karaoke"),
      lineWords.map((w) => w.text),
    );
    const bgWidth = layout.width + bgPadding * 2;
    const bgHeight = lineHeight + bgPadding;
    const radius = bgRadius || Math.min(6, bgHeight / 2);

    // Compute background X based on hAlign
    let bgX: number;
    if (hAlign === "left") bgX = bgPadding;
    else if (hAlign === "right") bgX = canvasWidth - bgWidth - bgPadding;
    else bgX = canvasWidth / 2 - bgWidth / 2;
    const bgY = y - bgHeight / 2;

    // Draw background
    if (bgOpacity == null || bgOpacity > 0) {
      ctx.globalAlpha = bgOpacity ?? 1;
      ctx.fillStyle = backgroundColor;
      ctx.beginPath();
      (ctx as any).roundRect(bgX, bgY, bgWidth, bgHeight, Math.min(radius, bgHeight / 2));
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    // Border outline
    const border = cs?.border;
    if (border && border.width && border.width > 0) {
      ctx.globalAlpha = border.opacity ?? 1;
      ctx.strokeStyle = border.color || "#ffffff";
      ctx.lineWidth = border.width;
      ctx.beginPath();
      (ctx as any).roundRect(bgX, bgY, bgWidth, bgHeight, Math.min(radius, bgHeight / 2));
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Compute row origin X based on hAlign
    let rowX: number;
    if (hAlign === "left") rowX = bgX + bgPadding;
    else if (hAlign === "right") rowX = bgX + bgWidth - bgPadding - layout.width;
    else rowX = canvasWidth / 2 - layout.width / 2;

    // Draw words with per-word coloring
    for (let wi = 0; wi < lineWords.length; wi++) {
      const word = lineWords[wi];
      const isActive = time >= word.startTime && time < word.endTime;
      const xCursor = rowX + layout.offsets[wi];

      // Stroke for text
      const strokeConfig = isActive && cs?.active?.stroke?.width
        ? cs.active.stroke
        : cs?.stroke;
      if (strokeConfig && strokeConfig.width && strokeConfig.width > 0) {
        ctx.strokeStyle = strokeConfig.color || "#000000";
        ctx.lineWidth = strokeConfig.width;
        ctx.lineJoin = "round";
        ctx.globalAlpha = fontOpacity;
        ctx.textAlign = "left";
        ctx.strokeText(word.text, xCursor, y);
      }

      ctx.globalAlpha = fontOpacity;

      if (isActive) {
        // Active word — highlighted
        ctx.fillStyle = highlightColor;
      } else if (time >= word.endTime) {
        // Spoken word — revert to base color
        ctx.fillStyle = color;
      } else {
        // Upcoming word — dimmed
        ctx.fillStyle = upcomingColor;
      }

      ctx.textAlign = "left";
      ctx.fillText(word.text, xCursor, y);
    }
  }

  // Reset shadow
  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
}

/** Word-highlight: full text shown, active word highlighted & scaled */
export function drawWordHighlightCaption(
  ctx: CaptionCanvas,
  words: readonly { text: string; startTime: number; endTime: number }[],
  activeWordIdx: number,
  time: number,
  fontSize: number,
  fontFamily: string,
  color: string,
  highlightColor: string,
  upcomingColor: string,
  backgroundColor: string,
  canvasWidth: number,
  canvasHeight: number,
  position: string,
  renderScale: number = 1,
  wordsPerLine?: number,
  linesToShow?: number,
): void {
  const lineHeight = fontSize * 1.3;
  ctx.font = `bold ${fontSize}px ${fontFamilyStack(fontFamily)}`;
  const pop = captionPopScale("word-highlight");

  // The cue's words in the lines the chunker laid out (display.wordsPerLine
  // and display.lines), like the karaoke style. Every word used to sit on
  // one row, so a six-word cue at a phone-sized face ran off both edges.
  const perLine = Math.max(1, Math.floor(wordsPerLine ?? words.length));
  const maxRows = Math.max(1, Math.floor(linesToShow ?? 1));
  const rows: (typeof words)[] = [];
  if (wordsPerLine && wordsPerLine > 0) {
    for (let i = 0; i < words.length && rows.length < maxRows; i += perLine) {
      rows.push(words.slice(i, i + perLine));
    }
    // Whatever the budget left over goes on the last row rather than off screen.
    const shown = rows.reduce((n, row) => n + row.length, 0);
    if (shown < words.length && rows.length > 0) {
      rows[rows.length - 1] = [...rows[rows.length - 1], ...words.slice(shown)];
    }
  } else {
    rows.push(words);
  }

  const totalHeight = rows.length * lineHeight;
  let firstRowY: number;
  if (position === "top") {
    firstRowY = fontSize * 2 + lineHeight / 2;
  } else if (position === "center") {
    firstRowY = canvasHeight / 2 - totalHeight / 2 + lineHeight / 2;
  } else {
    firstRowY = canvasHeight - fontSize * 2 - totalHeight + lineHeight / 2;
  }

  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const rowWords = rows[rowIdx];
    const baseY = firstRowY + rowIdx * lineHeight;
    ctx.font = `bold ${fontSize}px ${fontFamilyStack(fontFamily)}`;
    const wordWidths = rowWords.map((w) => ctx.measureText(w.text).width);
    const layout = layoutCaptionRow(wordWidths, spaceWidth(ctx), pop, rowWords.map((w) => w.text));
    const bgWidth = layout.width + Math.round(24 * renderScale);
    const bgHeight = lineHeight + Math.round(4 * renderScale);

    // Background
    ctx.fillStyle = backgroundColor;
    const bgX = canvasWidth / 2 - bgWidth / 2;
    const bgY = baseY - bgHeight / 2;
    ctx.beginPath();
    const r = Math.round(6 * renderScale);
    ctx.moveTo(bgX + r, bgY);
    ctx.lineTo(bgX + bgWidth - r, bgY);
    ctx.quadraticCurveTo(bgX + bgWidth, bgY, bgX + bgWidth, bgY + r);
    ctx.lineTo(bgX + bgWidth, bgY + bgHeight - r);
    ctx.quadraticCurveTo(bgX + bgWidth, bgY + bgHeight, bgX + bgWidth - r, bgY + bgHeight);
    ctx.lineTo(bgX + r, bgY + bgHeight);
    ctx.quadraticCurveTo(bgX, bgY + bgHeight, bgX, bgY + bgHeight - r);
    ctx.lineTo(bgX, bgY + r);
    ctx.quadraticCurveTo(bgX, bgY, bgX + r, bgY);
    ctx.closePath();
    ctx.fill();

    // Draw words
    ctx.textAlign = "left";
    const rowX = canvasWidth / 2 - layout.width / 2;
    for (let i = 0; i < rowWords.length; i++) {
      const word = rowWords[i];
      const isActive = time >= word.startTime && time < word.endTime;
      const isSpoken = time >= word.endTime;
      let x = rowX + layout.offsets[i];

      if (isActive) {
        ctx.fillStyle = highlightColor;
        ctx.font = `bold ${Math.round(fontSize * pop)}px ${fontFamilyStack(fontFamily)}`;
        // Grow from the middle: a bigger font from the same left edge pushes only
        // rightwards, into the next word.
        x = poppedWordX(x, wordWidths[i], ctx.measureText(word.text).width);
      } else if (isSpoken) {
        ctx.fillStyle = color;
        ctx.font = `bold ${fontSize}px ${fontFamilyStack(fontFamily)}`;
      } else {
        ctx.fillStyle = upcomingColor;
        ctx.font = `bold ${fontSize}px ${fontFamilyStack(fontFamily)}`;
      }

      ctx.fillText(word.text, x, baseY);
      ctx.font = `bold ${fontSize}px ${fontFamilyStack(fontFamily)}`;
    }
  }
  ctx.textAlign = "center";
}

/** Word-by-word: show only the currently-spoken word */
export function drawWordByWordCaption(
  ctx: CaptionCanvas,
  words: readonly { text: string; startTime: number; endTime: number }[],
  activeWordIdx: number,
  time: number,
  fontSize: number,
  fontFamily: string,
  color: string,
  backgroundColor: string,
  canvasWidth: number,
  canvasHeight: number,
  position: string,
  renderScale: number = 1,
): void {
  const activeWord = words.find((w) => time >= w.startTime && time < w.endTime);
  if (!activeWord) return;

  const lineHeight = fontSize * 1.3;
  let baseY: number;
  if (position === "top") {
    baseY = fontSize * 2 + lineHeight / 2;
  } else if (position === "center") {
    baseY = canvasHeight / 2;
  } else {
    baseY = canvasHeight - fontSize * 2 - lineHeight / 2;
  }

  ctx.font = `bold ${Math.round(fontSize * 1.2)}px ${fontFamilyStack(fontFamily)}`;
  const metrics = ctx.measureText(activeWord.text);
  const bgWidth = metrics.width + Math.round(30 * renderScale);
  const bgHeight = lineHeight + Math.round(8 * renderScale);

  // Background
  ctx.fillStyle = backgroundColor;
  const bgX = canvasWidth / 2 - bgWidth / 2;
  const bgY = baseY - bgHeight / 2;
  ctx.beginPath();
  const r = Math.round(8 * renderScale);
  ctx.moveTo(bgX + r, bgY);
  ctx.lineTo(bgX + bgWidth - r, bgY);
  ctx.quadraticCurveTo(bgX + bgWidth, bgY, bgX + bgWidth, bgY + r);
  ctx.lineTo(bgX + bgWidth, bgY + bgHeight - r);
  ctx.quadraticCurveTo(bgX + bgWidth, bgY + bgHeight, bgX + bgWidth - r, bgY + bgHeight);
  ctx.lineTo(bgX + r, bgY + bgHeight);
  ctx.quadraticCurveTo(bgX, bgY + bgHeight, bgX, bgY + bgHeight - r);
  ctx.lineTo(bgX, bgY + r);
  ctx.quadraticCurveTo(bgX, bgY, bgX + r, bgY);
  ctx.closePath();
  ctx.fill();

  // Text
  ctx.fillStyle = color;
  ctx.textAlign = "center";
  ctx.fillText(activeWord.text, canvasWidth / 2, baseY);
}

/** Bounce: full text shown, active word has vertical bounce */
export function drawBounceCaption(
  ctx: CaptionCanvas,
  words: readonly { text: string; startTime: number; endTime: number }[],
  activeWordIdx: number,
  time: number,
  fontSize: number,
  fontFamily: string,
  color: string,
  highlightColor: string,
  backgroundColor: string,
  canvasWidth: number,
  canvasHeight: number,
  position: string,
  renderScale: number = 1,
): void {
  const lineHeight = fontSize * 1.3;
  ctx.font = `bold ${fontSize}px ${fontFamilyStack(fontFamily)}`;
  const wordWidths = words.map((w) => ctx.measureText(w.text).width);
  // Bouncing moves a word vertically, so it needs no horizontal headroom.
  const layout = layoutCaptionRow(
    wordWidths,
    spaceWidth(ctx),
    captionPopScale("bounce"),
    words.map((w) => w.text),
  );
  const bgWidth = layout.width + Math.round(24 * renderScale);
  const bgHeight = lineHeight + Math.round(12 * renderScale);

  let baseY: number;
  if (position === "top") {
    baseY = fontSize * 2 + lineHeight / 2;
  } else if (position === "center") {
    baseY = canvasHeight / 2;
  } else {
    baseY = canvasHeight - fontSize * 2 - lineHeight / 2;
  }

  // Background
  ctx.fillStyle = backgroundColor;
  ctx.fillRect(canvasWidth / 2 - bgWidth / 2, baseY - bgHeight / 2, bgWidth, bgHeight);

  // Draw words
  ctx.textAlign = "left";
  const rowX = canvasWidth / 2 - layout.width / 2;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const isActive = time >= word.startTime && time < word.endTime;
    let yOffset = 0;

    if (isActive) {
      // Bounce: sinusoidal vertical offset
      const progress = (time - word.startTime) / (word.endTime - word.startTime);
      yOffset = -Math.sin(progress * Math.PI) * fontSize * 0.3;
      ctx.fillStyle = highlightColor;
    } else {
      ctx.fillStyle = color;
    }

    ctx.fillText(word.text, rowX + layout.offsets[i], baseY + yOffset);
  }
  ctx.textAlign = "center";
}

/** Typewriter: reveal characters progressively based on word timing */
export function drawTypewriterCaption(
  ctx: CaptionCanvas,
  words: readonly { text: string; startTime: number; endTime: number }[],
  time: number,
  fontSize: number,
  fontFamily: string,
  color: string,
  backgroundColor: string,
  canvasWidth: number,
  canvasHeight: number,
  position: string,
  renderScale: number = 1,
): void {
  // Build the revealed text up to current time
  const shown: string[] = [];
  for (const word of words) {
    if (time >= word.endTime) {
      shown.push(word.text);
    } else if (time >= word.startTime) {
      // Partially reveal: calculate character progress
      const progress = (time - word.startTime) / (word.endTime - word.startTime);
      const chars = Array.from(word.text);
      shown.push(chars.slice(0, Math.ceil(progress * chars.length)).join(""));
      break;
    } else {
      break;
    }
  }

  // Spaced the way the words' script is written: none between Chinese words.
  const revealedText = joinCaptionWords(shown);
  if (revealedText.length === 0) return;

  drawPlainCaption(ctx, revealedText, fontSize, fontFamily, 700, color, 1,
    backgroundColor, Math.round(10 * renderScale), 0, undefined, "center", canvasWidth, canvasHeight, position);
}
