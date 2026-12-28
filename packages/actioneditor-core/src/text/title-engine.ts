import type { Transform, Keyframe } from "../types/timeline";
import type {
  TextClip,
  TextStyle,
  TextAnimation,
  TextRenderResult,
  TextMetrics,
  TextLineMetrics,
} from "./types";
import { DEFAULT_TEXT_STYLE, DEFAULT_TEXT_TRANSFORM } from "./types";
import { canvasFont } from "./font-aliases";
import { breakParagraph } from "./line-breaks";
import { bulletHang, decorationYs, hungWidth, drawStyledLine, hasDecoration, styledWidth, lineOffsets, runAt, runsForText, styledLines, type BaseFont } from "./styled-runs";
import { textAnimationEngine } from "./text-animation";
import { LayerCanvas } from "../video/layer-canvas";
import { fold3DTransform } from "../video/perspective-3d";

export interface CreateTextClipOptions {
  id?: string;
  trackId: string;
  startTime: number;
  duration?: number;
  text: string;
  style?: Partial<TextStyle>;
  transform?: Partial<Transform>;
  animation?: TextAnimation;
}

export interface UpdateTextClipOptions {
  text?: string;
  style?: Partial<TextStyle>;
  transform?: Partial<Transform>;
  startTime?: number;
  duration?: number;
  animation?: TextAnimation;
  keyframes?: Keyframe[];
  blendMode?: import("../video/types").BlendMode;
  blendOpacity?: number;
  emphasisAnimation?: import("../graphics/types").EmphasisAnimation;
  /**
   * Merge field this clip fills from. Pass `null` to unbind — `undefined` means
   * "leave it as it is", like every other field here.
   */
  mergeKey?: string | null;
  /**
   * Length/anchor policy for a composition whose duration is decided at
   * generate. Pass `null` to go back to plain fixed timing.
   */
  timing?: import("../types/timeline").ClipTimingPolicy | null;
  /** Words in a style of their own (styled-runs.ts). Pass `null` to clear them. */
  styledRuns?: import("./styled-runs").StyledRuns | null;
}

export class TitleEngine {
  private textClips: Map<string, TextClip> = new Map();
  private mergeFields: Map<string, string> = new Map();
  private canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  private ctx:
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null = null;
  /**
   * The canvas `renderText` draws each layer on. One canvas reused across
   * calls, not a full-frame allocation per text clip per frame: see
   * layer-canvas.ts for the VRAM it cost. `renderText` is synchronous and
   * every caller draws the result before rendering the next layer.
   */
  private layerCanvas = new LayerCanvas(1);

  initialize(width: number = 1920, height: number = 1080): void {
    if (typeof OffscreenCanvas !== "undefined") {
      this.canvas = new OffscreenCanvas(width, height);
    } else if (typeof document !== "undefined") {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      this.canvas = canvas;
    } else {
      // Server render: no canvas backend exists. Stay uninitialized instead of
      // throwing, so importing this module can never break SSR. The lazy
      // callers below re-initialize once a browser or worker owns the engine.
      return;
    }
    this.ctx = this.canvas.getContext("2d") as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D;
  }

  private requireContext():
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D {
    if (!this.ctx) {
      this.initialize();
    }
    if (!this.ctx) {
      throw new Error(
        "TitleEngine needs a canvas 2D context; measuring text requires a browser or worker environment.",
      );
    }
    return this.ctx;
  }

  createTextClip(options: CreateTextClipOptions): TextClip {
    const id = options.id || this.generateId();

    const style: TextStyle = {
      ...DEFAULT_TEXT_STYLE,
      ...options.style,
    };

    const transform: Transform = {
      ...DEFAULT_TEXT_TRANSFORM,
      ...options.transform,
    };

    const textClip: TextClip = {
      id,
      trackId: options.trackId,
      startTime: options.startTime,
      duration: options.duration ?? 5, // Default 5 seconds
      text: options.text,
      style,
      transform,
      animation: options.animation,
      keyframes: [],
    };

    this.textClips.set(id, textClip);
    return textClip;
  }

  getTextClip(id: string): TextClip | undefined {
    return this.textClips.get(id);
  }

  setMergeFields(fields: Array<{ find: string; replace: string }> | undefined): void {
    this.mergeFields.clear();
    if (fields) {
      for (const f of fields) {
        if (f.find && f.replace) this.mergeFields.set(f.find.toUpperCase(), f.replace);
      }
    }
  }

