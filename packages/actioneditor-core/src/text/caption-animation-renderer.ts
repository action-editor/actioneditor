/**
 * PLUGGABLE SEAM: caption animations (index: docs/PLUGGABLE-SEAMS.md)
 *
 * How a caption's words move: the animation a subtitle's `animationStyle`
 * names. The registry is the second half of this file ("The animation
 * registry"); the first half is the built-ins' `render` functions.
 *
 * What plugs in, one of two:
 *   - a `CaptionAnimation` (id, label, `render`: a subtitle and a time in,
 *     the words with their opacity, scale, offset and colour out). It is
 *     code. Outside test/ only this package calls `registerCaptionAnimation`.
 *   - a `CaptionAnimationSpec` (declarative-caption-animation.ts): the same
 *     thing as JSON, what a word looks like before, while and after it is
 *     spoken, and keyframed tracks for a word and for the whole caption. The
 *     host checks it and makes the `render` itself
 *     (`registerCaptionAnimationSpec`), so no code of the plugin runs per
 *     frame. This is the form a plugin.json's `contributes.captionAnimations`
 *     takes. The plugin broker registers each one as `plugin-<plugin id,
 *     dots as dashes>/<name>` while its plugin is switched on and holds
 *     `editor.presets`, and takes it out when it is not
 *     (packages/actioneditor-editor/services/plugins/contributions.ts).
 *
 * To add a built-in: write its `render` above the registry and add a row to
 * BUILTIN_CAPTION_ANIMATIONS, with no `draw` (the export then draws the frame
 * `render` returns, as the preview does).
 * To add any other: call `registerCaptionAnimation` in every bundle that
 * draws frames, with an `owner/name` id (at most 80 characters), a label and
 * a `render`. A `draw` is refused. Or call `registerCaptionAnimationSpec`
 * with the id, the label and a spec, which returns the function that takes it
 * out again. A plugin's id is `plugin-<plugin id, dots as dashes>/<name>`.
 *
 * Keep in step when the built-in list changes:
 *   - `CaptionAnimationStyle` in types/timeline.ts (the built-in ids);
 *   - OPENREEL_CAPTION_ANIMATIONS and `shotstackCaptionStyleToOpenReel` in
 *     lib/template/converter.ts, which decide what a saved style name reopens
 *     as;
 *   - the two lists that offer animations by ShotStack's style name:
 *     PIPELINE_ANIMATION_STYLES in lib/caption/subtitle-builder.ts and
 *     ANIM_STYLES in
 *     packages/actioneditor-editor/editor/inspector/CaptionStyleSection.tsx
 *     (each appends the registered animations itself);
 *   - CAPTION_ANIMATION_ALIASES below, when ShotStack's name for it is not
 *     its id;
 *   - CAPTION_ANIMATION_NAMES in lib/mcp/tools/editor/shared.ts, the names the AI
 *     editing tools' schemas list (a registered id needs no change there);
 *   - labels: `inspectorSections.captionStyleSection.animStyles.<name>` and
 *     `editorDialogs.subtitleControls.animations.<name>` in lib/i18n/messages.
 * Keep in step when `WordSegment` gains a property or the easing names
 * change: what a spec may say (declarative-caption-animation.ts) and the
 * notes there on what it cannot.
 *
 * Do not: add a `switch` on `animationStyle` where a caption is drawn.
 * caption-draw.ts (export) and `renderAnimatedCaption` (preview) both ask
 * `getCaptionAnimation`. A new animation is a registry entry; an id nothing
 * is registered under draws as static text.
 *
 * Not pluggable yet:
 *   - `render` is code, so a registered animation draws only in the bundles
 *     that registered it. A spec is data, but it too has to be registered in
 *     each of them;
 *   - the layout keeps room for a word that grows only for the built-ins it
 *     knows by name (`captionPopScale` in caption-layout.ts): a registered
 *     animation that scales a word up, by code or by spec, gets none;
 *   - `shotstackCaptionStyleToOpenReel` returns "karaoke" for a name it does
 *     not list, an `owner/name` id included;
 *   - the subtitle inspector's own Style menu
 *     (packages/actioneditor-editor/editor/InspectorPanel.tsx) lists
 *     CAPTION_ANIMATION_STYLES, the built-ins only.
 *
 * Tests: test/caption-style-registry.test.ts,
 * test/caption-export-draw.test.ts (cases in
 * test/caption-export-draw.cases.ts),
 * test/declarative-caption-animation.test.ts.
 */

