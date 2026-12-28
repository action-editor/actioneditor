import type { Transform } from "../types/timeline";
import type {
  TextClip,
  TextAnimation,
  TextAnimationId,
  TextAnimationPreset,
  TextAnimationParams,
  TextStyle,
} from "./types";
import { AnimationEngine } from "../video/animation-engine";
import {
  applyTextAnimation,
  getTextAnimation,
  isBuiltInTextAnimation,
  listTextAnimations,
} from "./text-animation-registry";

export interface AnimatedTextState {
  readonly opacity: number;
  readonly transform: Transform;
  readonly style: TextStyle;
  readonly visibleText: string;
  readonly characterStates?: CharacterAnimationState[];
}

export interface CharacterAnimationState {
  readonly char: string;
  readonly index: number;
  readonly opacity: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly scale: number;
  readonly rotation: number;
  // Set only by a registered animation (applyRegistered). Both per-letter
  // draw loops read them: title-engine.ts and the editor's
  // preview/canvas-renderers.ts. Keep the two in step.
  /** Scale by axis; `scale` (their mean) is used where these are absent. */
  readonly scaleX?: number;
  readonly scaleY?: number;
  /** Degrees. */
  readonly skewX?: number;
  readonly skewY?: number;
  /** Pixels. Drawn with the canvas `filter`, so not where a browser lacks it. */
  readonly blur?: number;
  /** Replaces the letter's fill colour. */
  readonly color?: string;
}

export class TextAnimationEngine {
  private animationEngine: AnimationEngine;

  constructor() {
    this.animationEngine = new AnimationEngine();
  }

  getAnimatedState(clip: TextClip, time: number): AnimatedTextState {
    const { animation, style, transform, text, keyframes } = clip;

    // First check for keyframe-based animations (entry/exit transitions)
    if (keyframes && keyframes.length > 0) {
      return this.applyKeyframeAnimation(clip, time);
    }
    if (!animation || animation.preset === "none") {
      return {
        opacity: transform.opacity,
        transform,
        style,
        visibleText: text,
      };
    }
    // An animation a plugin registered: this engine's own switch below only
    // knows the built-ins, so the registry draws it, letter by letter.
    if (
      !isBuiltInTextAnimation(animation.preset) &&
      getTextAnimation(animation.preset)
    ) {
      return this.applyRegistered(clip, animation, time);
    }
    const duration = clip.duration;
    const inDuration = animation.inDuration;
    const outDuration = animation.outDuration;
    const holdEnd = duration - outDuration;

    let inProgress = 1;
    let outProgress = 0;

    if (time < inDuration) {
      inProgress = inDuration > 0 ? time / inDuration : 1;
    }

    if (time > holdEnd && outDuration > 0) {
      outProgress = (time - holdEnd) / outDuration;
    }
    const easing = animation.params.easing ?? "ease-out";
    const easedInProgress = this.animationEngine.applyEasing(
      inProgress,
      easing,
    );
    const easedOutProgress = this.animationEngine.applyEasing(
      outProgress,
      easing,
    );
    return this.applyPreset(
      clip,
      animation.preset,
      animation.params,
      easedInProgress,
      easedOutProgress,
      time,
    );
  }