  private applyMerge(text: string): string {
    if (this.mergeFields.size === 0 || !text.includes("{{")) return text;
    return text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (match, key) => {
      const val = this.mergeFields.get(key.toUpperCase());
      return val !== undefined ? val : match;
    });
  }

  getAllTextClips(): TextClip[] {
    const clips = Array.from(this.textClips.values());
    if (this.mergeFields.size === 0) return clips;
    return clips.map((clip) => {
      const resolved = this.applyMerge(clip.text);
      return resolved === clip.text ? clip : { ...clip, text: resolved };
    });
  }

  getTextClipsForTrack(trackId: string): TextClip[] {
    return Array.from(this.textClips.values()).filter(
      (clip) => clip.trackId === trackId,
    );
  }

  updateTextClip(
    id: string,
    updates: UpdateTextClipOptions,
  ): TextClip | undefined {
    const existing = this.textClips.get(id);
    if (!existing) {
      return undefined;
    }

    const updatedClip: TextClip = {
      ...existing,
      text: updates.text ?? existing.text,
      startTime: updates.startTime ?? existing.startTime,
      duration: updates.duration ?? existing.duration,
      style: updates.style
        ? { ...existing.style, ...updates.style }
        : existing.style,
      transform: updates.transform
        ? { ...existing.transform, ...updates.transform }
        : existing.transform,
      animation: updates.animation ?? existing.animation,
      keyframes: updates.keyframes ?? existing.keyframes,
      blendMode: updates.blendMode ?? existing.blendMode,
      blendOpacity: updates.blendOpacity ?? existing.blendOpacity,
      emphasisAnimation:
        updates.emphasisAnimation ?? existing.emphasisAnimation,
      mergeKey:
        updates.mergeKey === null
          ? undefined
          : (updates.mergeKey ?? existing.mergeKey),
      timing:
        updates.timing === null
          ? undefined
          : (updates.timing ?? existing.timing),
      styledRuns:
        updates.styledRuns === null
          ? undefined
          : (updates.styledRuns ?? existing.styledRuns),
    };

    this.textClips.set(id, updatedClip);
    return updatedClip;
  }

  /**
   * Put a clip back exactly as it was, for undo.
   *
   * `updateTextClip` cannot do this: it merges style and transform and resolves the
   * rest with `??`, so a field the snapshot does not have — an animation or a set of
   * keyframes that the edit being undone introduced — survives the restore. Undoing
   * "add an entrance animation" left the animation in place. Identity stays with the
   * live clip so a stale snapshot cannot move a clip to another track.
   */
  replaceTextClip(id: string, snapshot: TextClip): TextClip | undefined {
    const existing = this.textClips.get(id);
    if (!existing) return undefined;
    const restored: TextClip = { ...snapshot, id, trackId: existing.trackId };
    this.textClips.set(id, restored);
    return restored;
  }

  updateText(id: string, text: string): TextClip | undefined {
    return this.updateTextClip(id, { text });
  }

  updateStyle(id: string, style: Partial<TextStyle>): TextClip | undefined {
    return this.updateTextClip(id, { style });
  }

  updatePosition(
    id: string,
    position: { x: number; y: number },
  ): TextClip | undefined {
    return this.updateTextClip(id, {
      transform: { position },
    });
  }

  deleteTextClip(id: string): boolean {
    return this.textClips.delete(id);
  }

  /**
   * Restores a previously deleted text clip, preserving its original ID and all properties.
   */
  restoreTextClip(clip: TextClip): TextClip {
    this.textClips.set(clip.id, { ...clip });
    return clip;
  }

  addKeyframe(clipId: string, keyframe: Keyframe): TextClip | undefined {
    const clip = this.textClips.get(clipId);
    if (!clip) {
      return undefined;
    }
    const existingIndex = clip.keyframes.findIndex(
      (kf) => kf.time === keyframe.time && kf.property === keyframe.property,
    );

    let newKeyframes: Keyframe[];
    if (existingIndex >= 0) {
      newKeyframes = [...clip.keyframes];
      newKeyframes[existingIndex] = keyframe;
    } else {
      newKeyframes = [...clip.keyframes, keyframe].sort(
        (a, b) => a.time - b.time,
      );
    }

    const updatedClip: TextClip = {
      ...clip,
      keyframes: newKeyframes,
    };

    this.textClips.set(clipId, updatedClip);
    return updatedClip;
  }

  removeKeyframe(clipId: string, keyframeId: string): TextClip | undefined {
    const clip = this.textClips.get(clipId);
    if (!clip) {
      return undefined;
    }

    const updatedClip: TextClip = {
      ...clip,
      keyframes: clip.keyframes.filter((kf) => kf.id !== keyframeId),
    };

    this.textClips.set(clipId, updatedClip);
    return updatedClip;
  }

  renderText(
    clip: TextClip,
    width: number,
    height: number,
    time: number = 0,
  ): TextRenderResult {
    const mergedText = this.applyMerge(clip.text);
    const renderClip = mergedText !== clip.text ? { ...clip, text: mergedText } : clip;

    const layer = this.layerCanvas.acquire(width, height);
    if (!layer) {
      throw new Error(
        "TitleEngine needs a canvas 2D context; rendering text requires a browser or worker environment.",
      );
    }
    const { canvas, ctx } = layer;

    const animatedState = textAnimationEngine.getAnimatedState(renderClip, time);
    let { opacity, transform, style, visibleText, characterStates } =
      animatedState;

    if (clip.emphasisAnimation && clip.emphasisAnimation.type !== "none") {
      const emphasisState = this.applyEmphasisAnimation(
        clip.emphasisAnimation,
        time,
      );
      opacity = opacity * emphasisState.opacity;
      transform = {
        ...transform,
        scale: {
          x: transform.scale.x * emphasisState.scale * emphasisState.scaleX,
          y: transform.scale.y * emphasisState.scale * emphasisState.scaleY,
        },
        position: {
          x: transform.position.x + emphasisState.offsetX,
          y: transform.position.y + emphasisState.offsetY,
        },
        rotation: transform.rotation + emphasisState.rotation,
      };
    }
    // The 3D tilt goes on last, over whatever the animation made of the size
    // and the turn; the preview folds it at the same place.
    transform = fold3DTransform(transform, { width, height });

    if (opacity <= 0 || visibleText.length === 0) {
      return {
        canvas,
        width,
        height,
        textMetrics: this.measureText("", clip.style, width),
      };
    }

    const wrapWidth = style.maxWidth ?? undefined;
    const metrics = this.measureText(visibleText, style, wrapWidth ?? width);

    ctx.save();

    const posX = transform.position.x * width;
    const posY = transform.position.y * height;

    ctx.translate(posX, posY);
    ctx.rotate((transform.rotation * Math.PI) / 180);
    ctx.scale(transform.scale.x, transform.scale.y);
    ctx.globalAlpha = opacity;

    this.applyTextStyle(ctx, style);

    // Words in a style of their own (styled-runs.ts): lines as offsets, so each piece knows its run.
    const runs = runsForText(clip.styledRuns, visibleText);
    const base: BaseFont = { fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight, fontStyle: style.fontStyle, color: style.color, textDecoration: style.textDecoration };
    // Underlined or struck text is drawn piece by piece too, on its baseline.
    const runLines = runs.length || hasDecoration(style.textDecoration)
      ? styledLines(ctx, visibleText, runs, base, wrapWidth, { breakWords: style.breakWords, hangBullets: style.hangBullets && style.textAlign === "left", bulletTab: style.bulletTab })
      : null;
    const plain = runLines ? null : this.wrapLines(visibleText, style, wrapWidth);
    const lines = runLines ? runLines.map((l) => visibleText.slice(l.start, l.end)) : plain!.map((l) => l.text);
    const lineHeight = style.fontSize * style.lineHeight;
    // Paragraphs a set space apart (TextStyle.paragraphSpacing): each line's middle below the first's.
    const offsets = lineOffsets(runLines ?? plain!, lineHeight, style.paragraphSpacing ?? 0);
    const totalHeight = offsets.height;
    let startY = -totalHeight / 2 + lineHeight / 2;

    if (style.verticalAlign === "top") {
      startY = 0;
    } else if (style.verticalAlign === "bottom") {
      startY = -totalHeight;
    }

    if (style.backgroundColor) {
      const bgWidth = metrics.width + 20;
      const bgHeight = totalHeight;
      ctx.fillStyle = style.backgroundColor;
      ctx.fillRect(-bgWidth / 2, -bgHeight / 2, bgWidth, bgHeight);
    }

    if (characterStates && characterStates.length > 0) {
      let charIdx = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const y = startY + offsets.y[i]!;
        let xOffset = 0;

        // Measured piece by piece where words have their own font, so the line centres as drawn.
        const lineWidth = runLines ? styledWidth(ctx, visibleText, runs, runLines[i]!.start, runLines[i]!.end, base) : ctx.measureText(line).width;
                const startX =
          style.textAlign === "center"
            ? -lineWidth / 2
            : style.textAlign === "right"
              ? -lineWidth
              : ((runLines ?? plain!)[i]!.indent ?? 0);

        // The text after a bullet starts at the tab (TextStyle.bulletTab), as the lines path draws it.
        const tab = runLines ? (runLines[i]!.tab ? { at: runLines[i]!.tab!.at - runLines[i]!.start, x: runLines[i]!.tab!.x } : undefined) : plain![i]!.tab;
        let k = 0;
        for (const char of line) {
          if (tab && k === tab.at) xOffset = tab.x - startX;
          if (charIdx < characterStates.length) {
            const charState = characterStates[charIdx];
            const run = runLines ? runAt(runs, runLines[i]!.start + k) : null;
            if (runLines) ctx.font = canvasFont(run?.fontFamily ?? style.fontFamily, run?.fontWeight ?? style.fontWeight, run?.fontStyle ?? style.fontStyle, run?.fontSize ?? style.fontSize);
            const charWidth = ctx.measureText(char).width;

            ctx.save();
            ctx.globalAlpha = opacity * charState.opacity;
            if (run?.highlight) {
              ctx.fillStyle = run.highlight;
              ctx.fillRect(startX + xOffset + charState.offsetX, y + charState.offsetY - lineHeight / 2, charWidth, lineHeight);
            }
            ctx.translate(
              startX + xOffset + charState.offsetX + charWidth / 2,
              y + charState.offsetY,
            );
            ctx.rotate((charState.rotation * Math.PI) / 180);
            ctx.scale(charState.scaleX ?? charState.scale, charState.scaleY ?? charState.scale);
            // Only a registered animation sets these (CharacterAnimationState).
            if (charState.skewX || charState.skewY) {
              ctx.transform(1, Math.tan(((charState.skewY ?? 0) * Math.PI) / 180), Math.tan(((charState.skewX ?? 0) * Math.PI) / 180), 1, 0, 0);
            }
            if (charState.blur && "filter" in ctx) ctx.filter = `blur(${charState.blur}px)`;

            if (style.strokeColor && style.strokeWidth) {
              ctx.strokeStyle = style.strokeColor;
              ctx.lineWidth = style.strokeWidth;
              ctx.strokeText(char, 0, 0);
            }
            ctx.fillStyle = charState.color ?? run?.color ?? style.color;
            ctx.fillText(char, 0, 0);
            // Lines under or through a letter move with it.
            const under = run?.underline ?? style.textDecoration === "underline";
            const strike = run?.strike ?? style.textDecoration === "line-through";
            if (under || strike) {
              const d = decorationYs(ctx, run?.fontSize ?? style.fontSize);
              if (under) ctx.fillRect(-charWidth / 2, d.under, charWidth, d.thick);
              if (strike) ctx.fillRect(-charWidth / 2, d.strike, charWidth, d.thick);
            }
            ctx.restore();

            xOffset += charWidth;
          }
          charIdx++;
          k += char.length;
        }
        charIdx++;
      }
    } else {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const y = startY + offsets.y[i]!;

        if (style.backgroundColor) {
          const lineMetrics = ctx.measureText(line);
          const bgWidth = lineMetrics.width + 20;
          const bgHeight = lineHeight;
          ctx.fillStyle = style.backgroundColor;
          ctx.fillRect(-bgWidth / 2, y - bgHeight / 2, bgWidth, bgHeight);
        }

        if (runLines) {
          {
          const ln = runLines[i]!;
          const stroke = style.strokeColor && style.strokeWidth ? { color: style.strokeColor, width: style.strokeWidth } : undefined;
          const lh = lineHeight * (ln.scale ?? 1);
          // A bulleted first line: the bullet at the edge, the text at the tab.
          if (ln.tab) {
            drawStyledLine(ctx, visibleText, runs, { start: ln.start, end: ln.tab.at }, 0, y, style.textAlign, base, stroke, lh);
            drawStyledLine(ctx, visibleText, runs, { start: ln.tab.at, end: ln.end }, ln.tab.x, y, style.textAlign, base, stroke, lh);
          } else drawStyledLine(ctx, visibleText, runs, ln, ln.indent ?? 0, y, style.textAlign, base, stroke, lh);
          }
          continue;
        }

        if (style.strokeColor && style.strokeWidth) {
          ctx.strokeStyle = style.strokeColor;
          ctx.lineWidth = style.strokeWidth;
          if (plain![i]!.tab) {
            ctx.strokeText(line.slice(0, plain![i]!.tab!.at), 0, y);
            ctx.strokeText(line.slice(plain![i]!.tab!.at), plain![i]!.tab!.x, y);
          } else ctx.strokeText(line, plain![i]!.indent ?? 0, y);
        }

        ctx.fillStyle = style.color;
        const pt = plain![i]!.tab;
        if (pt) {
          ctx.fillText(line.slice(0, pt.at), 0, y);
          ctx.fillText(line.slice(pt.at), pt.x, y);
        } else ctx.fillText(line, plain![i]!.indent ?? 0, y);
      }
    }

    ctx.restore();

    return {
      canvas,
      width,
      height,
      textMetrics: metrics,
    };
  }

  measureText(text: string, style: TextStyle, maxWidth?: number): TextMetrics {
    const ctx = this.requireContext();
    this.applyTextStyle(ctx, style);

    const lines = this.wrapLines(text, style, maxWidth);
    const lineHeight = style.fontSize * style.lineHeight;

    const lineMetrics: TextLineMetrics[] = lines.map((line) => {
      const measured = ctx.measureText(line.text);
      return {
        text: line.text,
        width: measured.width,
        height: lineHeight,
        baseline: style.fontSize * 0.8, // Approximate baseline
      };
    });

    const totalWidth = Math.max(...lineMetrics.map((l) => l.width));
    const totalHeight = lineOffsets(lines, lineHeight, style.paragraphSpacing ?? 0).height;

    return {
      width: totalWidth,
      height: totalHeight,
      lines: lineMetrics,
    };
  }

  /** The lines of a text in one style, each with the paragraph it is in. */
  private wrapLines(
    text: string,
    style: TextStyle,
    maxWidth?: number,
  ): { text: string; para: number; first: boolean; indent?: number; tab?: { at: number; x: number } }[] {
    const paragraphs = text.split("\n");
    if (!maxWidth) {
      return paragraphs.map((t, para) => ({ text: t, para, first: true }));
    }

    const ctx = this.requireContext();
    this.applyTextStyle(ctx, style);

    const lines: { text: string; para: number; first: boolean; indent?: number; tab?: { at: number; x: number } }[] = [];
    const hangs = style.hangBullets && style.textAlign === "left";

    // Breaks at spaces, and between emoji or CJK characters (line-breaks.ts).
    // An empty paragraph keeps its line.
    paragraphs.forEach((paragraph, para) => {
      // A bulleted paragraph's later lines start under its text (TextStyle.hangBullets).
      const w = (a: number, b: number) => ctx.measureText(paragraph.slice(a, b)).width;
      const h = hangs ? bulletHang(paragraph, (e) => w(0, e), style.bulletTab) : null;
      const hang = h?.x ?? 0;
      breakParagraph(paragraph, (a, b, first) => hungWidth(h, a, b, first, w) <= (first ? maxWidth : maxWidth - hang), { breakWords: style.breakWords })
        .forEach((l, i) =>
          lines.push({
            text: paragraph.slice(l.start, l.end),
            para,
            first: i === 0,
            ...(i > 0 && hang ? { indent: hang } : {}),
            ...(i === 0 && h && l.end > h.len ? { tab: { at: h.len, x: hang } } : {}),
          }),
        );
    });

    return lines.length > 0 ? lines : [{ text: "", para: 0, first: true }];
  }

  private applyTextStyle(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    style: TextStyle,
  ): void {
    const fontWeight =
      typeof style.fontWeight === "number"
        ? style.fontWeight.toString()
        : style.fontWeight;

    // A generic fallback: a face that has not loaded draws in a sans serif,
    // not the browser's default serif. A ShotStack name ("Montserrat
    // ExtraBold") draws its Google family at its own weight (font-aliases.ts).
    ctx.font = canvasFont(style.fontFamily, fontWeight, style.fontStyle, style.fontSize);
    ctx.fillStyle = style.color;
    ctx.textAlign = style.textAlign as CanvasTextAlign;
    ctx.textBaseline = "middle";
    if (style.shadowColor) {
      ctx.shadowColor = style.shadowColor;
      ctx.shadowBlur = style.shadowBlur ?? 0;
      ctx.shadowOffsetX = style.shadowOffsetX ?? 0;
      ctx.shadowOffsetY = style.shadowOffsetY ?? 0;
    } else {
      ctx.shadowColor = "transparent";
      ctx.shadowBlur = 0;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
    }
    if ("letterSpacing" in ctx && style.letterSpacing !== 0) {
      (ctx as CanvasRenderingContext2D).letterSpacing =
        `${style.letterSpacing}px`;
    }
  }

  private generateId(): string {
    return `text-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  }

  clear(): void {
    this.textClips.clear();
  }

  loadTextClips(clips: TextClip[]): void {
    this.textClips.clear();
    for (const clip of clips) {
      this.textClips.set(clip.id, clip);
    }
  }

  exportTextClips(): TextClip[] {
    return Array.from(this.textClips.values());
  }

  private applyEmphasisAnimation(
    animation: import("../graphics/types").EmphasisAnimation,
    time: number,
  ): {
    opacity: number;
    scale: number;
    scaleX: number;
    scaleY: number;
    offsetX: number;
    offsetY: number;
    rotation: number;
  } {
    const { type, speed, intensity, loop, startTime, animationDuration } =
      animation;

    const animStart = startTime ?? 0;
    if (time < animStart) {
      return {
        opacity: 1,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        rotation: 0,
      };
    }

    if (animationDuration !== undefined && animationDuration > 0) {
      const animEnd = animStart + animationDuration;
      if (time > animEnd) {
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
    }

    const adjustedTime = time - animStart;
    const cycleTime = loop
      ? (adjustedTime * speed) % 1
      : Math.min(adjustedTime * speed, 1);
    const t = cycleTime * Math.PI * 2;

    switch (type) {
      case "pulse": {
        const pulseScale = 1 + Math.sin(t) * 0.1 * intensity;
        return {
          opacity: 1,
          scale: pulseScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "shake": {
        const shakeX = Math.sin(t * 5) * 0.02 * intensity;
        const shakeY = Math.cos(t * 5) * 0.02 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: shakeX,
          offsetY: shakeY,
          rotation: 0,
        };
      }
      case "bounce": {
        const bounceY = Math.abs(Math.sin(t)) * -0.05 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: bounceY,
          rotation: 0,
        };
      }
      case "float": {
        const floatY = Math.sin(t) * 0.03 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: floatY,
          rotation: 0,
        };
      }
      case "spin": {
        const spinRotation = cycleTime * 360 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: spinRotation,
        };
      }
      case "flash": {
        const flashOpacity = 0.5 + Math.abs(Math.sin(t)) * 0.5;
        return {
          opacity: flashOpacity,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "heartbeat": {
        const phase = cycleTime * 4;
        let heartScale = 1;
        if (phase < 1)
          heartScale = 1 + 0.15 * intensity * Math.sin(phase * Math.PI);
        else if (phase < 2)
          heartScale = 1 + 0.1 * intensity * Math.sin((phase - 1) * Math.PI);
        return {
          opacity: 1,
          scale: heartScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "swing": {
        const swingRotation = Math.sin(t) * 15 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: swingRotation,
        };
      }
      case "wobble": {
        const wobbleRotation = Math.sin(t * 3) * 5 * intensity;
        const wobbleX = Math.sin(t) * 0.02 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: wobbleX,
          offsetY: 0,
          rotation: wobbleRotation,
        };
      }
      case "jello": {
        const jelloScaleX = 1 + Math.sin(t * 2) * 0.1 * intensity;
        const jelloScaleY = 1 - Math.sin(t * 2) * 0.1 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: jelloScaleX,
          scaleY: jelloScaleY,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "rubber-band": {
        const rubberScaleX = 1 + Math.sin(t) * 0.2 * intensity;
        const rubberScaleY = 1 - Math.sin(t) * 0.1 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: rubberScaleX,
          scaleY: rubberScaleY,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "tada": {
        const tadaRotation = Math.sin(t * 4) * 10 * intensity;
        const tadaScale = 1 + Math.sin(t * 2) * 0.1 * intensity;
        return {
          opacity: 1,
          scale: tadaScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: tadaRotation,
        };
      }
      case "vibrate": {
        const vibrateX = (Math.random() - 0.5) * 0.02 * intensity;
        const vibrateY = (Math.random() - 0.5) * 0.02 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: vibrateX,
          offsetY: vibrateY,
          rotation: 0,
        };
      }
      case "flicker": {
        const flickerOpacity = Math.random() > 0.1 ? 1 : 0.3;
        return {
          opacity: flickerOpacity,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "glow": {
        const glowScale = 1 + Math.sin(t) * 0.05 * intensity;
        const glowOpacity = 0.8 + Math.sin(t) * 0.2;
        return {
          opacity: glowOpacity,
          scale: glowScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "breathe": {
        const breatheScale = 1 + Math.sin(t * 0.5) * 0.08 * intensity;
        return {
          opacity: 1,
          scale: breatheScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "wave": {
        const waveY = Math.sin(t + adjustedTime * 2) * 0.03 * intensity;
        const waveRotation = Math.sin(t) * 5 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: waveY,
          rotation: waveRotation,
        };
      }
      case "tilt": {
        const tiltRotation = Math.sin(t * 0.5) * 10 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: tiltRotation,
        };
      }
      case "zoom-pulse": {
        const zoomScale = 1 + Math.sin(t) * 0.15 * intensity;
        return {
          opacity: 1,
          scale: zoomScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "focus-zoom": {
        const focusPoint = animation.focusPoint || { x: 0.5, y: 0.5 };
        const zoomAmount = animation.zoomScale || 1.5;
        const holdDuration = animation.holdDuration || 0.3;
        const zoomInPhase = 0.3;
        const zoomOutPhase = 1 - holdDuration - zoomInPhase;

        let focusScale = 1;
        let focusOffsetX = 0;
        let focusOffsetY = 0;

        if (cycleTime < zoomInPhase) {
          const zoomProgress = cycleTime / zoomInPhase;
          const eased = 1 - Math.pow(1 - zoomProgress, 3);
          focusScale = 1 + (zoomAmount - 1) * eased * intensity;
          focusOffsetX = (0.5 - focusPoint.x) * (focusScale - 1);
          focusOffsetY = (0.5 - focusPoint.y) * (focusScale - 1);
        } else if (cycleTime < zoomInPhase + holdDuration) {
          focusScale = zoomAmount * intensity;
          focusOffsetX = (0.5 - focusPoint.x) * (focusScale - 1);
          focusOffsetY = (0.5 - focusPoint.y) * (focusScale - 1);
        } else {
          const zoomOutProgress =
            (cycleTime - zoomInPhase - holdDuration) / zoomOutPhase;
          const eased = Math.pow(zoomOutProgress, 3);
          focusScale = zoomAmount - (zoomAmount - 1) * eased * intensity;
          focusOffsetX = (0.5 - focusPoint.x) * (focusScale - 1);
          focusOffsetY = (0.5 - focusPoint.y) * (focusScale - 1);
        }

        return {
          opacity: 1,
          scale: focusScale,
          scaleX: 1,
          scaleY: 1,
          offsetX: focusOffsetX,
          offsetY: focusOffsetY,
          rotation: 0,
        };
      }
      case "pan-left": {
        const panLeftX = -cycleTime * 0.2 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: panLeftX,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "pan-right": {
        const panRightX = cycleTime * 0.2 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: panRightX,
          offsetY: 0,
          rotation: 0,
        };
      }
      case "pan-up": {
        const panUpY = -cycleTime * 0.2 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: panUpY,
          rotation: 0,
        };
      }
      case "pan-down": {
        const panDownY = cycleTime * 0.2 * intensity;
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: panDownY,
          rotation: 0,
        };
      }
      case "ken-burns": {
        const kbZoom = 1 + cycleTime * 0.3 * intensity;
        const kbX = cycleTime * 0.1 * intensity;
        const kbY = cycleTime * 0.05 * intensity;
        return {
          opacity: 1,
          scale: kbZoom,
          scaleX: 1,
          scaleY: 1,
          offsetX: kbX,
          offsetY: kbY,
          rotation: 0,
        };
      }
      case "none":
      default:
        return {
          opacity: 1,
          scale: 1,
          scaleX: 1,
          scaleY: 1,
          offsetX: 0,
          offsetY: 0,
          rotation: 0,
        };
    }
  }
}
export const titleEngine = new TitleEngine();
