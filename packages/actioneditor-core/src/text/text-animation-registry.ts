/**
 * PLUGGABLE SEAM: text animations (index: docs/PLUGGABLE-SEAMS.md)
 *
 * The text-animation registry: the one list of animations a text clip's
 * `animation.preset` can name. The built-ins are in it from the first call;
 * a plugin adds its own with `registerTextAnimation` under an `owner/name`
 * id, which can never be a built-in's (those have no slash).
 *
 * Modelled on the clip-kind registry (`plugins/registry.ts`). An id that is
 * not registered draws as no animation, never an error, so a project that
 * names a plugin's animation still opens where the plugin is not installed.
 *
 * What plugs in, one of two:
 *   - a `TextAnimationDefinition` (id, label, optional defaults, `apply`:
 *     one unit's state at a progress). It is code. Outside test/ only this
 *     package calls `registerTextAnimation`.
 *   - a `TextAnimationSpec` (declarative-text-animation.ts): the same thing
 *     as JSON, keyframed tracks for an in and an out phase. The host checks
 *     it and makes the `apply` itself (`registerTextAnimationSpec`), so no
 *     code of the plugin runs per frame. This is the form a plugin.json's
 *     `contributes.textAnimations` takes. The plugin broker registers each
 *     one as `plugin-<plugin id, dots as dashes>/<name>` while its plugin is
 *     switched on and holds `editor.presets`, and takes it out when it is
 *     not (packages/actioneditor-editor/services/plugins/contributions.ts).
 *
 * To add a built-in: add its id to `TextAnimationPreset` (types.ts), its
 * function to ANIMATION_MAP and its description to TEXT_ANIMATION_PRESETS
 * (both in text-animation-presets.ts). BUILT_IN_TEXT_ANIMATIONS, which seeds
 * this registry, is made from those two.
 * To add any other: call `registerTextAnimation` in every bundle that draws
 * frames, with an `owner/name` id (at most 80 characters), a label and a pure
 * `apply`; or `registerTextAnimationSpec` with the id, the label and a spec,
 * which returns the function that takes it out again. A plugin's id is
 * `plugin-<plugin id, dots as dashes>/<name>`.
 *
 * Keep in step when the built-in list changes:
 *   - `TextAnimationPreset` in types.ts;
 *   - `TextAnimationEngine` in text-animation.ts: `applyPreset` and
 *     `getDefaultParams` still have a case per built-in. A registered
 *     animation skips both: `applyRegistered` draws it and its `defaults`
 *     are read in `createAnimationPreset`;
 *   - TEXT_ANIMATION_NAMES in lib/mcp/tools/editor/shared.ts (the names the AI
 *     editing tools' schemas list) and the preset names in those tools'
 *     descriptions. A registered id needs no change there: the schemas let
 *     any `owner/name` through, and `requireTextAnimation` in
 *     packages/actioneditor-editor/services/mcp-registered-ids.ts checks it
 *     against this registry when the call runs;
 *   - the per-preset settings blocks in
 *     packages/actioneditor-editor/editor/inspector/TextAnimationSection.tsx
 *     (a registered animation needs none: its `settings` name the generic
 *     controls it is given, inspector/text-animation-settings.ts);
 *   - `inspectorSections.textAnimationSection.presets.<id in camelCase>`
 *     in lib/i18n/messages.
 * Keep in step when `UnitAnimationState` or the easing names change: the
 * tracks a spec may have (TRACK_RANGES in declarative-text-animation.ts) and
 * the notes there on what a spec cannot say.
 * `TextAnimationPreset` in animation/animation-schema.ts is another union
 * with other names; it is not this list.
 *
 * Do not: add a case for a registered id to `TextAnimationEngine`, or keep a
 * second menu list. The inspector's menu is `listTextAnimations()` without
 * the `hidden` ones; what a new animation needs goes in its definition.
 *
 * Not pluggable yet:
 *   - a registered animation's settings in the inspector are the generic
 *     ones only (in and out duration, and what `settings` names: unit,
 *     stagger, easing). It cannot describe a control of its own, and a
 *     built-in's block is still written per built-in;
 *   - `apply` is code, so a registered animation draws only in the bundles
 *     that registered it. A spec is data, but it too has to be registered in
 *     each of them;
 *   - a spec has an in and an out phase and nothing in between: `apply` is
 *     given no time while the text is held, so a spec cannot wave, shake or
 *     cycle colours as those built-ins do. declarative-text-animation.ts
 *     lists the rest.
 *
 * Tests: test/text-animation-registry.test.ts,
 * test/declarative-text-animation.test.ts.
 */

import {
  BUILT_IN_TEXT_ANIMATIONS,
  DEFAULT_UNIT_ANIMATION_STATE,
  type TextAnimationContext,
  type UnitAnimationState,
} from "./text-animation-presets";
import type { TextAnimationParams, TextAnimationPreset } from "./types";

export type TextAnimationCategory = "entrance" | "emphasis" | "exit" | "continuous";