import type { Subtitle, CaptionAnimationStyle } from "../types/timeline";
import {
  type CaptionDrawArgs,
  drawBounceCaption,
  drawKaraokeCaption,
  drawTypewriterCaption,
  drawWordByWordCaption,
  drawWordHighlightCaption,
} from "./caption-draw-builtins";
import { CAPTION_ACTIVE_POP } from "./caption-layout";

export type WordSegmentStyle = "normal" | "highlighted" | "hidden" | "active";

export interface WordSegment {
  readonly text: string;
  readonly style: WordSegmentStyle;
  readonly opacity: number;
  readonly scale: number;
  readonly offsetY: number;
  /** Sideways offset in caption pixels, for an animation that moves a word left or right. */
  readonly offsetX?: number;
  readonly color?: string;
}

export interface AnimatedCaptionFrame {
  readonly segments: WordSegment[];
  readonly visible: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function easeOutBounce(t: number): number {
  const n1 = 7.5625;
  const d1 = 2.75;
  if (t < 1 / d1) {
    return n1 * t * t;
  } else if (t < 2 / d1) {
    return n1 * (t -= 1.5 / d1) * t + 0.75;
  } else if (t < 2.5 / d1) {
    return n1 * (t -= 2.25 / d1) * t + 0.9375;
  } else {
    return n1 * (t -= 2.625 / d1) * t + 0.984375;
  }
}

function renderNone(subtitle: Subtitle): AnimatedCaptionFrame {
  return {
    segments: [
      {
        text: subtitle.text,
        style: "normal",
        opacity: 1,
        scale: 1,
        offsetY: 0,
      },
    ],
    visible: true,
  };
}

function renderWordHighlight(
  subtitle: Subtitle,
  currentTime: number,
): AnimatedCaptionFrame {
  if (!subtitle.words || subtitle.words.length === 0) {
    return renderNone(subtitle);
  }

  const highlightColor = subtitle.style?.highlightColor || "#ffff00";
  const upcomingColor = subtitle.style?.upcomingColor;

  const segments: WordSegment[] = subtitle.words.map((word) => {
    const isActive =
      currentTime >= word.startTime && currentTime < word.endTime;
    const isPast = currentTime >= word.endTime;
    const isUpcoming = currentTime < word.startTime;

    let color: string | undefined;
    if (isActive) {
      color = highlightColor;
    } else if (isUpcoming && upcomingColor) {
      color = upcomingColor;
    }

    return {
      text: word.text,
      style: isActive ? "highlighted" : isPast ? "normal" : "normal",
      opacity: 1,
      scale: isActive ? 1.15 : 1,
      offsetY: isActive ? -2 : 0,
      color,
    };
  });

  return { segments, visible: true };
}

function renderWordByWord(
  subtitle: Subtitle,
  currentTime: number,
): AnimatedCaptionFrame {
  if (!subtitle.words || subtitle.words.length === 0) {
    return renderNone(subtitle);
  }

  const activeWord = subtitle.words.find(
    (word) => currentTime >= word.startTime && currentTime < word.endTime,
  );

  if (!activeWord) {
    const lastWord = subtitle.words[subtitle.words.length - 1];
    if (currentTime >= lastWord.endTime) {
      return {
        segments: [
          {
            text: lastWord.text,
            style: "normal",
            opacity: 1,
            scale: 1,
            offsetY: 0,
          },
        ],
        visible: true,
      };
    }
    return { segments: [], visible: false };
  }

  return {
    segments: [
      {
        text: activeWord.text,
        style: "active",
        opacity: 1,
        scale: 1,
        offsetY: 0,
      },
    ],
    visible: true,
  };
}

function renderKaraoke(
  subtitle: Subtitle,
  currentTime: number,
): AnimatedCaptionFrame {
  if (!subtitle.words || subtitle.words.length === 0) {
    return renderNone(subtitle);
  }

  const highlightColor = subtitle.style?.highlightColor || "#ffff00";
  const upcomingColor =
    subtitle.style?.upcomingColor || "rgba(255, 255, 255, 0.5)";

  const segments: WordSegment[] = subtitle.words.map((word) => {
    const wordDuration = word.endTime - word.startTime;
    const elapsed = currentTime - word.startTime;
    const progress = clamp(elapsed / wordDuration, 0, 1);

    const isUpcoming = currentTime < word.startTime;
    const isActive =
      currentTime >= word.startTime && currentTime < word.endTime;
    const isComplete = currentTime >= word.endTime;

    let style: WordSegmentStyle = "normal";
    let color: string | undefined;

    if (isUpcoming) {
      style = "normal";
      color = upcomingColor;
    } else if (isComplete) {
      // Spoken word — revert to base color (no override → renders as base text color)
      style = "normal";
      color = undefined;
    } else if (isActive) {
      style = "active";
      color = highlightColor;
    }

    return {
      text: word.text,
      style,
      opacity: 1,
      scale: isActive ? 1.05 : 1,
      offsetY: 0,
      color,
    };
  });

  return { segments, visible: true };
}

function renderBounce(
  subtitle: Subtitle,
  currentTime: number,
): AnimatedCaptionFrame {
  if (!subtitle.words || subtitle.words.length === 0) {
    return renderNone(subtitle);
  }

  const animationDuration = 0.3;

  const segments: WordSegment[] = subtitle.words.map((word) => {
    const timeSinceStart = currentTime - word.startTime;
    const isVisible = currentTime >= word.startTime;

    if (!isVisible) {
      return {
        text: word.text,
        style: "hidden" as WordSegmentStyle,
        opacity: 0,
        scale: 0,
        offsetY: 20,
      };
    }

    const animProgress = clamp(timeSinceStart / animationDuration, 0, 1);
    const bounceProgress = easeOutBounce(animProgress);

    const isActive =
      currentTime >= word.startTime && currentTime < word.endTime;

    return {
      text: word.text,
      style: isActive ? "active" : "normal",
      opacity: bounceProgress,
      scale: 0.5 + bounceProgress * 0.5,
      offsetY: 20 * (1 - bounceProgress),
    };
  });

  return { segments, visible: true };
}

function renderTypewriter(
  subtitle: Subtitle,
  currentTime: number,
): AnimatedCaptionFrame {
  if (!subtitle.words || subtitle.words.length === 0) {
    return renderNone(subtitle);
  }

  const visibleWords = subtitle.words.filter(
    (word) => currentTime >= word.startTime,
  );

  if (visibleWords.length === 0) {
    return { segments: [], visible: false };
  }

  const segments: WordSegment[] = visibleWords.map((word, index) => {
    const isLast = index === visibleWords.length - 1;
    const timeSinceStart = currentTime - word.startTime;
    const fadeInDuration = 0.1;
    const opacity = isLast ? clamp(timeSinceStart / fadeInDuration, 0, 1) : 1;

    return {
      text: word.text,
      style: "normal",
      opacity,
      scale: 1,
      offsetY: 0,
    };
  });

  return { segments, visible: true };
}

function easeOutBack(t: number): number {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2;
}

function easeOutCubic(t: number): number {
  return 1 - (1 - t) ** 3;
}

/** How long the word being spoken takes to pop, fade or slide in, in seconds. */
const WORD_ENTRANCE_SECONDS = 0.25;

/** The caption's font size in caption pixels, as the renderers read it. */
function captionFontSize(subtitle: Subtitle): number {
  return subtitle.captionStyle?.font?.size || subtitle.style?.fontSize || 24;
}

/**
 * Pop: every word is on screen, and the word being spoken springs up to
 * CAPTION_ACTIVE_POP (a little past it, then back) in the active colour.
 */
function renderPop(subtitle: Subtitle, currentTime: number): AnimatedCaptionFrame {
  if (!subtitle.words || subtitle.words.length === 0) {
    return renderNone(subtitle);
  }

  const segments: WordSegment[] = subtitle.words.map((word) => {
    const isActive = currentTime >= word.startTime && currentTime < word.endTime;
    if (!isActive) {
      return { text: word.text, style: "normal", opacity: 1, scale: 1, offsetY: 0 };
    }
    const spring = Math.min(0.18, Math.max(0.001, word.endTime - word.startTime));
    const progress = clamp((currentTime - word.startTime) / spring, 0, 1);
    return {
      text: word.text,
      style: "active",
      opacity: 1,
      scale: 1 + (CAPTION_ACTIVE_POP - 1) * easeOutBack(progress),
      offsetY: 0,
    };
  });

  return { segments, visible: true };
}

/**
 * Fade: a word is not there until it is spoken, then fades in and stays. The
 * word being spoken is in the active colour.
 */
function renderFade(subtitle: Subtitle, currentTime: number): AnimatedCaptionFrame {
  if (!subtitle.words || subtitle.words.length === 0) {
    return renderNone(subtitle);
  }

  const segments: WordSegment[] = subtitle.words.map((word) => {
    if (currentTime < word.startTime) {
      return { text: word.text, style: "hidden", opacity: 0, scale: 1, offsetY: 0 };
    }
    const isActive = currentTime < word.endTime;
    return {
      text: word.text,
      style: isActive ? "active" : "normal",
      opacity: clamp((currentTime - word.startTime) / WORD_ENTRANCE_SECONDS, 0, 1),
      scale: 1,
      offsetY: 0,
    };
  });

  return { segments, visible: true };
}

/**
 * Slide: like fade, and the word also travels into its place from half a
 * font size away. `captionStyle.animation.direction` is the way it moves:
 * "up" (the default) rises from below, "down" drops from above, "left" comes
 * in from the right and "right" from the left.
 */
function renderSlide(subtitle: Subtitle, currentTime: number): AnimatedCaptionFrame {
  if (!subtitle.words || subtitle.words.length === 0) {
    return renderNone(subtitle);
  }

  const direction = subtitle.captionStyle?.animation?.direction || "up";
  const distance = captionFontSize(subtitle) * 0.5;

  const segments: WordSegment[] = subtitle.words.map((word) => {
    if (currentTime < word.startTime) {
      return { text: word.text, style: "hidden", opacity: 0, scale: 1, offsetY: 0 };
    }
    const isActive = currentTime < word.endTime;
    const progress = easeOutCubic(clamp((currentTime - word.startTime) / WORD_ENTRANCE_SECONDS, 0, 1));
    const left = distance * (1 - progress);
    const sideways = direction === "left" ? left : direction === "right" ? -left : 0;
    return {
      text: word.text,
      style: isActive ? "active" : "normal",
      opacity: progress,
      scale: 1,
      offsetY: direction === "down" ? -left : direction === "up" ? left : 0,
      ...(sideways !== 0 ? { offsetX: sideways } : {}),
    };
  });

  return { segments, visible: true };
}

// ─── The animation registry ──────────────────────────────────────────────────

/**
 * One caption animation: what `renderAnimatedCaption` draws for a subtitle
 * whose `animationStyle` is `id`. `render` is only called while the playhead is
 * inside the subtitle. It is CODE, unlike a caption look, so it exists only in
 * the bundles that registered it.
 */
export interface CaptionAnimation {
  /** Built-ins have a bare id; anything else is `owner/name`. */
  readonly id: string;
  readonly label: string;
  readonly render: (subtitle: Subtitle, currentTime: number) => AnimatedCaptionFrame;
  /**
   * BUILT-INS ONLY: the export's own drawing of this animation, where it has
   * one (the five the export's old `switch` had a case for; see
   * caption-draw-builtins.ts). Without it, which is every newer built-in and
   * every registered animation, the export draws the frame `render` returns
   * with `drawCaptionFrame`, the drawing the preview uses, so the two agree.
   * A registered animation may not bring one.
   */
  readonly draw?: (ctx: Parameters<typeof drawKaraokeCaption>[0], args: CaptionDrawArgs) => void;
}

const ANIMATION_ID = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

/**
 * The built-in animations, in the order CAPTION_ANIMATION_STYLES lists them:
 * the six there have always been, then pop, fade and slide, which the caption
 * looks and the pipeline's settings offered by name (they are ShotStack's
 * rich-caption styles) before anything here could draw them.
 */
const BUILTIN_CAPTION_ANIMATIONS: readonly CaptionAnimation[] = [
  { id: "none", label: "Static", render: renderNone },
  {
    id: "word-highlight",
    label: "Word Highlight",
    render: renderWordHighlight,
    draw: (ctx, a) =>
      drawWordHighlightCaption(
        ctx, a.words, a.activeWordIdx, a.time,
        a.fontSize, a.fontFamily, a.color, a.highlightColor, a.upcomingColor,
        a.backgroundColor, a.canvasWidth, a.canvasHeight, a.position, a.renderScale,
        a.wordsPerLine, a.linesToShow,
      ),
  },
  {
    id: "word-by-word",
    label: "Word by Word",
    render: renderWordByWord,
    draw: (ctx, a) =>
      drawWordByWordCaption(
        ctx, a.words, a.activeWordIdx, a.time,
        a.fontSize, a.fontFamily, a.color, a.backgroundColor,
        a.canvasWidth, a.canvasHeight, a.position, a.renderScale,
      ),
  },
  {
    id: "karaoke",
    label: "Karaoke",
    render: renderKaraoke,
    draw: (ctx, a) =>
      drawKaraokeCaption(
        ctx, a.words, a.activeWordIdx, a.time,
        a.fontSize, a.fontFamily, a.fontWeight, a.color, a.fontOpacity,
        a.highlightColor, a.upcomingColor,
        a.backgroundColor, a.bgPadding, a.bgRadius, a.bgOpacity, a.hAlign,
        a.canvasWidth, a.canvasHeight, a.position,
        a.wordsPerLine, a.linesToShow, a.cs,
      ),
  },
  {
    id: "bounce",
    label: "Bounce",
    render: renderBounce,
    draw: (ctx, a) =>
      drawBounceCaption(
        ctx, a.words, a.activeWordIdx, a.time,
        a.fontSize, a.fontFamily, a.color, a.highlightColor,
        a.backgroundColor, a.canvasWidth, a.canvasHeight, a.position, a.renderScale,
      ),
  },
  {
    id: "typewriter",
    label: "Typewriter",
    render: renderTypewriter,
    draw: (ctx, a) =>
      drawTypewriterCaption(
        ctx, a.words, a.time,
        a.fontSize, a.fontFamily, a.color, a.backgroundColor,
        a.canvasWidth, a.canvasHeight, a.position, a.renderScale,
      ),
  },
  { id: "pop", label: "Pop", render: renderPop },
  { id: "fade", label: "Fade", render: renderFade },
  { id: "slide", label: "Slide", render: renderSlide },
];

/**
 * Names a caption animation also goes by. `captionStyle.animation.style` holds
 * ShotStack's rich-caption style names (it is sent to ShotStack as it is), and
 * all but one of them are also the id of the animation here that draws it:
 * ShotStack's "highlight" is "word-highlight".
 */
const CAPTION_ANIMATION_ALIASES: Readonly<Record<string, string>> = {
  highlight: "word-highlight",
};

const animations = new Map<string, CaptionAnimation>(
  BUILTIN_CAPTION_ANIMATIONS.map((a) => [a.id, a]),
);
const builtinAnimationIds = new Set(BUILTIN_CAPTION_ANIMATIONS.map((a) => a.id));
const animationListeners = new Set<() => void>();

/** `owner/name`: the form every animation that is not built in must have. */
export function isCaptionAnimationId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 80 && ANIMATION_ID.test(value);
}

