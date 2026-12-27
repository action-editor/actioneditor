import { canvasFont } from "@actioneditor/core/text/font-aliases";
import { breakParagraph } from "@actioneditor/core/text/line-breaks";
import { bulletHang, decorationYs, hungWidth, drawStyledLine, hasDecoration, styledWidth, lineOffsets, runAt, runsForText, styledLines, type BaseFont } from "@actioneditor/core/text/styled-runs";
import { embedMarkupFonts, markupFontsVersion } from "@/lib/fonts/markup-fonts";
import { canvasFontFamily, ensureWebFont } from "@/lib/fonts/web-fonts";
import {
  textAnimationEngine,
  type TextClip,
  type ShapeClip,
  type SVGClip,
  type StickerClip,
  type LottieClip,
  type PluginClip,
  type ClipRenderEnv,
  getClipKind,
  upgradeClipData,
  lottieAsPluginClip,
  LOTTIE_CLIP_KIND,
  drawClipKindFrame,
  drawMissingClipKind,
  type Subtitle,
  renderAnimatedCaption,
  drawViewportImage,
  evenPen,
  viewportRect,
  captionPopScale,
  layoutCaptionRow,
  spaceWidth,
  type WordSegment,
  initializeBackgroundRemovalEngine,
  getAdjustmentLayerEngine,
  type AdjustmentLayer,
  AnimationEngine,
  type Keyframe,
  type EmphasisAnimation,
  type Transform,
  type CanvasFit,
  canvasFitSize,
  croppedSourceRect,
  fitBoxPlacement,
  fold3DTransform,
  perspectiveScale,
  isImageTrackType,
  type Track,
  measureDrawableStrokes,
  renderSvgStrokeReveal,
  renderWhiteboardHand,
  resolveHandOverlaySpec,
  type DrawableStroke,
} from "@actioneditor/core";
import * as THREE from "three";
import { registerBuiltinClipKinds } from "../../plugins/builtin";

type GraphicClipUnion = ShapeClip | SVGClip | StickerClip | LottieClip | PluginClip;

// The preview draws clip kinds from the registry;
// registering here as well as at engine init means a preview frame never
// races the engine store for them. Registration is idempotent.
registerBuiltinClipKinds();
import { getEffectsBridge } from "../../bridges/effects-bridge";
import { getLottieRenderer } from "./lottie-renderer";
import { getTransitionBridge } from "../../bridges/transition-bridge";
import type { ClipTransform } from "./types";
import { DEFAULT_TRANSFORM } from "./types";
import { ThreeJSLayerRenderer } from "./threejs-layer-renderer";

let lastEffectsLogTime = 0;
let threeJSRenderer: ThreeJSLayerRenderer | null = null;
const animationEngine = new AnimationEngine();

interface EmphasisState {
  opacity: number;
  scale: number;
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
  rotation: number;
}

const DEFAULT_EMPHASIS_STATE: EmphasisState = {
  opacity: 1,
  scale: 1,
  scaleX: 1,
  scaleY: 1,
  offsetX: 0,
  offsetY: 0,
  rotation: 0,
};