/** What a clip gets when the animation is first picked. */
export interface TextAnimationDefaults {
  readonly params?: Partial<TextAnimationParams>;
  readonly unit?: "character" | "word" | "line";
  /** Seconds between one unit and the next. */
  readonly stagger?: number;
  readonly inDuration?: number;
  readonly outDuration?: number;
}

/**
 * A generic control the inspector can show for a registered animation, on
 * top of the in and out durations every animation has:
 *   - "unit": what is animated on its own (the clip's `animation.unit`);
 *   - "stagger": seconds from one unit to the next (`animation.stagger`);
 *   - "easing": the clip's `animation.params.easing`.
 * Name only what `apply` reads.
 */
export type TextAnimationSetting = "unit" | "stagger" | "easing";

export const TEXT_ANIMATION_SETTINGS: readonly TextAnimationSetting[] = ["unit", "stagger", "easing"];

export interface TextAnimationDefinition {
  /** A built-in's name, or `owner/name` for anything else. */
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly category?: TextAnimationCategory;
  readonly defaults?: TextAnimationDefaults;
  /** Registered and drawn, but left out of the editor's menu. */
  readonly hidden?: boolean;
  /**
   * The generic controls the inspector shows for a registered animation.
   * Absent: unit and stagger. Empty: the durations only. A built-in has its
   * own settings block and does not read this.
   */
  readonly settings?: readonly TextAnimationSetting[];
  /**
   * The state of one unit (a character, word or line) at `ctx.progress`:
   * 0 to 1 through the in phase (`isIn`) or the out phase, 1 while held.
   * Must be pure: the same context gives the same state.
   */
  readonly apply: (ctx: TextAnimationContext) => UnitAnimationState;
}

const ANIMATION_ID = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

const animations = new Map<string, TextAnimationDefinition>();
const builtInIds = new Set<string>();
const listeners = new Set<() => void>();
let seeded = false;
let snapshot: TextAnimationDefinition[] | null = null;

/**
 * The built-ins go in on first use, not at import: this file and
 * `text-animation-presets.ts` import each other, and a bundler may drop an
 * import that is only there for its side effect.
 */
function seed(): void {
  if (seeded) return;
  seeded = true;
  for (const def of BUILT_IN_TEXT_ANIMATIONS) {
    animations.set(def.id, def);
    builtInIds.add(def.id);
  }
}

function changed(): void {
  snapshot = null;
  for (const fn of listeners) fn();
}

/** Whether `value` is an id a plugin's animation may take (`owner/name`). */
export function isTextAnimationId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 80 && ANIMATION_ID.test(value);
}

export function isBuiltInTextAnimation(id: string): id is TextAnimationPreset {
  seed();
  return builtInIds.has(id);
}

/**
 * Add an animation. Registering the same object again is a no-op; a
 * different object under a taken id is refused, and so is an id that is not
 * `owner/name`.
 */
export function registerTextAnimation(def: TextAnimationDefinition): void {
  seed();
  const existing = animations.get(def.id);
  if (existing === def) return;
  if (existing) throw new Error(`Text animation "${def.id}" is already registered.`);
  if (!isTextAnimationId(def.id)) throw new Error(`Text animation id "${def.id}" must look like owner/name.`);
  if (typeof def.apply !== "function") throw new Error(`Text animation "${def.id}" needs an apply function.`);
  if (typeof def.label !== "string" || !def.label.trim()) throw new Error(`Text animation "${def.id}" needs a label.`);
  animations.set(def.id, def);
  changed();
}

/** For tests, and for a plugin that is switched off. A built-in stays. */
export function unregisterTextAnimation(id: string): boolean {
  seed();
  if (builtInIds.has(id)) return false;
  const gone = animations.delete(id);
  if (gone) changed();
  return gone;
}

export function getTextAnimation(id: string): TextAnimationDefinition | undefined {
  seed();
  return animations.get(id);
}

/**
 * Every animation: the built-ins in their fixed order, then the others in
 * the order they were registered. The same array until the list changes.
 */
export function listTextAnimations(): TextAnimationDefinition[] {
  seed();
  if (!snapshot) snapshot = [...animations.values()];
  return snapshot;
}

/** Called after an animation is added or removed. Returns the unsubscribe. */
export function onTextAnimationsChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** The ids of a set that are not registered here, each once. */
export function missingTextAnimations(ids: Iterable<string | null | undefined>): string[] {
  seed();
  const out = new Set<string>();
  for (const id of ids) if (id && !animations.has(id)) out.add(id);
  return [...out];
}

/**
 * One unit's state under the animation its context names. An id that is not
 * registered, or an animation that throws or returns nothing, is no
 * animation.
 */
export function applyTextAnimation(ctx: TextAnimationContext): UnitAnimationState {
  const def = getTextAnimation(ctx.animation.preset);
  if (!def) return DEFAULT_UNIT_ANIMATION_STATE;
  if (builtInIds.has(def.id)) return def.apply(ctx);
  try {
    const state = def.apply(ctx);
    return state && typeof state === "object" ? { ...DEFAULT_UNIT_ANIMATION_STATE, ...state } : DEFAULT_UNIT_ANIMATION_STATE;
  } catch {
    return DEFAULT_UNIT_ANIMATION_STATE;
  }
}