export function isBuiltinCaptionAnimation(id: string): boolean {
  return builtinAnimationIds.has(id);
}

/**
 * Add an animation. Registering the same object again is a no-op (every bundle
 * path calls the registration); a different object under a taken id is refused.
 */
export function registerCaptionAnimation(animation: CaptionAnimation): void {
  if (!isCaptionAnimationId(animation.id))
    throw new Error(`Caption animation id "${animation.id}" must look like owner/name.`);
  if (typeof animation.label !== "string" || !animation.label.trim())
    throw new Error(`Caption animation "${animation.id}" needs a label.`);
  if (typeof animation.render !== "function")
    throw new Error(`Caption animation "${animation.id}" needs a render function.`);
  if (animation.draw !== undefined)
    throw new Error(
      `Caption animation "${animation.id}" may not bring a draw function: a registered animation is drawn from the frames it renders, in the preview and the export alike.`,
    );
  const existing = animations.get(animation.id);
  if (existing === animation) return;
  if (existing) throw new Error(`Caption animation "${animation.id}" is already registered.`);
  animations.set(animation.id, animation);
  for (const fn of animationListeners) fn();
}

/** Take a registered animation away. A built-in one cannot be removed. */
export function unregisterCaptionAnimation(id: string): boolean {
  if (builtinAnimationIds.has(id)) return false;
  const gone = animations.delete(id);
  if (gone) for (const fn of animationListeners) fn();
  return gone;
}