  private applyKeyframeAnimation(
    clip: TextClip,
    time: number,
  ): AnimatedTextState {
    const { style, transform, text, keyframes } = clip;

    let positionX = transform.position.x;
    let positionY = transform.position.y;
    let scaleX = transform.scale.x;
    let scaleY = transform.scale.y;
    let rotation = transform.rotation;
    let opacity = transform.opacity;

    const propertyGroups = new Map<string, typeof keyframes>();
    for (const kf of keyframes!) {
      if (!propertyGroups.has(kf.property)) {
        propertyGroups.set(kf.property, []);
      }
      propertyGroups.get(kf.property)!.push(kf);
    }

    for (const [property, kfs] of propertyGroups) {
      const result = this.animationEngine.getValueAtTime(kfs, time);
      if (result.value !== undefined && typeof result.value === "number") {
        switch (property) {
          case "opacity":
            opacity = Math.max(0, Math.min(1, result.value));
            break;
          case "position.x":
            positionX = result.value;
            break;
          case "position.y":
            positionY = result.value;
            break;
          case "scale.x":
            scaleX = result.value;
            break;
          case "scale.y":
            scaleY = result.value;
            break;
          case "rotation":
            rotation = result.value;
            break;
        }
      }
    }

    const animatedTransform: Transform = {
      // What has no keyframes stays the clip's own: its 3D tilt, its perspective.
      ...transform,
      position: { x: positionX, y: positionY },
      scale: { x: scaleX, y: scaleY },
      rotation,
      opacity,
      anchor: { ...transform.anchor },
    };

    return {
      opacity: animatedTransform.opacity,
      transform: animatedTransform,
      style,
      visibleText: text,
    };
  }

  /**
   * A registered (not built-in) animation as this engine's per-letter
   * states. The unit's box is not known here, so `x`, `y`, `width` and
   * `height` are 0. Blur, colour, the skews and a scale by axis go
   * in the optional fields of `CharacterAnimationState`.
   */
  private applyRegistered(
    clip: TextClip,
    animation: TextAnimation,
    time: number,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const { inDuration, outDuration } = animation;
    const outStart = clip.duration - outDuration;

    // The phases as CharacterAnimator has them.
    let progress = 1;
    let isIn = true;
    if (time <= inDuration) {
      progress = inDuration > 0 ? time / inDuration : 1;
    } else if (time >= outStart) {
      progress = outDuration > 0 ? (time - outStart) / outDuration : 0;
      isIn = false;
    }
    progress = Math.max(0, Math.min(1, progress));

    const unit = animation.unit ?? "character";
    const chars = text.split("");
    // Which word or line each letter is in, when that is the unit.
    const unitOf: number[] = [];
    let unitCount = chars.length;
    if (unit !== "character") {
      let current = 0;
      let open = false;
      for (const char of chars) {
        const isBreak = unit === "word" ? /\s/.test(char) : char === "\n";
        // A space or line break goes with the unit before it.
        unitOf.push(current);
        if (isBreak) {
          if (open) current++;
          open = false;
        } else {
          open = true;
        }
      }
      unitCount = Math.max(1, current + (open ? 1 : 0));
    }

    const finite = (n: unknown, fallback: number): number =>
      typeof n === "number" && Number.isFinite(n) ? n : fallback;

    const characterStates: CharacterAnimationState[] = chars.map(
      (char, index) => {
        const unitIndex =
          unit === "character" ? index : Math.min(unitOf[index]!, unitCount - 1);
        const state = applyTextAnimation({
          unit: {
            text: char,
            index: unitIndex,
            totalUnits: unitCount,
            x: 0,
            y: 0,
            width: 0,
            height: 0,
          },
          progress,
          isIn,
          animation,
          totalDuration: clip.duration,
        });
        return {
          char,
          index,
          opacity: Math.max(0, Math.min(1, finite(state.opacity, 1))),
          offsetX: finite(state.offsetX, 0),
          offsetY: finite(state.offsetY, 0),
          scale:
            (finite(state.scale?.x, 1) + finite(state.scale?.y, 1)) / 2,
          rotation: finite(state.rotation, 0),
          scaleX: finite(state.scale?.x, 1),
          scaleY: finite(state.scale?.y, 1),
          skewX: Math.max(-89, Math.min(89, finite(state.skewX, 0))),
          skewY: Math.max(-89, Math.min(89, finite(state.skewY, 0))),
          blur: Math.max(0, finite(state.blur, 0)),
          ...(typeof state.color === "string" && state.color
            ? { color: state.color }
            : {}),
        };
      },
    );

    return {
      opacity: transform.opacity,
      transform,
      style,
      visibleText: text,
      characterStates,
    };
  }