export const applyEmphasisAnimation = (
  animation: EmphasisAnimation,
  time: number,
): EmphasisState => {
  const { type, speed, intensity, loop, startTime, animationDuration } =
    animation;

  const animStart = startTime ?? 0;
  if (time < animStart) {
    return DEFAULT_EMPHASIS_STATE;
  }

  if (animationDuration !== undefined && animationDuration > 0) {
    const animEnd = animStart + animationDuration;
    if (time > animEnd) {
      return DEFAULT_EMPHASIS_STATE;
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
      const waveY = Math.sin(t + time * 2) * 0.03 * intensity;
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
};

export const getAnimatedTransform = (
  baseTransform: ClipTransform,
  keyframes: Keyframe[] | undefined,
  clipLocalTime: number,
): ClipTransform => {
  if (!keyframes || keyframes.length === 0) {
    return baseTransform;
  }

  const result: ClipTransform = { ...baseTransform };

  // Group keyframes by property to efficiently interpolate each transform component
  const posXKeyframes = keyframes.filter((kf) => kf.property === "position.x");
  const posYKeyframes = keyframes.filter((kf) => kf.property === "position.y");
  const scaleXKeyframes = keyframes.filter((kf) => kf.property === "scale.x");
  const scaleYKeyframes = keyframes.filter((kf) => kf.property === "scale.y");
  const rotationKeyframes = keyframes.filter(
    (kf) => kf.property === "rotation",
  );
  const opacityKeyframes = keyframes.filter((kf) => kf.property === "opacity");

  if (posXKeyframes.length > 0) {
    const { value } = animationEngine.getValueAtTime(
      posXKeyframes,
      clipLocalTime,
    );
    if (typeof value === "number") {
      result.position = { ...result.position, x: value };
    }
  }

  if (posYKeyframes.length > 0) {
    const { value } = animationEngine.getValueAtTime(
      posYKeyframes,
      clipLocalTime,
    );
    if (typeof value === "number") {
      result.position = { ...result.position, y: value };
    }
  }

  if (scaleXKeyframes.length > 0) {
    const { value } = animationEngine.getValueAtTime(
      scaleXKeyframes,
      clipLocalTime,
    );
    if (typeof value === "number") {
      result.scale = { ...result.scale, x: value };
    }
  }

  if (scaleYKeyframes.length > 0) {
    const { value } = animationEngine.getValueAtTime(
      scaleYKeyframes,
      clipLocalTime,
    );
    if (typeof value === "number") {
      result.scale = { ...result.scale, y: value };
    }
  }

  if (rotationKeyframes.length > 0) {
    const { value } = animationEngine.getValueAtTime(
      rotationKeyframes,
      clipLocalTime,
    );
    if (typeof value === "number") {
      result.rotation = value;
    }
  }

  if (opacityKeyframes.length > 0) {
    const { value } = animationEngine.getValueAtTime(
      opacityKeyframes,
      clipLocalTime,
    );
    if (typeof value === "number") {
      result.opacity = value;
    }
  }

  return result;
};

const fontLoadingPromises = new Map<string, Promise<void>>();

const ensureFontLoaded = async (
  fontFamily: string,
  fontSize: number,
): Promise<void> => {
  const fontKey = `${fontSize}px "${fontFamily}"`;

  if (!fontLoadingPromises.has(fontKey)) {
    // Put the Google Fonts stylesheet on the page before asking for the face;
    // document.fonts.load alone resolves with nothing for a face no stylesheet
    // declares, and the text drew in the browser's default serif.
    void ensureWebFont(fontFamily);
    const loadPromise = document.fonts.load(fontKey).then(() => {});
    fontLoadingPromises.set(fontKey, loadPromise);
    setTimeout(() => fontLoadingPromises.delete(fontKey), 30000);
  }

  try {
    await Promise.race([
      fontLoadingPromises.get(fontKey),
      new Promise((resolve) => setTimeout(resolve, 100)),
    ]);
  } catch {
    // Font load failed, continue with fallback
  }
};

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number | undefined,
  breakWords?: boolean,
  hangBullets = false,
  bulletTab?: number,
): { text: string; para: number; first: boolean; indent?: number; tab?: { at: number; x: number } }[] {
  const paragraphs = text.split("\n");
  if (!maxWidth) return paragraphs.map((t, para) => ({ text: t, para, first: true }));
  const result: { text: string; para: number; first: boolean; indent?: number; tab?: { at: number; x: number } }[] = [];

  paragraphs.forEach((p, para) => {
    // Breaks at spaces, and between emoji or CJK characters, as the export does (line-breaks.ts).
    const line = p.replace(/\s+/g, " ");
    // A bulleted paragraph's later lines start under its text (TextStyle.hangBullets), as the export does.
    const w = (a: number, b: number) => ctx.measureText(line.slice(a, b)).width;
    const h = hangBullets ? bulletHang(line, (e) => w(0, e), bulletTab) : null;
    const hang = h?.x ?? 0;
    breakParagraph(line, (a, b, first) => hungWidth(h, a, b, first, w) <= (first ? maxWidth : maxWidth - hang), { breakWords })
      .forEach((l, i) =>
        result.push({
          text: line.slice(l.start, l.end),
          para,
          first: i === 0,
          ...(i > 0 && hang ? { indent: hang } : {}),
          ...(i === 0 && h && l.end > h.len ? { tab: { at: h.len, x: hang } } : {}),
        }),
      );
  });

  return result.length > 0 ? result : [{ text: "", para: 0, first: true }];
}

export const renderTextClipToCanvas = (
  ctx: CanvasRenderingContext2D,
  textClip: TextClip,
  canvasWidth: number,
  canvasHeight: number,
  time: number,
): void => {
  const clipLocalTime = time - textClip.startTime;
  const animatedState = textAnimationEngine.getAnimatedState(
    textClip,
    clipLocalTime,
  );
  let { opacity, transform, style, visibleText, characterStates } =
    animatedState;

  if (opacity <= 0 || visibleText.length === 0) {
    return;
  }

  if (
    textClip.emphasisAnimation &&
    textClip.emphasisAnimation.type !== "none"
  ) {
    const emphasisState = applyEmphasisAnimation(
      textClip.emphasisAnimation,
      clipLocalTime,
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

  // 3D transforms or blend modes require THREE.js rendering since Canvas 2D can't support them
  // This ensures proper perspective and blending that Canvas 2D doesn't natively support
  const has3DTransforms =
    transform.rotate3d &&
    (transform.rotate3d.x !== 0 || transform.rotate3d.y !== 0);
  const hasBlendMode = textClip.blendMode && textClip.blendMode !== "normal";

  if (has3DTransforms || hasBlendMode) {
    // Lazy-initialize THREE.js renderer (reused for all 3D text rendering)
    if (!threeJSRenderer) {
      threeJSRenderer = new ThreeJSLayerRenderer(canvasWidth, canvasHeight);
    }

    if (
      threeJSRenderer.canvas.width !== canvasWidth ||
      threeJSRenderer.canvas.height !== canvasHeight
    ) {
      threeJSRenderer.resize(canvasWidth, canvasHeight);
    }

    threeJSRenderer.clear();

    const animatedTextClip: TextClip = {
      ...textClip,
      text: visibleText,
      style: style,
      transform: {
        ...transform,
        opacity: opacity,
      },
    };

    const mesh = threeJSRenderer.renderTextClip(
      animatedTextClip,
      canvasWidth,
      canvasHeight,
    );
    if (mesh) {
      threeJSRenderer.getScene().add(mesh);
      const threeCanvas = threeJSRenderer.render();
      ctx.drawImage(threeCanvas, 0, 0);
    }
    return;
  }

  ensureFontLoaded(style.fontFamily, style.fontSize);

  ctx.save();

  const posX = transform.position.x * canvasWidth;
  const posY = transform.position.y * canvasHeight;

  ctx.translate(posX, posY);
  ctx.rotate((transform.rotation * Math.PI) / 180);
  ctx.scale(transform.scale.x, transform.scale.y);
  ctx.globalAlpha = opacity;

  // A weight saved as a number reads back as a string ("700"), which the
  // export's title engine draws at that weight: the preview has to as well.
  const fontWeight =
    typeof style.fontWeight === "number"
      ? style.fontWeight
      : style.fontWeight === "bold"
        ? 700
        : Number(style.fontWeight) > 0
          ? Number(style.fontWeight)
          : 400;
  // The export's font (title-engine.ts): a ShotStack name at its own weight.
  ctx.font = canvasFont(style.fontFamily, fontWeight, style.fontStyle, style.fontSize);
  ctx.textAlign = style.textAlign as CanvasTextAlign;
  ctx.textBaseline = "middle";

  if (style.shadowColor && style.shadowBlur) {
    ctx.shadowColor = style.shadowColor;
    ctx.shadowBlur = style.shadowBlur;
    ctx.shadowOffsetX = style.shadowOffsetX || 0;
    ctx.shadowOffsetY = style.shadowOffsetY || 0;
  }

  const wrapWidth = style.maxWidth;
  // Words in a style of their own (styled-runs.ts), drawn as the export's title engine draws them.
  const runs = runsForText(textClip.styledRuns, visibleText);
  const base: BaseFont = { fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight, fontStyle: style.fontStyle, color: style.color, textDecoration: style.textDecoration };
  const runLines = runs.length || hasDecoration(style.textDecoration)
    ? styledLines(ctx, visibleText, runs, base, wrapWidth, { breakWords: style.breakWords, hangBullets: style.hangBullets && style.textAlign === "left", bulletTab: style.bulletTab })
    : null;
  const plain = runLines ? null : wrapTextLines(ctx, visibleText, wrapWidth, style.breakWords, !!style.hangBullets && style.textAlign === "left", style.bulletTab);
  const lines = runLines ? runLines.map((l) => visibleText.slice(l.start, l.end)) : plain!.map((l) => l.text);
  const lineHeight = style.fontSize * style.lineHeight;
  // Paragraphs a set space apart (TextStyle.paragraphSpacing), as the export does.
  const offsets = lineOffsets(runLines ?? plain!, lineHeight, style.paragraphSpacing ?? 0);
  const totalHeight = offsets.height;
  let startY = -totalHeight / 2 + lineHeight / 2;

  if (style.verticalAlign === "top") {
    startY = 0;
  } else if (style.verticalAlign === "bottom") {
    startY = -totalHeight;
  }


  if (characterStates && characterStates.length > 0) {
    // Render text with per-character animations (rotation, scale, opacity, offset)
    // Each character is transformed around its center before drawing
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
        const run = runLines ? runAt(runs, runLines[i]!.start + k) : null;
        k += char.length;
        if (charIdx < characterStates.length) {
          const charState = characterStates[charIdx];
          if (runLines) ctx.font = canvasFont(run?.fontFamily ?? style.fontFamily, run?.fontWeight ?? fontWeight, run?.fontStyle ?? style.fontStyle, run?.fontSize ?? style.fontSize);
          const charWidth = ctx.measureText(char).width;

          ctx.save();
          ctx.globalAlpha = opacity * charState.opacity;
          if (run?.highlight) {
            ctx.fillStyle = run.highlight;
            ctx.fillRect(startX + xOffset + charState.offsetX, y + charState.offsetY - lineHeight / 2, charWidth, lineHeight);
          }
          // Translate to character center, apply transforms, then draw at origin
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
      }
      charIdx++;
    }
  } else {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const y = startY + offsets.y[i]!;

      if (style.backgroundColor) {
        const metrics = ctx.measureText(line);
        const bgWidth = metrics.width + 20;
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
};

export const getActiveTextClips = (
  allTextClips: TextClip[],
  currentTime: number,
): TextClip[] => {
  return allTextClips.filter((clip) => {
    const clipEnd = clip.startTime + clip.duration;
    return currentTime >= clip.startTime && currentTime < clipEnd;
  });
};

export const getActiveShapeClips = (
  allShapeClips: GraphicClipUnion[],
  currentTime: number,
): GraphicClipUnion[] => {
  return allShapeClips.filter((clip) => {
    const clipEnd = clip.startTime + clip.duration;
    return currentTime >= clip.startTime && currentTime < clipEnd;
  });
};

/**
 * SVG images by clip, the most recently drawn last. Kept up to a budget of
 * markup rather than a count: an imported slide can draw hundreds of SVGs a
 * frame (an icon sheet is ~380), and a cap of 50 dropped each image before it
 * had loaded, so those slides drew with pieces missing.
 */
const svgImageCache = new Map<string, HTMLImageElement>();
/** The markup each kept SVG image was made from: an edited source makes a new image. */
const svgImageMarkup = new WeakMap<HTMLImageElement, string>();
const SVG_IMAGES_MAX = 2000;
const SVG_IMAGE_BYTES_MAX = 48 * 1024 * 1024;
let svgImageBytes = 0;
/** The size of the markup each kept image decoded (fonts inlined). */
const svgImageSize = new WeakMap<HTMLImageElement, number>();

function dropSvgImage(key: string): void {
  const img = svgImageCache.get(key);
  if (!img) return;
  if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src);
  svgImageBytes -= svgImageSize.get(img) ?? 0;
  svgImageCache.delete(key);
}
const handImageCache = new Map<string, HTMLImageElement>();
const stickerImageCache = new Map<string, HTMLImageElement>();

let imageLoadCallback: (() => void) | null = null;

export const setImageLoadCallback = (callback: (() => void) | null): void => {
  imageLoadCallback = callback;
};

const renderStickerClip = (
  ctx: CanvasRenderingContext2D,
  stickerClip: StickerClip,
  canvasWidth: number,
  canvasHeight: number,
  currentTime: number,
): void => {
  const { imageUrl, transform, keyframes } = stickerClip;

  const clipLocalTime = currentTime - stickerClip.startTime;
  const animatedTransform =
    keyframes && keyframes.length > 0
      ? getAnimatedTransform(transform, keyframes, clipLocalTime)
      : transform;

  ctx.save();

  const posX = animatedTransform.position.x * canvasWidth;
  const posY = animatedTransform.position.y * canvasHeight;

  ctx.translate(posX, posY);
  ctx.rotate((animatedTransform.rotation * Math.PI) / 180);
  ctx.globalAlpha = animatedTransform.opacity;

  let img = stickerImageCache.get(imageUrl);
  if (!img) {
    img = new Image();
    img.onload = () => imageLoadCallback?.();
    img.src = imageUrl;
    stickerImageCache.set(imageUrl, img);
  }

  if (img.complete && img.naturalHeight !== 0) {
    const imgWidth = img.naturalWidth;
    const imgHeight = img.naturalHeight;
    const scaleX = animatedTransform.scale.x;
    const scaleY = animatedTransform.scale.y;

    const anchorX = animatedTransform.anchor?.x ?? 0.5;
    const anchorY = animatedTransform.anchor?.y ?? 0.5;

    if (animatedTransform.crop) {
      const sx = animatedTransform.crop.x * imgWidth;
      const sy = animatedTransform.crop.y * imgHeight;
      const sWidth = animatedTransform.crop.width * imgWidth;
      const sHeight = animatedTransform.crop.height * imgHeight;

      ctx.drawImage(
        img,
        sx,
        sy,
        sWidth,
        sHeight,
        -sWidth * scaleX * anchorX,
        -sHeight * scaleY * anchorY,
        sWidth * scaleX,
        sHeight * scaleY,
      );
    } else {
      ctx.drawImage(
        img,
        -imgWidth * scaleX * anchorX,
        -imgHeight * scaleY * anchorY,
        imgWidth * scaleX,
        imgHeight * scaleY,
      );
    }
  }

  ctx.restore();
};

/**
 * Draws one Lottie frame, seeked rather than played.
 *
 * The clip's transform is a rectangle of the canvas, the same as an SVG's, and
 * the animation is rendered at that pixel size — so a Lottie placed small stays
 * crisp instead of being drawn large and scaled down.
 */
const renderLottieClip = (
  ctx: CanvasRenderingContext2D,
  clip: LottieClip,
  canvasWidth: number,
  canvasHeight: number,
  currentTime: number,
): void => {
  const rect = viewportRect(clip.transform, canvasWidth, canvasHeight);
  if (rect.width <= 0 || rect.height <= 0) return;

  // Through the `builtin/lottie` clip kind, which wraps the same renderer.
  const kind = getClipKind(LOTTIE_CLIP_KIND);
  const onReady = () => imageLoadCallback?.();
  const frame = kind?.renderSync
    ? kind.renderSync(
        lottieAsPluginClip(clip) as PluginClip<never>,
        currentTime,
        Math.round(rect.width),
        Math.round(rect.height),
        { frameWidth: canvasWidth, frameHeight: canvasHeight, mode: "preview" },
        onReady,
      )
    : getLottieRenderer().renderSync(
        clip,
        currentTime,
        Math.round(rect.width),
        Math.round(rect.height),
        onReady,
      );
  if (!frame) return;

  // The same placement helper the export calls, so a Lottie cannot land in one
  // spot in the editor and another in the encoded file.
  drawViewportImage(ctx, frame, rect);
};

/** The words on a clip whose kind is missing; the Preview sets them in the person's language. */
let missingClipKindLabel: (kind: string) => string = (kind) => `${kind} is not installed`;

export const setMissingClipKindLabel = (label: (kind: string) => string): void => {
  missingClipKindLabel = label;
};

/** The last frame a kind without a synchronous draw gave, per clip, while the next one renders. */
const pluginFrames = new Map<string, { frame: CanvasImageSource | null; pending: boolean }>();

/**
 * Draws a clip of a registered clip kind, placed
 * like any graphic by the shared helper export uses. A kind with no
 * synchronous draw shows its last frame while the next renders. A clip whose
 * kind is not registered shows a hatched, labelled box.
 *
 * Reads the clip-kind registry (core's plugins/registry.ts), as the export's
 * VideoEngine.renderPluginClipToCanvasCtx does: a new kind is registered,
 * never given a branch here.
 */
const renderPluginClip = (
  ctx: CanvasRenderingContext2D,
  clip: PluginClip,
  canvasWidth: number,
  canvasHeight: number,
  currentTime: number,
): void => {
  const rect = viewportRect(clip.transform, canvasWidth, canvasHeight);
  if (rect.width <= 0 || rect.height <= 0) return;
  const kind = getClipKind(clip.kind);
  if (!kind) {
    drawMissingClipKind(ctx, rect, missingClipKindLabel(clip.kind));
    return;
  }
  const env: ClipRenderEnv = { frameWidth: canvasWidth, frameHeight: canvasHeight, mode: "preview" };
  const upgraded = upgradeClipData(kind, clip);
  const w = Math.round(rect.width);
  const h = Math.round(rect.height);
  let frame: CanvasImageSource | null = null;
  try {
    if (kind.renderSync) {
      frame = kind.renderSync(upgraded, currentTime, w, h, env, () => imageLoadCallback?.());
    } else {
      const held = pluginFrames.get(clip.id) ?? { frame: null, pending: false };
      pluginFrames.set(clip.id, held);
      frame = held.frame;
      if (!held.pending) {
        held.pending = true;
        void kind
          .render(upgraded, currentTime, w, h, env)
          .then((next) => {
            held.frame = next;
          })
          .catch(() => {})
          .finally(() => {
            held.pending = false;
            imageLoadCallback?.();
          });
      }
    }
  } catch (error) {
    console.warn(`[Preview] Clip kind ${clip.kind} failed to draw:`, error);
    return;
  }
  if (!frame) return;
  drawClipKindFrame(ctx, frame, rect, clip.blendMode, clip.blendOpacity);
};

const paintLiveHandOverlay = (
  ctx: CanvasRenderingContext2D,
  svgClip: SVGClip,
  items: DrawableStroke[],
  viewBox: { minX: number; minY: number; width: number; height: number },
  progress: number,
): void => {
  if (!svgClip.hand?.enabled) return;
  const spec = resolveHandOverlaySpec(svgClip.hand.style);
  if (!spec) return;
  let img = handImageCache.get(spec.file);
  if (!img) {
    img = new Image();
    img.onload = () => imageLoadCallback?.();
    img.src = spec.file;
    handImageCache.set(spec.file, img);
  }
  if (!img.complete || img.naturalWidth === 0) return;
  renderWhiteboardHand(ctx, img, items, viewBox, progress, spec.tipOffset);
};

const renderSVGClip = (
  ctx: CanvasRenderingContext2D,
  svgClip: SVGClip,
  canvasWidth: number,
  canvasHeight: number,
  currentTime: number,
): void => {
  const {
    svgContent,
    viewBox,
    colorStyle,
    entryAnimation,
    exitAnimation,
  } = svgClip;

  const clipLocalTime = currentTime - svgClip.startTime;

  let transform = svgClip.transform;
  if (svgClip.keyframes && svgClip.keyframes.length > 0) {
    transform = getAnimatedTransform(svgClip.transform, svgClip.keyframes, clipLocalTime);
  }

  ctx.save();

  const posX = transform.position.x * canvasWidth;
  const posY = transform.position.y * canvasHeight;

  ctx.translate(posX, posY);
  ctx.rotate((transform.rotation * Math.PI) / 180);

  let animationScale = { x: transform.scale.x, y: transform.scale.y };
  let animationOpacity = transform.opacity;
  let animationTranslateX = 0;
  let animationTranslateY = 0;

  const clipEndLocalTime = svgClip.duration;

  let clipRect: { x: number; y: number; width: number; height: number } | null =
    null;
  let drawProgress = 0;

  // Apply entry animation if clip is in entry phase
  if (entryAnimation && clipLocalTime < entryAnimation.duration) {
    const progress = clipLocalTime / entryAnimation.duration;
    const eased = progress;

    switch (entryAnimation.type) {
      case "fade":
        animationOpacity *= eased;
        break;
      case "scale":
        const scale = eased;
        animationScale = {
          x: animationScale.x * scale,
          y: animationScale.y * scale,
        };
        break;
      case "slide-left":
        animationTranslateX = -(1 - eased) * canvasWidth;
        break;
      case "slide-right":
        animationTranslateX = (1 - eased) * canvasWidth;
        break;
      case "slide-up":
        animationTranslateY = -(1 - eased) * canvasHeight;
        break;
      case "slide-down":
        animationTranslateY = (1 - eased) * canvasHeight;
        break;
      case "rotate":
        ctx.rotate((1 - eased) * Math.PI * 2);
        animationOpacity *= eased;
        break;
      case "bounce":
        const bounceProgress =
          eased < 0.5 ? 2 * eased * eased : 1 - Math.pow(-2 * eased + 2, 2) / 2;
        animationScale = {
          x: animationScale.x * bounceProgress,
          y: animationScale.y * bounceProgress,
        };
        animationOpacity *= eased;
        break;
      case "pop":
        const popScale = eased < 0.5 ? eased * 2.2 : 1 + (1 - eased) * 0.2;
        animationScale = {
          x: animationScale.x * popScale,
          y: animationScale.y * popScale,
        };
        break;
      case "draw":
        drawProgress = eased;
        break;
      case "wipe-left":
        clipRect = {
          x: 0,
          y: 0,
          width: (viewBox?.width || 200) * eased,
          height: viewBox?.height || 200,
        };
        break;
      case "wipe-right":
        clipRect = {
          x: (viewBox?.width || 200) * (1 - eased),
          y: 0,
          width: (viewBox?.width || 200) * eased,
          height: viewBox?.height || 200,
        };
        break;
      case "wipe-up":
        clipRect = {
          x: 0,
          y: (viewBox?.height || 200) * (1 - eased),
          width: viewBox?.width || 200,
          height: (viewBox?.height || 200) * eased,
        };
        break;
      case "wipe-down":
        clipRect = {
          x: 0,
          y: 0,
          width: viewBox?.width || 200,
          height: (viewBox?.height || 200) * eased,
        };
        break;
      case "reveal-center":
        const centerScale = eased;
        animationScale = {
          x: animationScale.x * centerScale,
          y: animationScale.y * centerScale,
        };
        clipRect = {
          x: (viewBox?.width || 200) * (1 - eased) * 0.5,
          y: (viewBox?.height || 200) * (1 - eased) * 0.5,
          width: (viewBox?.width || 200) * eased,
          height: (viewBox?.height || 200) * eased,
        };
        break;
      case "reveal-edges":
        clipRect = {
          x: (viewBox?.width || 200) * eased * 0.5,
          y: (viewBox?.height || 200) * eased * 0.5,
          width: (viewBox?.width || 200) * (1 - eased),
          height: (viewBox?.height || 200) * (1 - eased),
        };
        break;
      case "elastic":
        const elasticScale =
          eased < 0.5
            ? 4 * eased * eased * eased
            : 1 - Math.pow(-2 * eased + 2, 3) / 2;
        const overshoot = elasticScale > 1 ? elasticScale : elasticScale;
        animationScale = {
          x: animationScale.x * overshoot,
          y: animationScale.y * overshoot,
        };
        break;
      case "flip-horizontal":
        animationScale = {
          x: animationScale.x * Math.cos(eased * Math.PI),
          y: animationScale.y,
        };
        animationOpacity *= Math.abs(Math.cos((eased * Math.PI) / 2));
        break;
      case "flip-vertical":
        animationScale = {
          x: animationScale.x,
          y: animationScale.y * Math.cos(eased * Math.PI),
        };
        animationOpacity *= Math.abs(Math.cos((eased * Math.PI) / 2));
        break;
    }
  }

  if (
    exitAnimation &&
    clipLocalTime > clipEndLocalTime - exitAnimation.duration
  ) {
    const exitStartTime = clipEndLocalTime - exitAnimation.duration;
    const exitProgress =
      (clipLocalTime - exitStartTime) / exitAnimation.duration;
    const eased = exitProgress;

    switch (exitAnimation.type) {
      case "fade":
        animationOpacity *= 1 - eased;
        break;
      case "scale":
        const scale = 1 - eased;
        animationScale = {
          x: animationScale.x * scale,
          y: animationScale.y * scale,
        };
        break;
      case "slide-left":
        animationTranslateX = -eased * canvasWidth;
        break;
      case "slide-right":
        animationTranslateX = eased * canvasWidth;
        break;
      case "slide-up":
        animationTranslateY = -eased * canvasHeight;
        break;
      case "slide-down":
        animationTranslateY = eased * canvasHeight;
        break;
      case "rotate":
        ctx.rotate(eased * Math.PI * 2);
        animationOpacity *= 1 - eased;
        break;
      case "bounce":
        const bounceOut =
          1 -
          (eased < 0.5
            ? 2 * eased * eased
            : 1 - Math.pow(-2 * eased + 2, 2) / 2);
        animationScale = {
          x: animationScale.x * bounceOut,
          y: animationScale.y * bounceOut,
        };
        animationOpacity *= 1 - eased;
        break;
      case "pop":
        const popOutScale = eased < 0.5 ? 1 - eased * 0.2 : 1 - eased * 2.2;
        animationScale = {
          x: animationScale.x * Math.max(0, popOutScale),
          y: animationScale.y * Math.max(0, popOutScale),
        };
        break;
      case "draw":
        drawProgress = 1 - eased;
        animationOpacity *= Math.max(0, 1 - eased * 2);
        break;
      case "wipe-left":
        clipRect = {
          x: (viewBox?.width || 200) * eased,
          y: 0,
          width: (viewBox?.width || 200) * (1 - eased),
          height: viewBox?.height || 200,
        };
        break;
      case "wipe-right":
        clipRect = {
          x: 0,
          y: 0,
          width: (viewBox?.width || 200) * (1 - eased),
          height: viewBox?.height || 200,
        };
        break;
      case "wipe-up":
        clipRect = {
          x: 0,
          y: 0,
          width: viewBox?.width || 200,
          height: (viewBox?.height || 200) * (1 - eased),
        };
        break;
      case "wipe-down":
        clipRect = {
          x: 0,
          y: (viewBox?.height || 200) * eased,
          width: viewBox?.width || 200,
          height: (viewBox?.height || 200) * (1 - eased),
        };
        break;
      case "reveal-center":
        clipRect = {
          x: (viewBox?.width || 200) * eased * 0.5,
          y: (viewBox?.height || 200) * eased * 0.5,
          width: (viewBox?.width || 200) * (1 - eased),
          height: (viewBox?.height || 200) * (1 - eased),
        };
        break;
      case "reveal-edges":
        clipRect = {
          x: (viewBox?.width || 200) * (1 - eased) * 0.5,
          y: (viewBox?.height || 200) * (1 - eased) * 0.5,
          width: (viewBox?.width || 200) * eased,
          height: (viewBox?.height || 200) * eased,
        };
        break;
      case "elastic":
        const elasticOut =
          1 -
          (eased < 0.5
            ? 4 * eased * eased * eased
            : 1 - Math.pow(-2 * eased + 2, 3) / 2);
        animationScale = {
          x: animationScale.x * Math.max(0, elasticOut),
          y: animationScale.y * Math.max(0, elasticOut),
        };
        break;
      case "flip-horizontal":
        animationScale = {
          x: animationScale.x * Math.cos((1 - eased) * Math.PI + Math.PI),
          y: animationScale.y,
        };
        animationOpacity *= Math.abs(Math.cos(((1 - eased) * Math.PI) / 2));
        break;
      case "flip-vertical":
        animationScale = {
          x: animationScale.x,
          y: animationScale.y * Math.cos((1 - eased) * Math.PI + Math.PI),
        };
        animationOpacity *= Math.abs(Math.cos(((1 - eased) * Math.PI) / 2));
        break;
    }
  }

  ctx.translate(animationTranslateX, animationTranslateY);
  ctx.scale(animationScale.x, animationScale.y);
  ctx.globalAlpha = animationOpacity;

  const svgWidth = viewBox?.width || 200;
  const svgHeight = viewBox?.height || 200;
  const vb = {
    minX: viewBox?.minX ?? 0,
    minY: viewBox?.minY ?? 0,
    width: svgWidth,
    height: svgHeight,
  };
  const inDraw =
    entryAnimation?.type === "draw" &&
    drawProgress > 0 &&
    drawProgress < 1;
  if (inDraw) {
    const items = measureDrawableStrokes(svgContent, {
      defaultWidth: Math.max(1, Math.min(svgWidth, svgHeight) * 0.02),
    });
    if (items && renderSvgStrokeReveal(ctx, items, vb, drawProgress)) {
      paintLiveHandOverlay(ctx, svgClip, items, vb, drawProgress);
      ctx.restore();
      return;
    }
  }

  // Maintain cache of SVG images to avoid recreating blob URLs and Image objects on every frame.
  // The image cannot see the page's fonts, so the ones its text names are
  // inlined (lib/fonts/markup-fonts.ts); the key's version moves on when they
  // become ready, and the frame is drawn again then (Preview's onFontsSettled).
  const cacheKey = `${svgClip.id}|${markupFontsVersion()}`;
  let img = svgImageCache.get(cacheKey);
  // The key is the clip, so an image kept for it may be of the source as it
  // was before an edit (the inspector's SVG source box, a tool's new markup).
  if (img && svgImageMarkup.get(img) !== svgContent) {
    dropSvgImage(cacheKey);
    img = undefined;
  } else if (img) {
    // Drawn now: the last to go.
    svgImageCache.delete(cacheKey);
    svgImageCache.set(cacheKey, img);
  }

  if (!img) {
    img = new Image();
    const markup = embedMarkupFonts(svgContent, { prepare: true });
    const blob = new Blob([markup], { type: "image/svg+xml" });
    img.onload = () => imageLoadCallback?.();
    img.src = URL.createObjectURL(blob);
    svgImageCache.set(cacheKey, img);
    svgImageMarkup.set(img, svgContent);
    svgImageSize.set(img, markup.length);
    svgImageBytes += markup.length;
    // Bounded memory: the least recently drawn go first.
    while (svgImageCache.size > 1 && (svgImageCache.size > SVG_IMAGES_MAX || svgImageBytes > SVG_IMAGE_BYTES_MAX)) {
      const oldest = svgImageCache.keys().next().value;
      if (oldest === undefined) break;
      dropSvgImage(oldest);
    }
  }

  if (img.complete && img.naturalWidth > 0) {
    const svgWidth = viewBox?.width || 200;
    const svgHeight = viewBox?.height || 200;

    const tempCanvas = document.createElement("canvas");
    tempCanvas.width = svgWidth;
    tempCanvas.height = svgHeight;
    const tempCtx = tempCanvas.getContext("2d");

    if (tempCtx) {
      tempCtx.drawImage(img, 0, 0, svgWidth, svgHeight);

      // Apply color tint to SVG by using 'source-in' composite mode
      // This multiplies the tint color only where the SVG pixels exist
      if (
        colorStyle &&
        colorStyle.colorMode &&
        colorStyle.colorMode !== "none"
      ) {
        if (
          colorStyle.colorMode === "tint" ||
          colorStyle.colorMode === "replace"
        ) {
          tempCtx.globalCompositeOperation = "source-in";
          tempCtx.fillStyle = colorStyle.tintColor || "#ffffff";
          tempCtx.globalAlpha = colorStyle.tintOpacity ?? 1;
          tempCtx.fillRect(0, 0, svgWidth, svgHeight);
        }
      }

      if (clipRect) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(
          -svgWidth / 2 + clipRect.x,
          -svgHeight / 2 + clipRect.y,
          clipRect.width,
          clipRect.height,
        );
        ctx.clip();
      }

      ctx.drawImage(
        tempCanvas,
        -svgWidth / 2,
        -svgHeight / 2,
        svgWidth,
        svgHeight,
      );

      if (clipRect) {
        ctx.restore();
      }
    }
  }

  ctx.restore();
};

/**
 * Apply a clip mask to a Canvas2D context matching a rounded-rectangle
 * card shape.  Call `ctx.save()` before and `ctx.restore()` after rendering
 * to remove the clip.  This replicates the compositing behaviour of
 * ShotStack where inner elements are masked by the outer card.
 */
export const applyCardClipMask = (
  ctx: CanvasRenderingContext2D,
  cardClip: { transform: { position: { x: number; y: number }; scale: { x: number; y: number }; rotation: number }; style?: { cornerRadius?: number }; svgContent?: string; shapeType?: string },
  canvasWidth: number,
  canvasHeight: number,
): boolean => {
  let clipRadius = 0;

  if (
    cardClip.shapeType === "rectangle" &&
    cardClip.style?.cornerRadius &&
    cardClip.style.cornerRadius > 0
  ) {
    clipRadius = cardClip.style.cornerRadius;
  } else if (cardClip.svgContent) {
    const rxMatch = cardClip.svgContent.match(/\brx=["']?(\d+(?:\.\d+)?)/);
    if (rxMatch) clipRadius = parseFloat(rxMatch[1]);
  }

  if (clipRadius <= 0) return false;

  const t = cardClip.transform;
  const baseSize = Math.min(canvasWidth, canvasHeight) * 0.15;
  const halfSize = baseSize / 2;
  const posX = t.position.x * canvasWidth;
  const posY = t.position.y * canvasHeight;

  ctx.save();
  ctx.translate(posX, posY);
  ctx.rotate((t.rotation * Math.PI) / 180);
  ctx.scale(t.scale.x, t.scale.y);
  ctx.beginPath();
  const sx = t.scale.x;
  const sy = t.scale.y;
  const compensated =
    sx !== 0 && sy !== 0 && Math.abs(sx - sy) > 0.001
      ? [{ x: clipRadius / sx, y: clipRadius / sy }]
      : [Math.min(clipRadius, halfSize)];
  ctx.roundRect(-halfSize, -halfSize, baseSize, baseSize, compensated);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clip();
  return true;
};

const renderShapeOnly = (
  ctx: CanvasRenderingContext2D,
  shapeClip: ShapeClip,
  canvasWidth: number,
  canvasHeight: number,
): void => {
  const { shapeType, style, transform } = shapeClip;

  ctx.save();

  const posX = transform.position.x * canvasWidth;
  const posY = transform.position.y * canvasHeight;

  ctx.translate(posX, posY);
  ctx.rotate((transform.rotation * Math.PI) / 180);
  ctx.scale(transform.scale.x, transform.scale.y);
  ctx.globalAlpha = transform.opacity;

  if (style.shadow?.blur && style.shadow.blur > 0) {
    ctx.shadowColor = style.shadow.color || "#000000";
    ctx.shadowBlur = style.shadow.blur;
    ctx.shadowOffsetX = style.shadow.offsetX || 0;
    ctx.shadowOffsetY = style.shadow.offsetY || 0;
  }

  const baseSize = Math.min(canvasWidth, canvasHeight);
  const shapeSize = baseSize * 0.15;
  const halfSize = shapeSize / 2;

  const strokeScale = baseSize / 1080;
  ctx.fillStyle = style.fill?.color || "#3b82f6";
  ctx.strokeStyle = style.stroke?.color || "#1d4ed8";
  ctx.lineWidth = (style.stroke?.width || 2) * strokeScale;

  if (style.stroke?.dashArray && style.stroke.dashArray.length > 0) {
    ctx.setLineDash(style.stroke.dashArray);
  }

  // Outward bleed (in device px, converted to local units) for stroke-less
  // rectangles. Two rectangles whose edges meet exactly share a fractional
  // device pixel, and canvas anti-aliasing blends that seam with the
  // background — showing a thin gap "between the two colors". Expanding each
  // fill by ~0.75px makes neighbors overlap by a hair, hiding the seam. Skipped
  // when a stroke is present so the outline geometry stays accurate.
  const hasVisibleStroke = !!(
    style.stroke?.width &&
    style.stroke.width > 0 &&
    (style.stroke?.opacity ?? 1) > 0 &&
    style.stroke.color &&
    style.stroke.color !== "transparent"
  );
  const sxAbs = Math.abs(transform.scale.x) || 1;
  const syAbs = Math.abs(transform.scale.y) || 1;
  const bleedPx = hasVisibleStroke ? 0 : 0.75;
  const bx = bleedPx / sxAbs;
  const by = bleedPx / syAbs;

  ctx.beginPath();

  switch (shapeType) {
    case "rectangle": {
      const radius = style.cornerRadius || 0;
      if (radius > 0) {
        const sx = transform.scale.x;
        const sy = transform.scale.y;
        // Compensate for non-uniform scale so corners stay circular.
        // DOMPointInit radii {x, y} are pre-divided by each axis scale so
        // the visual result is a uniform radius after ctx.scale() applies.
        const compensated = (sx !== 0 && sy !== 0 && Math.abs(sx - sy) > 0.001)
          ? [{ x: radius / sx, y: radius / sy }]
          : [Math.min(radius, halfSize)];
        ctx.roundRect(
          -halfSize - bx,
          -halfSize - by,
          shapeSize + bx * 2,
          shapeSize + by * 2,
          compensated,
        );
      } else {
        ctx.rect(-halfSize - bx, -halfSize - by, shapeSize + bx * 2, shapeSize + by * 2);
      }
      break;
    }
    case "circle":
    case "ellipse": {
      ctx.ellipse(0, 0, halfSize, halfSize, 0, 0, Math.PI * 2);
      break;
    }
    case "triangle": {
      ctx.moveTo(0, -halfSize);
      ctx.lineTo(halfSize, halfSize);
      ctx.lineTo(-halfSize, halfSize);
      ctx.closePath();
      break;
    }
    case "star": {
      const points = style.points || 5;
      const innerRadius = (style.innerRadius || 0.5) * halfSize;
      for (let i = 0; i < points * 2; i++) {
        const radius = i % 2 === 0 ? halfSize : innerRadius;
        const angle = (i * Math.PI) / points - Math.PI / 2;
        const x = Math.cos(angle) * radius;
        const y = Math.sin(angle) * radius;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      break;
    }
    case "arrow": {
      ctx.moveTo(-halfSize, 0);
      ctx.lineTo(halfSize * 0.3, 0);
      ctx.lineTo(halfSize * 0.3, -halfSize * 0.4);
      ctx.lineTo(halfSize, 0);
      ctx.lineTo(halfSize * 0.3, halfSize * 0.4);
      ctx.lineTo(halfSize * 0.3, 0);
      ctx.closePath();
      break;
    }
    case "line": {
      ctx.moveTo(-halfSize, 0);
      ctx.lineTo(halfSize, 0);
      break;
    }
    default: {
      ctx.rect(-halfSize - bx, -halfSize - by, shapeSize + bx * 2, shapeSize + by * 2);
    }
  }

  if (style.fill?.type !== "none") {
    ctx.globalAlpha = transform.opacity * (style.fill?.opacity ?? 1);
    ctx.fill();
  }

  if (style.stroke?.width && style.stroke.width > 0) {
    ctx.globalAlpha = transform.opacity * (style.stroke?.opacity ?? 1);
    if (style.stroke.even) evenPen(ctx, transform.scale);
    ctx.stroke();
  }

  ctx.restore();
};

export const renderShapeClipToCanvas = (
  ctx: CanvasRenderingContext2D,
  clip: GraphicClipUnion,
  canvasWidth: number,
  canvasHeight: number,
  time: number,
): void => {
  const clipLocalTime = time - clip.startTime;

  let baseTransform = clip.transform;
  if (clip.keyframes && clip.keyframes.length > 0) {
    baseTransform = getAnimatedTransform(clip.transform, clip.keyframes, clipLocalTime);
  }

  let transformedClip = { ...clip, transform: baseTransform } as GraphicClipUnion;

  // Export folds emphasis in the same way (graphicTransformAt in video-engine.ts).
  if (
    clip.emphasisAnimation &&
    clip.emphasisAnimation.type !== "none"
  ) {
    const emphasisState = applyEmphasisAnimation(
      clip.emphasisAnimation,
      clipLocalTime,
    );
    transformedClip = {
      ...transformedClip,
      transform: {
        ...baseTransform,
        opacity: baseTransform.opacity * emphasisState.opacity,
        scale: {
          x:
            baseTransform.scale.x * emphasisState.scale * emphasisState.scaleX,
          y:
            baseTransform.scale.y * emphasisState.scale * emphasisState.scaleY,
        },
        position: {
          x: baseTransform.position.x + emphasisState.offsetX,
          y: baseTransform.position.y + emphasisState.offsetY,
        },
        rotation: baseTransform.rotation + emphasisState.rotation,
      },
    } as GraphicClipUnion;
  }

  const has3DTransforms =
    transformedClip.transform.rotate3d &&
    (transformedClip.transform.rotate3d.x !== 0 ||
      transformedClip.transform.rotate3d.y !== 0);
  const hasBlendMode =
    transformedClip.blendMode && transformedClip.blendMode !== "normal";

  // Lottie has no textured-plane path yet, and falling through to the shape
  // mesh would draw a coloured rectangle where the animation should be.
  if (
    (has3DTransforms || hasBlendMode) &&
    transformedClip.type !== "lottie" &&
    transformedClip.type !== "plugin"
  ) {
    if (!threeJSRenderer) {
      threeJSRenderer = new ThreeJSLayerRenderer(canvasWidth, canvasHeight);
    }

    if (
      threeJSRenderer.canvas.width !== canvasWidth ||
      threeJSRenderer.canvas.height !== canvasHeight
    ) {
      threeJSRenderer.resize(canvasWidth, canvasHeight);
    }

    threeJSRenderer.clear();

    let mesh: THREE.Mesh | null = null;
    if (transformedClip.type === "svg") {
      mesh = threeJSRenderer.renderSVGClip(
        transformedClip as SVGClip,
        canvasWidth,
        canvasHeight,
      );
    } else if (
      transformedClip.type === "sticker" ||
      transformedClip.type === "emoji"
    ) {
      mesh = threeJSRenderer.renderStickerClip(
        transformedClip as StickerClip,
        canvasWidth,
        canvasHeight,
      );
    } else {
      mesh = threeJSRenderer.renderShapeClip(
        transformedClip as ShapeClip,
        canvasWidth,
        canvasHeight,
      );
    }

    if (mesh) {
      threeJSRenderer.getScene().add(mesh);
      const threeCanvas = threeJSRenderer.render();
      ctx.drawImage(threeCanvas, 0, 0);
    }
    return;
  }

  if (transformedClip.type === "lottie") {
    renderLottieClip(
      ctx,
      transformedClip as LottieClip,
      canvasWidth,
      canvasHeight,
      time,
    );
  } else if (transformedClip.type === "plugin") {
    renderPluginClip(
      ctx,
      transformedClip as PluginClip,
      canvasWidth,
      canvasHeight,
      time,
    );
  } else if (transformedClip.type === "svg") {
    renderSVGClip(
      ctx,
      transformedClip as SVGClip,
      canvasWidth,
      canvasHeight,
      time,
    );
  } else if (
    transformedClip.type === "sticker" ||
    transformedClip.type === "emoji"
  ) {
    renderStickerClip(
      ctx,
      transformedClip as StickerClip,
      canvasWidth,
      canvasHeight,
      time,
    );
  } else {
    renderShapeOnly(
      ctx,
      transformedClip as ShapeClip,
      canvasWidth,
      canvasHeight,
    );
  }
};

export const getActiveSubtitles = (
  subtitles: Subtitle[],
  currentTime: number,
): Subtitle[] => {
  return subtitles.filter((sub) => {
    return currentTime >= sub.startTime && currentTime < sub.endTime;
  });
};

export const renderSubtitleToCanvas = (
  ctx: CanvasRenderingContext2D,
  subtitle: Subtitle,
  canvasWidth: number,
  canvasHeight: number,
  currentTime?: number,
): void => {
  const { text, animationStyle, words } = subtitle;
  if (!text || text.trim().length === 0) return;

  const hasAnimation =
    animationStyle && animationStyle !== "none" && words && words.length > 0;
  const time = currentTime ?? subtitle.startTime;

  if (hasAnimation) {
    renderAnimatedSubtitle(ctx, subtitle, canvasWidth, canvasHeight, time);
  } else {
    renderStaticSubtitle(ctx, subtitle, canvasWidth, canvasHeight);
  }
};

/** Caption bounding box (center + size) in the supplied coordinate space. */
export interface CaptionRect {
  cx: number;
  cy: number;
  width: number;
  height: number;
}

/**
 * Compute the approximate on-screen rect of a caption block, shared by the
 * preview overlay (draw + hit-test) and the free-drag interaction. Mirrors the
 * vertical/horizontal placement logic in the subtitle renderers:
 *  - When captionStyle.align.offsetX/offsetY are set, the block center sits at
 *    (offsetX * W, offsetY * H).
 *  - Otherwise it falls back to the coarse position/align enum.
 *
 * Width/height are estimated from the font size and text (no canvas context),
 * which is sufficient for a draggable affordance. Coordinates are in whatever
 * pixel space the caller passes (typically the displayed/CSS canvas size).
 */
export function computeCaptionRect(
  subtitle: Subtitle,
  canvasWidth: number,
  canvasHeight: number,
): CaptionRect {
  const style = subtitle.style;
  const cs = subtitle.captionStyle;
  const fontSize = cs?.font?.size || style?.fontSize || 24;
  const text = subtitle.text || "";
  const lines = text.split("\n");
  const lineHeight = fontSize * 1.4;
  const totalHeight = Math.max(lineHeight, lines.length * lineHeight);
  const longestLine = lines.reduce((m, l) => Math.max(m, l.trim().length), 0);
  const padX = cs?.background?.padding ?? 10;
  const estTextWidth = Math.max(fontSize * 3, longestLine * fontSize * 0.55);
  const width = Math.min(canvasWidth * 0.92, estTextWidth + padX * 2);
  const height = totalHeight + padX;

  const offX = cs?.align?.offsetX;
  const offY = cs?.align?.offsetY;

  let cx: number;
  if (typeof offX === "number" && Number.isFinite(offX)) {
    cx = offX * canvasWidth;
  } else {
    const h = cs?.align?.horizontal || "center";
    cx =
      h === "left"
        ? width / 2 + padX
        : h === "right"
          ? canvasWidth - width / 2 - padX
          : canvasWidth / 2;
  }

  let cy: number;
  if (typeof offY === "number" && Number.isFinite(offY)) {
    cy = offY * canvasHeight;
  } else {
    const pos = style?.position || "bottom";
    if (pos === "top") cy = fontSize * 2 + totalHeight / 2;
    else if (pos === "center") cy = canvasHeight / 2;
    else cy = canvasHeight - fontSize * 2 - totalHeight / 2;
  }

  return { cx, cy, width, height };
}

const renderStaticSubtitle = (
  ctx: CanvasRenderingContext2D,
  subtitle: Subtitle,
  canvasWidth: number,
  canvasHeight: number,
): void => {
  const { text: rawText, style, captionStyle: cs } = subtitle;

  ctx.save();

  // Apply text transform
  const textTransform = cs?.textTransform;
  let text = rawText;
  if (textTransform === "uppercase") text = rawText.toUpperCase();
  else if (textTransform === "lowercase") text = rawText.toLowerCase();

  // DPR scaling for Retina sharpness
  const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 3) : 1;
  const scaledCanvas = canvasWidth >= 1920; // Only apply DPR scaling on high-res canvases
  const dprScale = scaledCanvas ? 1 : dpr;

  const fontSize = (cs?.font?.size || style?.fontSize || 24) * dprScale;
  const fontFamily = cs?.font?.family || style?.fontFamily || "Inter";
  const fontWeight = cs?.font?.weight || 700;
  const color = cs?.font?.color || style?.color || "#ffffff";
  const fontOpacity = cs?.font?.opacity ?? 1;
  const backgroundColor = style?.backgroundColor || "rgba(0, 0, 0, 0.7)";
  const alignOffsetX = cs?.align?.offsetX;
  const alignOffsetY = cs?.align?.offsetY;
  const hasOffsets = alignOffsetX != null || alignOffsetY != null;
  const position = hasOffsets ? "center" : (style?.position || "bottom");
  const hAlign = (hasOffsets ? "center" : (cs?.align?.horizontal || "center")) as CanvasTextAlign;

  if (hasOffsets) {
    const dx = alignOffsetX != null ? (alignOffsetX - 0.5) * canvasWidth : 0;
    const dy = alignOffsetY != null ? (alignOffsetY - 0.5) * canvasHeight : 0;
    ctx.translate(dx, dy);
  }

  ensureFontLoaded(fontFamily, fontSize);
  ctx.font = `${fontWeight} ${fontSize}px ${canvasFontFamily(fontFamily)}`;
  ctx.textAlign = hAlign;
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
    const bgPadX = cs?.background?.padding || 10;
    const bgWidth = metrics.width + bgPadX * 2;
    const bgHeight = lineHeight + (cs?.background?.padding || 0);
    const bgRadius = cs?.background?.borderRadius || cs?.border?.radius || 0;
    const bgOpacity = cs?.background?.opacity;

    // Compute text X based on horizontal alignment
    let textX: number;
    let bgX: number;
    if (hAlign === "left") {
      bgX = bgPadX;
      textX = bgX + bgPadX;
    } else if (hAlign === "right") {
      bgX = canvasWidth - bgWidth - bgPadX;
      textX = bgX + bgWidth - bgPadX;
    } else {
      bgX = canvasWidth / 2 - bgWidth / 2;
      textX = canvasWidth / 2;
    }

    // Box background
    if (bgOpacity == null || bgOpacity > 0) {
      ctx.globalAlpha = bgOpacity ?? 1;
      ctx.fillStyle = cs?.background?.color || backgroundColor;
      if (bgRadius > 0) {
        ctx.beginPath();
        ctx.roundRect(bgX, y - bgHeight / 2, bgWidth, bgHeight, Math.min(bgRadius, bgHeight / 2));
        ctx.fill();
      } else {
        ctx.fillRect(bgX, y - bgHeight / 2, bgWidth, bgHeight);
      }
    }

    // Border outline
    const border = cs?.border;
    if (border && border.width && border.width > 0) {
      ctx.globalAlpha = border.opacity ?? 1;
      ctx.strokeStyle = border.color || "#ffffff";
      ctx.lineWidth = border.width;
      ctx.beginPath();
      ctx.roundRect(bgX, y - bgHeight / 2, bgWidth, bgHeight, Math.min(bgRadius, bgHeight / 2));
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

  ctx.restore();
};

const renderAnimatedSubtitle = (
  ctx: CanvasRenderingContext2D,
  subtitle: Subtitle,
  canvasWidth: number,
  canvasHeight: number,
  currentTime: number,
): void => {
  const frame = renderAnimatedCaption(subtitle, currentTime);

  if (!frame.visible || frame.segments.length === 0) {
    return;
  }

  ctx.save();

  const style = subtitle.style;
  const cs = subtitle.captionStyle;

  // Apply text transform to segment text
  const textTransform = cs?.textTransform;
  const applyTransform = (t: string) =>
    textTransform === "uppercase" ? t.toUpperCase() : textTransform === "lowercase" ? t.toLowerCase() : t;

  // DPR scaling for Retina sharpness
  const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 3) : 1;
  const scaledCanvas = canvasWidth >= 1920;
  const dprScale = scaledCanvas ? 1 : dpr;

  const fontSize = (cs?.font?.size || style?.fontSize || 24) * dprScale;
  const fontFamily = cs?.font?.family || style?.fontFamily || "Inter";
  const fontWeight = cs?.font?.weight || 700;
  const baseColor = cs?.font?.color || style?.color || "#ffffff";
  const backgroundColor = style?.backgroundColor || "rgba(0, 0, 0, 0.7)";
  const alignOffsetX = cs?.align?.offsetX;
  const alignOffsetY = cs?.align?.offsetY;
  const hasOffsets = alignOffsetX != null || alignOffsetY != null;
  const position = hasOffsets ? "center" : (style?.position || "bottom");
  const wordsPerLine = cs?.display?.wordsPerLine || style?.wordsPerLine || 4;
  const maxLines = cs?.display?.lines || 0; // 0 = show all
  const hAlign = hasOffsets ? "center" : (cs?.align?.horizontal || "center");

  if (hasOffsets) {
    const dx = alignOffsetX != null ? (alignOffsetX - 0.5) * canvasWidth : 0;
    const dy = alignOffsetY != null ? (alignOffsetY - 0.5) * canvasHeight : 0;
    ctx.translate(dx, dy);
  }

  ensureFontLoaded(fontFamily, fontSize);
  ctx.font = `${fontWeight} ${fontSize}px ${canvasFontFamily(fontFamily)}`;
  ctx.textBaseline = "middle";

  const lineHeight = fontSize * 1.5;
  const linePadX = 20 * dprScale;
  const linePadY = 10 * dprScale;

  // Split segments into rows of wordsPerLine
  let allRows: typeof frame.segments[] = [];
  for (let i = 0; i < frame.segments.length; i += wordsPerLine) {
    allRows.push(frame.segments.slice(i, i + wordsPerLine));
  }

  // Apply max-lines limit: show a window of N rows around the active word
  let rows = allRows;
  if (maxLines > 0 && allRows.length > maxLines) {
    // Find which row contains the currently active/highlighted word
    let activeRowIdx = 0;
    for (let ri = 0; ri < allRows.length; ri++) {
      if (allRows[ri].some((seg) => seg.style === "highlighted" || seg.style === "active")) {
        activeRowIdx = ri;
        break;
      }
    }
    // Center the window around the active row
    let startRow = Math.max(0, activeRowIdx - Math.floor(maxLines / 2));
    if (startRow + maxLines > allRows.length) {
      startRow = Math.max(0, allRows.length - maxLines);
    }
    rows = allRows.slice(startRow, startRow + maxLines);
  }

  const numLines = rows.length;

  // Lay each row out once, with room for the word that pops. Advancing by the
  // unpopped width is what drew "particle effects" as "particleeffects" while
  // either of them was the active word.
  const pop = captionPopScale(subtitle.animationStyle);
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

  // Position the caption block
  let blockTopY: number;
  if (position === "top") {
    blockTopY = fontSize * 1.5;
  } else if (position === "center") {
    blockTopY = canvasHeight / 2 - bgHeight / 2;
  } else {
    blockTopY = canvasHeight - fontSize * 1.5 - bgHeight;
  }

  // Draw background
  const bgRadius = cs?.background?.borderRadius || cs?.border?.radius || Math.min(12, bgHeight / 2);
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

  // Shadow setup for text
  if (cs?.shadow && (cs.shadow.blur || cs.shadow.x || cs.shadow.y)) {
    ctx.shadowColor = cs.shadow.color || "#000000";
    ctx.shadowBlur = cs.shadow.blur || 0;
    ctx.shadowOffsetX = cs.shadow.x || 0;
    ctx.shadowOffsetY = cs.shadow.y || 0;
  }

  // Draw words line by line
  for (let lineIdx = 0; lineIdx < rows.length; lineIdx++) {
    const row = rows[lineIdx];
    const layout = rowLayouts[lineIdx];
    const rowW = layout.width;
    // Horizontal alignment for the row
    let rowX: number;
    if (hAlign === "left") rowX = bgX + linePadX;
    else if (hAlign === "right") rowX = bgX + bgWidth - linePadX - rowW;
    else rowX = canvasWidth / 2 - rowW / 2;
    const lineY = blockTopY + linePadY + lineIdx * lineHeight + lineHeight / 2;

    for (let si = 0; si < row.length; si++) {
      const segment = row[si];
      const displayText = applyTransform(segment.text);
      const wordWidth = ctx.measureText(displayText).width;
      const xOffset = rowX + layout.offsets[si];

      ctx.save();
      ctx.globalAlpha = segment.opacity * (cs?.font?.opacity ?? 1);

      const centerX = xOffset + wordWidth / 2;
      const centerY = lineY + segment.offsetY;

      ctx.translate(centerX, centerY);
      ctx.scale(segment.scale, segment.scale);
      ctx.translate(-centerX, -centerY);

      // Stroke for text
      const isActive = segment.style === "highlighted" || segment.style === "active";
      const strokeConfig = isActive && cs?.active?.stroke?.width
        ? cs.active.stroke
        : cs?.stroke;
      if (strokeConfig && strokeConfig.width && strokeConfig.width > 0) {
        ctx.strokeStyle = strokeConfig.color || "#000000";
        ctx.lineWidth = strokeConfig.width;
        ctx.lineJoin = "round";
        ctx.strokeText(displayText, xOffset, lineY + segment.offsetY);
      }

      const segmentColor = getSegmentColor(
        segment,
        baseColor,
        cs?.active?.font?.color || style?.highlightColor,
      );
      ctx.fillStyle = segmentColor;
      ctx.textAlign = "left";
      ctx.fillText(displayText, xOffset, lineY + segment.offsetY);

      ctx.restore();
    }
  }

  // Reset shadow
  ctx.shadowColor = "transparent";
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;

  ctx.restore();
};

const getSegmentColor = (
  segment: WordSegment,
  baseColor: string,
  highlightColor?: string,
): string => {
  if (segment.color) {
    if (segment.color.startsWith("linear-gradient")) {
      return highlightColor || "#ffff00";
    }
    if (segment.color === "transparent") {
      return "rgba(0,0,0,0)";
    }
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
};

export const drawFrameWithTransform = (
  ctx: CanvasRenderingContext2D,
  frame: ImageBitmap | OffscreenCanvas | HTMLCanvasElement | HTMLVideoElement,
  transform: ClipTransform | undefined,
  canvasWidth: number,
  canvasHeight: number,
  /**
   * How the source is sized against the whole canvas when it has no `fitBox`.
   * Contain unless the caller passes the clip's own fit — footage on a video
   * track does (see `clipHonorsCanvasFit`); the export draws the same way.
   */
  canvasFit: CanvasFit = "contain",
): void => {
  const t: ClipTransform = {
    ...DEFAULT_TRANSFORM,
    ...transform,
    position: {
      x: transform?.position?.x ?? DEFAULT_TRANSFORM.position.x,
      y: transform?.position?.y ?? DEFAULT_TRANSFORM.position.y,
    },
    scale: {
      x: transform?.scale?.x ?? DEFAULT_TRANSFORM.scale.x,
      y: transform?.scale?.y ?? DEFAULT_TRANSFORM.scale.y,
    },
    anchor: {
      x: transform?.anchor?.x ?? DEFAULT_TRANSFORM.anchor.x,
      y: transform?.anchor?.y ?? DEFAULT_TRANSFORM.anchor.y,
    },
  };

  ctx.save();
  ctx.globalAlpha = t.opacity ?? 1;

  const centerX = canvasWidth / 2;
  const centerY = canvasHeight / 2;

  let sourceWidth: number;
  let sourceHeight: number;
  if (frame instanceof HTMLVideoElement) {
    sourceWidth = frame.videoWidth || canvasWidth;
    sourceHeight = frame.videoHeight || canvasHeight;
  } else {
    sourceWidth = "width" in frame ? frame.width : canvasWidth;
    sourceHeight = "height" in frame ? frame.height : canvasHeight;
  }

  // A 3D-rotated plate has to be foreshortened here rather than only in the
  // export, or the editor shows a square frame for something that renders
  // rotated. The same helper does both, so they cannot drift apart.
  const flat = fold3DTransform(
    t as unknown as Transform,
    { width: sourceWidth, height: sourceHeight },
  ) as unknown as ClipTransform;

  if (t.fitBox) {
    // A placed picture: fitted into its box and clipped to it, then moved and
    // scaled from there. A crop says which part of the picture is fitted.
    // The export renderer draws the same way.
    const kept = croppedSourceRect(t.crop, { width: sourceWidth, height: sourceHeight });
    const placed = fitBoxPlacement(
      t.fitBox,
      t.fitMode,
      { width: kept.sw, height: kept.sh },
      { width: canvasWidth, height: canvasHeight },
    );
    ctx.translate(
      placed.box.x + placed.box.w / 2 + t.position.x,
      placed.box.y + placed.box.h / 2 + t.position.y,
    );
    ctx.rotate((flat.rotation * Math.PI) / 180);
    ctx.beginPath();
    ctx.rect(-placed.box.w / 2, -placed.box.h / 2, placed.box.w, placed.box.h);
    ctx.clip();
    ctx.scale(flat.scale.x, flat.scale.y);
    ctx.drawImage(
      frame,
      kept.sx,
      kept.sy,
      kept.sw,
      kept.sh,
      -placed.drawW * t.anchor.x,
      -placed.drawH * t.anchor.y,
      placed.drawW,
      placed.drawH,
    );
    ctx.restore();
    return;
  }

  ctx.translate(centerX + t.position.x, centerY + t.position.y);
  ctx.rotate((flat.rotation * Math.PI) / 180);
  ctx.scale(flat.scale.x, flat.scale.y);

  // The draw size on the canvas before the transform's scale: contained
  // unless the caller asked for the clip's own fit (cover fills the canvas,
  // aspect kept). The export's `drawFrameToContext` uses the same helper.
  const canvasAspect = canvasWidth / canvasHeight;
  const { drawW: drawWidth, drawH: drawHeight } = canvasFitSize(
    canvasFit,
    { width: sourceWidth, height: sourceHeight },
    { width: canvasWidth, height: canvasHeight },
  );

  const drawX = -drawWidth * t.anchor.x;
  const drawY = -drawHeight * t.anchor.y;

  const borderRadius = t.borderRadius || 0;
  if (borderRadius > 0) {
    ctx.beginPath();
    const radius = Math.min(borderRadius, drawWidth / 2, drawHeight / 2);
    ctx.roundRect(drawX, drawY, drawWidth, drawHeight, radius);
    ctx.clip();
  }

  if (t.crop) {
    const sx = t.crop.x * sourceWidth;
    const sy = t.crop.y * sourceHeight;
    const sWidth = t.crop.width * sourceWidth;
    const sHeight = t.crop.height * sourceHeight;

    const croppedAspect = sWidth / sHeight;
    let cropDrawWidth: number;
    let cropDrawHeight: number;

    if (croppedAspect > canvasAspect) {
      cropDrawWidth = canvasWidth;
      cropDrawHeight = canvasWidth / croppedAspect;
    } else {
      cropDrawHeight = canvasHeight;
      cropDrawWidth = canvasHeight * croppedAspect;
    }

    const cropDrawX = -cropDrawWidth * t.anchor.x;
    const cropDrawY = -cropDrawHeight * t.anchor.y;

    ctx.drawImage(
      frame,
      sx,
      sy,
      sWidth,
      sHeight,
      cropDrawX,
      cropDrawY,
      cropDrawWidth,
      cropDrawHeight,
    );
  } else {
    ctx.drawImage(frame, drawX, drawY, drawWidth, drawHeight);
  }

  ctx.restore();
};

export const applyEffectsToFrame = async (
  clipId: string,
  frame: ImageBitmap,
): Promise<ImageBitmap> => {
  try {
    let processedFrame = frame;

    // Get-or-create, and initialize on demand: a project reloaded with
    // background removal already enabled has settings but no initialized engine,
    // so gating on isInitialized() alone silently dropped the effect from
    // preview until the user toggled the panel again.
    const bgEngine = initializeBackgroundRemovalEngine();
    if (bgEngine.getSettings(clipId).enabled) {
      try {
        if (!bgEngine.isInitialized()) await bgEngine.initialize();
        const bgResult = await bgEngine.processFrame(
          clipId,
          processedFrame,
          processedFrame.width,
          processedFrame.height,
        );
        if (bgResult && bgResult.width > 0 && bgResult.height > 0) {
          processedFrame = bgResult;
        }
      } catch (err) {
        console.warn("[preview] background removal failed for a frame:", err);
      }
    }

    const effectsBridge = getEffectsBridge();
    const isInit = effectsBridge.isInitialized();
    if (!isInit) {
      return processedFrame;
    }

    const effects = effectsBridge.getEffects(clipId);
    const colorGrading = effectsBridge.getColorGrading(clipId);

    const now = Date.now();
    if (now - lastEffectsLogTime > 5000) {
      lastEffectsLogTime = now;
    }

    const enabledEffects = effects.filter((e) => e.enabled);
    if (enabledEffects.length > 0) {
      try {
        const effectsResult = await effectsBridge.processEffects(
          clipId,
          processedFrame,
        );
        if (
          effectsResult.image &&
          effectsResult.image.width > 0 &&
          effectsResult.image.height > 0
        ) {
          processedFrame = effectsResult.image;
        }
      } catch {}
    }

    if (Object.keys(colorGrading).length > 0) {
      try {
        const colorGradingResult = await effectsBridge.processColorGrading(
          clipId,
          processedFrame,
        );
        if (
          colorGradingResult.image &&
          colorGradingResult.image.width > 0 &&
          colorGradingResult.image.height > 0
        ) {
          processedFrame = colorGradingResult.image;
        }
      } catch {}
    }

    return processedFrame;
  } catch {
    return frame;
  }
};

/**
 * Apply each active adjustment layer's effects to the composited preview frame.
 *
 * An adjustment layer has no content of its own — it grades whatever sits
 * beneath it — and had no compositing step in the preview or the export, so
 * layers could be created and configured and change nothing on screen. This is
 * the preview half; `VideoEngine.applyAdjustmentLayers` is the export half, and
 * the two use the same engine query so they agree on which layers are active.
 */
export const applyAdjustmentLayersToCanvas = async (
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  canvas: HTMLCanvasElement | OffscreenCanvas,
  time: number,
): Promise<void> => {
  let layers: AdjustmentLayer[];
  try {
    layers = getAdjustmentLayerEngine().getActiveLayersAtTime(time);
  } catch {
    return;
  }
  if (layers.length === 0) return;

  const effectsBridge = getEffectsBridge();
  if (!effectsBridge.isInitialized()) return;

  for (const layer of layers) {
    const effects = layer.effects.filter((e) => e.enabled);
    if (effects.length === 0 || layer.opacity <= 0) continue;

    try {
      const frame = await createImageBitmap(canvas as never);
      const result = await effectsBridge.processEffectsWith(effects, frame);
      if (!result || result.width <= 0 || result.height <= 0) continue;

      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, layer.opacity));
      if (layer.blendMode && layer.blendMode !== "normal") {
        ctx.globalCompositeOperation =
          layer.blendMode as GlobalCompositeOperation;
      } else if (ctx.globalAlpha >= 1) {
        // A full-opacity normal layer replaces the frame: the grade is the frame.
        ctx.globalCompositeOperation = "copy";
      }
      ctx.drawImage(result, 0, 0, canvas.width, canvas.height);
      ctx.restore();
    } catch {
      /* one failing layer must not blank the preview */
    }
  }
};

export interface TransitionRenderInfo {
  clipA: {
    id: string;
    startTime: number;
    duration: number;
    mediaId: string;
    inPoint?: number;
  };
  clipB: {
    id: string;
    startTime: number;
    duration: number;
    mediaId: string;
    inPoint?: number;
  };
  transitionId: string;
  progress: number;
}

export const getTransitionAtTime = (
  time: number,
  tracks: Array<{
    id: string;
    type: Track["type"];
    clips: Array<{
      id: string;
      startTime: number;
      duration: number;
      mediaId: string;
      inPoint?: number;
    }>;
  }>,
): TransitionRenderInfo | null => {
  try {
    const transitionBridge = getTransitionBridge();
    if (!transitionBridge.isInitialized()) {
      return null;
    }

    const videoTracks = tracks.filter(
      (t) => t.type === "video" || isImageTrackType(t.type),
    );

    for (const track of videoTracks) {
      const transitions = transitionBridge.getTransitionsForTrack(track.id);

      for (const transition of transitions) {
        const clipA = track.clips.find((c) => c.id === transition.clipAId);
        const clipB = track.clips.find((c) => c.id === transition.clipBId);

        if (!clipA || !clipB) continue;

        if (
          transitionBridge.isTimeInTransition(
            transition,
            clipA as Parameters<typeof transitionBridge.isTimeInTransition>[1],
            time,
          )
        ) {
          const progress = transitionBridge.calculateProgress(
            transition,
            clipA as Parameters<typeof transitionBridge.calculateProgress>[1],
            time,
          );
          return {
            clipA: {
              id: clipA.id,
              startTime: clipA.startTime,
              duration: clipA.duration,
              mediaId: clipA.mediaId,
              inPoint: clipA.inPoint,
            },
            clipB: {
              id: clipB.id,
              startTime: clipB.startTime,
              duration: clipB.duration,
              mediaId: clipB.mediaId,
              inPoint: clipB.inPoint,
            },
            transitionId: transition.id,
            progress,
          };
        }
      }
    }

    return null;
  } catch {
    return null;
  }
};

export const renderTransitionFrame = async (
  transitionInfo: TransitionRenderInfo,
  outgoingFrame: ImageBitmap,
  incomingFrame: ImageBitmap,
): Promise<ImageBitmap> => {
  try {
    const transitionBridge = getTransitionBridge();
    if (!transitionBridge.isInitialized()) {
      return transitionInfo.progress < 0.5 ? outgoingFrame : incomingFrame;
    }

    const transition = transitionBridge.getTransition(
      transitionInfo.transitionId,
    );
    if (!transition) {
      return transitionInfo.progress < 0.5 ? outgoingFrame : incomingFrame;
    }

    const result = await transitionBridge.renderTransition(
      outgoingFrame,
      incomingFrame,
      transition,
      transitionInfo.progress,
    );

    if (
      result &&
      result.frame &&
      result.frame.width > 0 &&
      result.frame.height > 0
    ) {
      return result.frame;
    }

    return transitionInfo.progress < 0.5 ? outgoingFrame : incomingFrame;
  } catch {
    return transitionInfo.progress < 0.5 ? outgoingFrame : incomingFrame;
  }
};