/**
 * The id of the animation a name stands for: the name itself when an
 * animation is registered under it, else the animation it is another name of
 * ("highlight" is "word-highlight"). Undefined for a name nothing here draws
 * (a plugin's animation with the plugin not loaded, a misspelling).
 *
 * This is how a `captionStyle.animation.style` becomes a subtitle's
 * `animationStyle`: every writer of the two goes through here so they agree.
 */
export function captionAnimationIdFor(name: string | undefined | null): string | undefined {
  if (!name) return undefined;
  if (animations.has(name)) return name;
  const alias = CAPTION_ANIMATION_ALIASES[name.trim().toLowerCase()];
  if (alias && animations.has(alias)) return alias;
  const lower = name.trim().toLowerCase();
  return animations.has(lower) ? lower : undefined;
}

/**
 * The other direction: the name `captionStyle.animation.style` holds for an
 * animation id (ShotStack's name where it has another one, else the id).
 */
export function captionAnimationStyleName(id: string): string {
  for (const [name, target] of Object.entries(CAPTION_ANIMATION_ALIASES)) {
    if (target === id) return name;
  }
  return id;
}

/** An animation by id, or by another name it goes by (see captionAnimationIdFor). */
export function getCaptionAnimation(id: string): CaptionAnimation | undefined {
  const resolved = captionAnimationIdFor(id);
  return resolved ? animations.get(resolved) : undefined;
}