  // Not on the seam yet: the built-ins' own drawing, one case each, keep in
  // step with `TextAnimationPreset` in types.ts. A registered animation never
  // reaches this (getAnimatedState sends it to applyRegistered): give a new
  // one an `apply` in the registry, not a case here.
  private applyPreset(
    clip: TextClip,
    preset: TextAnimationId,
    params: TextAnimationParams,
    inProgress: number,
    outProgress: number,
    time: number,
  ): AnimatedTextState {
    const { style, transform, text } = clip;

    switch (preset) {
      case "typewriter":
        return this.applyTypewriter(clip, inProgress, outProgress, time);

      case "fade":
        return this.applyFade(clip, inProgress, outProgress, params);

      case "slide-left":
        return this.applySlide(clip, inProgress, outProgress, params, "left");

      case "slide-right":
        return this.applySlide(clip, inProgress, outProgress, params, "right");

      case "slide-up":
        return this.applySlide(clip, inProgress, outProgress, params, "up");

      case "slide-down":
        return this.applySlide(clip, inProgress, outProgress, params, "down");

      case "scale":
        return this.applyScale(clip, inProgress, outProgress, params);

      case "blur":
        return this.applyBlur(clip, inProgress, outProgress, params);

      case "bounce":
        return this.applyBounce(clip, inProgress, outProgress, params);

      case "rotate":
        return this.applyRotate(clip, inProgress, outProgress, params);

      case "wave":
        return this.applyWave(clip, inProgress, outProgress, params, time);

      case "shake":
        return this.applyShake(clip, inProgress, outProgress, params, time);

      case "pop":
        return this.applyPop(clip, inProgress, outProgress, params);

      case "glitch":
        return this.applyGlitch(clip, inProgress, outProgress, params, time);

      case "split":
        return this.applySplit(clip, inProgress, outProgress, params);

      case "flip":
        return this.applyFlip(clip, inProgress, outProgress, params);

      case "word-by-word":
        return this.applyWordByWord(
          clip,
          inProgress,
          outProgress,
          params,
          time,
        );

      case "rainbow":
        return this.applyRainbow(clip, inProgress, outProgress, params, time);

      default:
        return {
          opacity: transform.opacity,
          transform,
          style,
          visibleText: text,
        };
    }
  }

  private applyTypewriter(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    _time: number,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const totalChars = text.length;
    const visibleChars = Math.floor(inProgress * totalChars);
    const visibleText = text.substring(0, visibleChars);
    const opacity = transform.opacity * (1 - outProgress);

    return {
      opacity,
      transform: { ...transform, opacity },
      style,
      visibleText,
    };
  }

  private applyFade(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const startOpacity = params.fadeOpacity?.start ?? 0;
    const endOpacity = params.fadeOpacity?.end ?? 1;
    let opacity = startOpacity + (endOpacity - startOpacity) * inProgress;
    opacity = opacity * (1 - outProgress);

    return {
      opacity,
      transform: { ...transform, opacity },
      style,
      visibleText: text,
    };
  }

  private applySlide(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
    direction: "left" | "right" | "up" | "down",
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const distance = params.slideDistance ?? 0.2; // Normalized distance

    let offsetX = 0;
    let offsetY = 0;
    switch (direction) {
      case "left":
        offsetX = -distance * (1 - inProgress) + distance * outProgress;
        break;
      case "right":
        offsetX = distance * (1 - inProgress) - distance * outProgress;
        break;
      case "up":
        offsetY = -distance * (1 - inProgress) + distance * outProgress;
        break;
      case "down":
        offsetY = distance * (1 - inProgress) - distance * outProgress;
        break;
    }
    const opacity = transform.opacity * inProgress * (1 - outProgress);

    const newTransform: Transform = {
      ...transform,
      position: {
        x: transform.position.x + offsetX,
        y: transform.position.y + offsetY,
      },
      opacity,
    };

    return {
      opacity,
      transform: newTransform,
      style,
      visibleText: text,
    };
  }

