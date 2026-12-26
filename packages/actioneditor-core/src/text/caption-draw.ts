/**
 * Drawing a subtitle on the export's canvas.
 *
 * This was `VideoEngine.renderSubtitleToCanvasCtx`, which chose a drawing with
 * a `switch` on `animationStyle` that knew five animations and drew anything
 * else as static text: an animation registered with `registerCaptionAnimation`
 * played in the preview and exported as a still. It now asks the same registry
 * the preview asks (caption-animation-renderer.ts):
 *
 * - an animation with a drawing of its own (the five the `switch` had) is
 *   drawn by it, call for call as before (test/caption-export-draw.test.ts);
 * - any other registered animation is drawn from the frame its `render`
 *   returns, by `drawCaptionFrame`, the drawing the preview uses;
 * - a name nothing is registered under is static text, as it was.
 *
 * So a new animation is a registry entry (the header of
 * caption-animation-renderer.ts says how). Do not bring back a `switch` on
 * `animationStyle` here.
 */

import type { Subtitle } from "../types/timeline";
import { getCaptionAnimation, renderAnimatedCaption } from "./caption-animation-renderer";
import {
  type CaptionCanvas,
  drawCaptionFrame,
  drawPlainCaption,
  scaleCaptionStyle,
} from "./caption-draw-builtins";
import { fontFamilyStack } from "./font-aliases";

export function drawSubtitle(
  ctx: CaptionCanvas,
  subtitle: Subtitle,
  canvasWidth: number,
  canvasHeight: number,
  time: number,
  renderScale: number = 1,
): void {
  const { text: rawText, style, words: rawWords, animationStyle, captionStyle: csRaw } = subtitle;
  if (!rawText || rawText.trim().length === 0) return;

  const animation = animationStyle ? getCaptionAnimation(animationStyle) : undefined;
  const animated = !!rawWords && rawWords.length > 0 && !!animation && animation.id !== "none";

  // No drawing of its own: the frame the animation renders, drawn as the preview draws it.
  if (animated && animation && !animation.draw) {
    drawCaptionFrame(ctx, subtitle, renderAnimatedCaption(subtitle, time), canvasWidth, canvasHeight, {
      scale: renderScale,
      animationId: animation.id,
    });
    return;
  }

  // Scale pixel-based captionStyle values for export at different resolutions
  const cs = (csRaw && renderScale !== 1)
    ? scaleCaptionStyle(csRaw, renderScale)
    : csRaw;

  // Apply text transform from captionStyle
  const txform = cs?.textTransform;
  const applyTx = (t: string) => txform === "uppercase" ? t.toUpperCase() : txform === "lowercase" ? t.toLowerCase() : t;
  const text = applyTx(rawText);
  const words = rawWords?.map(w => ({ ...w, text: applyTx(w.text) }));

  ctx.save();

  // Scale pixel-based subtitle values for export at different resolutions
  const s = renderScale;
  // Prefer captionStyle values, fall back to legacy subtitle.style. These three are
  // scaled here, so they come from the style as saved: `cs` has them scaled already,
  // and a 4K project exported at 1080p had its captions at half their size.
  const fontSize = Math.round((csRaw?.font?.size || style?.fontSize || 24) * s);
  const fontFamily = cs?.font?.family || style?.fontFamily || "Inter";
  const fontWeight = cs?.font?.weight || 700;
  const color = cs?.font?.color || style?.color || "#ffffff";
  const fontOpacity = cs?.font?.opacity ?? 1;
  const backgroundColor = cs?.background?.color || style?.backgroundColor || "rgba(0, 0, 0, 0.7)";
  const bgPadding = Math.round((csRaw?.background?.padding || 10) * s);
  const bgRadius = Math.round((csRaw?.background?.borderRadius || csRaw?.border?.radius || 0) * s);
  const bgOpacity = cs?.background?.opacity;
  const alignOffsetX = cs?.align?.offsetX;
  const alignOffsetY = cs?.align?.offsetY;
  const hasOffsets = alignOffsetX != null || alignOffsetY != null;
  // When fine-tune offsets are set, force "center" anchor so the translate
  // is the sole positioning authority (otherwise offset + preset stack).
  const position = hasOffsets ? "center"
    : (style?.position || (cs?.align?.vertical === "middle" ? "center" : cs?.align?.vertical) || "bottom");
  const hAlign = hasOffsets ? "center" : (cs?.align?.horizontal || "center");
  const highlightColor = cs?.active?.font?.color || style?.highlightColor || "#ffff00";
  const upcomingColor = style?.upcomingColor || "rgba(255,255,255,0.5)";
  const wordsPerLine = cs?.display?.wordsPerLine || style?.wordsPerLine || 3;
  const linesToShow = cs?.display?.lines || style?.linesToShow || 1;

  if (hasOffsets) {
    const dx = alignOffsetX != null ? (alignOffsetX - 0.5) * canvasWidth : 0;
    const dy = alignOffsetY != null ? (alignOffsetY - 0.5) * canvasHeight : 0;
    ctx.translate(dx, dy);
  }

  ctx.font = `${fontWeight} ${fontSize}px ${fontFamilyStack(fontFamily)}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  // ── No words, no animation, or a name nothing is registered under: plain text ──
  if (!animated || !animation?.draw || !words) {
    drawPlainCaption(ctx, text, fontSize, fontFamily, fontWeight, color, fontOpacity,
      backgroundColor, bgPadding, bgRadius, bgOpacity, hAlign,
      canvasWidth, canvasHeight, position, cs);
    ctx.restore();
    return;
  }

  // ── Find active word index ──
  let activeWordIdx = -1;
  for (let i = 0; i < words.length; i++) {
    if (time >= words[i].startTime && time < words[i].endTime) {
      activeWordIdx = i;
      break;
    }
  }
  // If between words, find the next upcoming word
  if (activeWordIdx === -1) {
    for (let i = 0; i < words.length; i++) {
      if (time < words[i].startTime) {
        // Between previous and this word — show the chunk containing this word
        activeWordIdx = i;
        break;
      }
    }
    // If past all words, show last chunk
    if (activeWordIdx === -1) {
      activeWordIdx = words.length - 1;
    }
  }

  animation.draw(ctx, {
    words, activeWordIdx, time,
    fontSize, fontFamily, fontWeight, color, fontOpacity,
    highlightColor, upcomingColor,
    backgroundColor, bgPadding, bgRadius, bgOpacity, hAlign,
    canvasWidth, canvasHeight, position,
    wordsPerLine, linesToShow, renderScale: s, cs,
  });

  ctx.restore();
}