/** Built-in animations first, then the registered ones in the order they came. */
export function listCaptionAnimations(): CaptionAnimation[] {
  return [...animations.values()];
}

/** Called after an animation is added or removed. Returns the unsubscribe. */
export function onCaptionAnimationsChanged(fn: () => void): () => void {
  animationListeners.add(fn);
  return () => animationListeners.delete(fn);
}

export function renderAnimatedCaption(
  subtitle: Subtitle,
  currentTime: number,
): AnimatedCaptionFrame {
  if (currentTime < subtitle.startTime || currentTime > subtitle.endTime) {
    return { segments: [], visible: false };
  }

  // An id nothing is registered under (an animation whose plugin is not in
  // this bundle, a misspelling) draws as static text, as the old switch's
  // default did. Another name of an animation ("highlight") draws as it.
  const animation = getCaptionAnimation(subtitle.animationStyle || "none");
  return animation ? animation.render(subtitle, currentTime) : renderNone(subtitle);
}

/**
 * The label of an animation. Typed for the built-in ids; a registered id
 * (passed as a string) gets its label too, and an unknown one undefined, as
 * before.
 */
export function getAnimationStyleDisplayName(
  style: CaptionAnimationStyle,
): string {
  return getCaptionAnimation(style)?.label as string;
}

export const CAPTION_ANIMATION_STYLES: CaptionAnimationStyle[] =
  BUILTIN_CAPTION_ANIMATIONS.map((a) => a.id as CaptionAnimationStyle);