  private applyScale(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const scaleFrom = params.scaleFrom ?? 0;
    const scaleTo = params.scaleTo ?? 1;
    let scale = scaleFrom + (scaleTo - scaleFrom) * inProgress;
    scale = scale * (1 - outProgress) + scaleFrom * outProgress;

    const opacity = transform.opacity * inProgress * (1 - outProgress);

    const newTransform: Transform = {
      ...transform,
      scale: { x: scale, y: scale },
      opacity,
    };

    return {
      opacity,
      transform: newTransform,
      style,
      visibleText: text,
    };
  }

  private applyBlur(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const blurAmount = params.blurAmount ?? 10;
    const currentBlur =
      blurAmount * (1 - inProgress) + blurAmount * outProgress;

    const opacity = transform.opacity * inProgress * (1 - outProgress);
    const newStyle: TextStyle = {
      ...style,
      shadowColor: style.color,
      shadowBlur: currentBlur,
      shadowOffsetX: 0,
      shadowOffsetY: 0,
    };

    return {
      opacity,
      transform: { ...transform, opacity },
      style: newStyle,
      visibleText: text,
    };
  }

  private applyBounce(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const bounceHeight = params.bounceHeight ?? 0.1;
    const bounceCount = params.bounceCount ?? 3;
    let offsetY = 0;
    if (inProgress < 1) {
      const t = inProgress * Math.PI * bounceCount;
      const damping = 1 - inProgress;
      offsetY = -Math.abs(Math.sin(t)) * bounceHeight * damping;
    }
    if (outProgress > 0) {
      const t = outProgress * Math.PI;
      offsetY = Math.sin(t) * bounceHeight * outProgress;
    }

    const opacity =
      transform.opacity * Math.min(inProgress * 2, 1) * (1 - outProgress);

    const newTransform: Transform = {
      ...transform,
      position: {
        x: transform.position.x,
        y: transform.position.y + offsetY,
      },
      opacity,
    };

    return {
      opacity,
      transform: newTransform,
      style,
      visibleText: text,
    };
  }

  private applyRotate(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const rotateAngle = params.rotateAngle ?? 360;
    let rotation = transform.rotation + rotateAngle * (1 - inProgress);
    rotation = rotation - rotateAngle * outProgress;

    const opacity = transform.opacity * inProgress * (1 - outProgress);

    const newTransform: Transform = {
      ...transform,
      rotation,
      opacity,
    };

    return {
      opacity,
      transform: newTransform,
      style,
      visibleText: text,
    };
  }

  private applyWave(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
    time: number,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const amplitude = params.waveAmplitude ?? 0.02;
    const frequency = params.waveFrequency ?? 2;

    const opacity = transform.opacity * inProgress * (1 - outProgress);
    const characterStates: CharacterAnimationState[] = text
      .split("")
      .map((char, index) => {
        const phase = (index / text.length) * Math.PI * 2 * frequency;
        const waveOffset = Math.sin(time * 5 + phase) * amplitude * inProgress;

        return {
          char,
          index,
          opacity: opacity,
          offsetX: 0,
          offsetY: waveOffset,
          scale: 1,
          rotation: 0,
        };
      });

    return {
      opacity,
      transform: { ...transform, opacity },
      style,
      visibleText: text,
      characterStates,
    };
  }

  private applyShake(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
    time: number,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const intensity = params.shakeIntensity ?? 0.01;
    const speed = params.shakeSpeed ?? 20;

    const shakeX =
      Math.sin(time * speed) * intensity * inProgress * (1 - outProgress);
    const shakeY =
      Math.cos(time * speed * 1.3) * intensity * inProgress * (1 - outProgress);
    const opacity = transform.opacity * inProgress * (1 - outProgress);

    const newTransform: Transform = {
      ...transform,
      position: {
        x: transform.position.x + shakeX,
        y: transform.position.y + shakeY,
      },
      opacity,
    };

    return {
      opacity,
      transform: newTransform,
      style,
      visibleText: text,
    };
  }

  private applyPop(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const overshoot = params.popOvershoot ?? 1.2;

    let scale = 0;
    if (inProgress < 0.5) {
      scale = inProgress * 2 * overshoot;
    } else if (inProgress < 0.7) {
      scale = overshoot - ((inProgress - 0.5) * (overshoot - 1)) / 0.2;
    } else {
      scale = 1;
    }

    scale = scale * (1 - outProgress);
    const opacity =
      transform.opacity * Math.min(inProgress * 2, 1) * (1 - outProgress);

    const newTransform: Transform = {
      ...transform,
      scale: { x: scale, y: scale },
      opacity,
    };

    return {
      opacity,
      transform: newTransform,
      style,
      visibleText: text,
    };
  }

  private applyGlitch(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
    time: number,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const intensity = params.glitchIntensity ?? 0.02;
    const speed = params.glitchSpeed ?? 10;

    const glitchActive = Math.sin(time * speed) > 0.7;
    const glitchOffsetX = glitchActive ? (Math.random() - 0.5) * intensity : 0;
    const glitchSkew = glitchActive ? (Math.random() - 0.5) * 5 : 0;

    const opacity = transform.opacity * inProgress * (1 - outProgress);

    const newTransform: Transform = {
      ...transform,
      position: {
        x: transform.position.x + glitchOffsetX * inProgress,
        y: transform.position.y,
      },
      rotation: transform.rotation + glitchSkew * inProgress,
      opacity,
    };

    const newStyle: TextStyle = {
      ...style,
      letterSpacing:
        style.letterSpacing + (glitchActive ? Math.random() * 2 : 0),
    };

    return {
      opacity,
      transform: newTransform,
      style: newStyle,
      visibleText: text,
    };
  }

  private applySplit(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const direction = params.splitDirection ?? "horizontal";

    const splitOffset = 0.1 * (1 - inProgress) + 0.1 * outProgress;
    const opacity = transform.opacity * inProgress * (1 - outProgress);

    const characterStates: CharacterAnimationState[] = text
      .split("")
      .map((char, index) => {
        const isFirstHalf = index < text.length / 2;
        const offset =
          direction === "horizontal"
            ? { x: isFirstHalf ? -splitOffset : splitOffset, y: 0 }
            : { x: 0, y: isFirstHalf ? -splitOffset : splitOffset };

        return {
          char,
          index,
          opacity,
          offsetX: offset.x,
          offsetY: offset.y,
          scale: 1,
          rotation: 0,
        };
      });

    return {
      opacity,
      transform: { ...transform, opacity },
      style,
      visibleText: text,
      characterStates,
    };
  }

  private applyFlip(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const axis = params.flipAxis ?? "y";

    const flipProgress = (1 - inProgress) * Math.PI + outProgress * Math.PI;
    const scaleValue = Math.abs(Math.cos(flipProgress));
    const opacity = transform.opacity * inProgress * (1 - outProgress);

    const newTransform: Transform = {
      ...transform,
      scale:
        axis === "y"
          ? { x: scaleValue, y: transform.scale.y }
          : { x: transform.scale.x, y: scaleValue },
      opacity,
    };

    return {
      opacity,
      transform: newTransform,
      style,
      visibleText: text,
    };
  }

  private applyWordByWord(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    _params: TextAnimationParams,
    _time: number,
  ): AnimatedTextState {
    const { style, transform, text } = clip;

    const words = text.split(" ");
    const visibleWordCount = Math.ceil(inProgress * words.length);
    const visibleText = words.slice(0, visibleWordCount).join(" ");

    const opacity = transform.opacity * (1 - outProgress);

    return {
      opacity,
      transform: { ...transform, opacity },
      style,
      visibleText,
    };
  }

  private applyRainbow(
    clip: TextClip,
    inProgress: number,
    outProgress: number,
    params: TextAnimationParams,
    time: number,
  ): AnimatedTextState {
    const { style, transform, text } = clip;
    const speed = params.rainbowSpeed ?? 1;

    const hue = (time * speed * 100) % 360;
    const opacity = transform.opacity * inProgress * (1 - outProgress);

    const characterStates: CharacterAnimationState[] = text
      .split("")
      .map((char, index) => ({
        char,
        index,
        opacity,
        offsetX: 0,
        offsetY: 0,
        scale: 1,
        rotation: 0,
      }));

    const newStyle: TextStyle = {
      ...style,
      color: `hsl(${hue}, 100%, 50%)`,
    };

    return {
      opacity,
      transform: { ...transform, opacity },
      style: newStyle,
      visibleText: text,
      characterStates,
    };
  }

  createAnimationPreset(
    preset: TextAnimationId,
    inDuration: number = 0.5,
    outDuration: number = 0.5,
    params: Partial<TextAnimationParams> = {},
  ): TextAnimation {
    const defaultParams = this.getDefaultParams(preset);

    // A registered animation brings its own unit and stagger.
    const registered = isBuiltInTextAnimation(preset)
      ? undefined
      : getTextAnimation(preset);
    if (registered) {
      const defaults = registered.defaults;
      return {
        preset,
        params: { ...defaultParams, ...defaults?.params, ...params },
        inDuration,
        outDuration,
        ...(defaults?.stagger !== undefined ? { stagger: defaults.stagger } : {}),
        ...(defaults?.unit ? { unit: defaults.unit } : {}),
      };
    }

    return {
      preset,
      params: { ...defaultParams, ...params },
      inDuration,
      outDuration,
    };
  }

  private getDefaultParams(preset: TextAnimationId): TextAnimationParams {
    switch (preset) {
      case "fade":
        return {
          fadeOpacity: { start: 0, end: 1 },
          easing: "ease-out",
        };

      case "slide-left":
      case "slide-right":
      case "slide-up":
      case "slide-down":
        return {
          slideDistance: 0.2,
          easing: "ease-out",
        };

      case "scale":
        return {
          scaleFrom: 0,
          scaleTo: 1,
          easing: "ease-out",
        };

      case "blur":
        return {
          blurAmount: 10,
          easing: "ease-out",
        };

      case "bounce":
        return {
          bounceHeight: 0.1,
          bounceCount: 3,
          easing: "ease-out",
        };

      case "rotate":
        return {
          rotateAngle: 360,
          easing: "ease-out",
        };

      case "wave":
        return {
          waveAmplitude: 0.02,
          waveFrequency: 2,
          easing: "linear",
        };

      case "typewriter":
        return {
          easing: "linear",
        };

      case "shake":
        return {
          shakeIntensity: 0.01,
          shakeSpeed: 20,
          easing: "linear",
        };

      case "pop":
        return {
          popOvershoot: 1.2,
          easing: "ease-out",
        };

      case "glitch":
        return {
          glitchIntensity: 0.02,
          glitchSpeed: 10,
          easing: "linear",
        };

      case "split":
        return {
          splitDirection: "horizontal",
          easing: "ease-out",
        };

      case "flip":
        return {
          flipAxis: "y",
          easing: "ease-out",
        };

      case "word-by-word":
        return {
          wordDelay: 0.2,
          easing: "linear",
        };

      case "rainbow":
        return {
          rainbowSpeed: 1,
          easing: "linear",
        };

      default:
        return {
          easing: "ease-out",
        };
    }
  }

  /** The built-ins, in the registry's order. `listTextAnimations()` has the registered ones too. */
  getAvailablePresets(): TextAnimationPreset[] {
    const out: TextAnimationPreset[] = [];
    for (const def of listTextAnimations()) {
      if (isBuiltInTextAnimation(def.id)) out.push(def.id);
    }
    return out;
  }
}
export const textAnimationEngine = new TextAnimationEngine();
