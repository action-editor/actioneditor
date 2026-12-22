/**
 * PLUGGABLE SEAM: cross-clip transitions (index: docs/PLUGGABLE-SEAMS.md)
 *
 * The cross-clip transition registry: what can blend the outgoing clip into
 * the incoming one over a cut. Modelled on the clip-kind registry
 * (`plugins/registry.ts`).
 *
 * One per page. `TransitionEngine` looks a transition's `type` up here for
 * every frame, and it is the only thing that draws a transition: the preview
 * (through the editor's transition bridge) and the export (through
 * `VideoEngine`) both go through it, so a registered transition appears in
 * both. There is one render path, Canvas 2D on an `OffscreenCanvas`; the
 * engine has no WebGL or WebGPU path for transitions, so a descriptor carries
 * one `render`. A render that happens somewhere this page's registry is not
 * (a box, a server) sees only what was registered there.
 *
 * The built-ins (`transition-builtins.ts`) are registered when this module
 * loads and cannot be removed. Their ids are bare words (`crossfade`); every
 * other id is `owner/name`.
 *
 * What plugs in: a `TransitionDescriptor` (a label, a category, a default
 * duration, optional settings, one `render`), or a `TransitionSpec`
 * (declarative-transition.ts): the same thing as JSON, with no code in it.
 * `registerTransitionSpec` checks a spec, compiles it into a `render` and
 * registers that here, so the engine, the picker and the export treat it like
 * any other registered transition. Today only built-in code calls
 * `registerTransition`: nothing outside test/ does. The spec is the path of
 * plugin.json (`contributes.transitions`: a name, a label, a spec), where a
 * plugin's own code never runs per frame. The plugin broker registers each
 * one as `plugin-<plugin id, dots as dashes>/<name>` while its plugin is
 * switched on and holds `editor.presets`, and takes it out when it is not
 * (packages/actioneditor-editor/services/plugins/contributions.ts).
 *
 * To add a built-in: add its id to `TransitionType` (types/effects.ts) and its
 * descriptor to `BUILT_IN_TRANSITIONS` (transition-builtins.ts), at the place
 * the picker should show it.
 * To add any other: call `registerTransition` in every bundle that draws
 * frames, with an `owner/name` id (lower case, digits, hyphens, at most 80
 * characters), a `render` function, a default duration above 0 and no setting
 * key twice. Its settings are its `params` (the inspector draws them) and
 * `defaults()`.
 * To add one as data: write a `TransitionSpec` and pass it to
 * `registerTransitionSpec(id, label, spec)`, which returns the unregister. A
 * spec is layers drawn in order (the outgoing frame, the incoming frame, a
 * flat colour), each with keyframed opacity, shift, scale and a clip (behind
 * a straight or a diagonal edge, hard or feathered) over progress 0 to 1, and
 * one of the engine's easing names. It may declare up to 8 settings (number,
 * choice, boolean, colour) and use their values in place of its literals;
 * they become the descriptor's `params` and `defaults()`, so the inspector
 * draws them and a transition stores the user's values in its own `params`.
 *
 * Keep in step when the built-in list changes:
 *   - `TransitionType` in types/effects.ts;
 *   - the `type` enum and description of `editor_set_transition` in
 *     lib/mcp/tools/editor/motion.ts. A registered id needs no change there:
 *     the schema lets any `owner/name` through, and `requireCrossClipTransition`
 *     in packages/actioneditor-editor/services/mcp-editor-ops/properties.ts checks it
 *     against this registry;
 *   - packages/actioneditor-editor/bridges/transition-bridge.ts:
 *     BUILT_IN_WITH_PARAMS, BUILT_IN_WITH_DIRECTION;
 *   - packages/actioneditor-editor/editor/inspector/TransitionInspector.tsx:
 *     the card's CSS stand-in (`getTransitionStyle`) and `renderTypeParams`;
 *   - `inspectorSections.transitionInspector.types.<id>` in lib/i18n/messages;
 *   - test/fixtures/transition-engine-draw-calls.json, the recording the
 *     built-ins are compared with.
 * Keep in step when `TransitionEngine.applyEasing` gains or changes a curve:
 * `EASINGS` in declarative-transition.ts, which repeats them for a spec's
 * `easing`.
 * A spec asks for what the built-ins already do on the 2D context
 * (`drawImage`, `fillRect`, `globalAlpha`, a `clip` rectangle or the diagonal
 * wipe's path, `translate`, `scale`), plus a feathered clip edge, which it
 * draws with a gradient mask on a scratch canvas. A built-in that draws some
 * new way does not widen the spec by itself: add the field to
 * `TransitionSpec`, its parser and its compiler.
 * Keep in step when `diagonalWipeClip` (transition-builtins.ts) changes:
 * `clipTo` and `featherLine` in declarative-transition.ts, which repeat its
 * geometry for the four corners.
 *
 * Do not: add a `case` or an `if (type === ...)` to `TransitionEngine` or to a
 * caller for a new transition. What it draws goes in its `render`, what it
 * can be set to in its `params`; the engine and the picker read those.
 *
 * Not pluggable yet:
 *   - the built-ins carry no `params`: their settings are drawn by the
 *     inspector's own switch and described by the bridge's two sets;
 *   - the picker's hover card shows a registered transition as a crossfade;
 *   - `render` is code, so a registered transition draws only where it was
 *     registered; anywhere else the cut draws as a crossfade. A spec is data
 *     and could travel with a project, but nothing carries it yet: it too
 *     draws only where `registerTransitionSpec` was called;
 *   - a spec cannot say everything a `render` can: no blur or other filter,
 *     no blend mode, no rotation, no clip other than a rectangle or a
 *     45-degree diagonal, no setting that moves a keyframe's time or a `show`
 *     window, and nothing that reads the frames' pixels.
 *
 * Tests: test/transition-registry.test.ts (cases in
 * test/transition-registry.cases.ts), test/cross-clip-transitions.test.ts,
 * test/declarative-transition.test.ts (specs against the built-ins' calls).
 */

import type { TransitionType } from "../types/effects";
import type { PluginTransitionId, TransitionId } from "../types/transitions";
import type { ClipKindField } from "../plugins/types";
import { BUILT_IN_TRANSITIONS } from "./transition-builtins";

export type { PluginTransitionId, TransitionId } from "../types/transitions";

export type TransitionCategory = "basic" | "motion" | "blur" | "creative";

/** What `render` is given for one frame. */
export interface TransitionRenderContext {
  /**
   * The engine's canvas, cleared. Draw the blended frame on it, `width` by
   * `height`. For a transition that is not built in the engine saves the
   * context's state before the call and restores it after.
   */
  readonly ctx: OffscreenCanvasRenderingContext2D;
  /** The outgoing clip's frame, already placed in the frame (fit, transform, effects). */
  readonly from: ImageBitmap;
  /** The incoming clip's frame, likewise. */
  readonly to: ImageBitmap;
  /** 0 at the start of the transition, 1 at its end, clamped, after the `curve` param's easing. */
  readonly progress: number;
  readonly width: number;
  readonly height: number;
  /** The transition's stored `params`, as saved: unchecked. */
  readonly params: Readonly<Record<string, unknown>>;
}

export interface TransitionDescriptor {
  /** `owner/name` (lower case, digits, hyphens), at most 80 characters. Bare ids are the built-ins'. */
  readonly id: string;
  /** Name in the picker. */
  readonly label: string;
  /** One line under the name in the picker. */
  readonly description?: string;
  readonly category: TransitionCategory;
  /** Seconds a new transition of this type runs for, before the cut's clips limit it. */
  readonly defaultDuration: number;
  /** Settings the inspector offers, in order. Each `key` is a key of the transition's `params`. */
  readonly params?: ReadonlyArray<ClipKindField>;
  /** `params` for a new transition. A new object on every call. */
  defaults?(): Record<string, unknown>;
  /**
   * Draw one frame. May return a promise, which the engine awaits before it
   * reads the canvas. If it throws, the engine draws a crossfade for that
   * frame instead.
   */
  render(rc: TransitionRenderContext): void | Promise<void>;
}

/**
 * A descriptor the registry holds. Its id is a built-in's or has passed
 * `isPluginTransitionId`, so it can be stored as a transition's `type` as it is.
 */
export type RegisteredTransition = TransitionDescriptor & { readonly id: TransitionId };

const PLUGIN_ID = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

const transitions = new Map<string, RegisteredTransition>();
const builtInIds = new Set<string>();
const listeners = new Set<() => void>();

for (const descriptor of BUILT_IN_TRANSITIONS) {
  transitions.set(descriptor.id, descriptor);
  builtInIds.add(descriptor.id);
}

/** True for an id a plugin may register: `owner/name`. */
export function isPluginTransitionId(value: unknown): value is PluginTransitionId {
  return typeof value === "string" && value.length <= 80 && PLUGIN_ID.test(value);
}

export function isBuiltInTransition(id: string): id is TransitionType {
  return builtInIds.has(id);
}

/**
 * True for an id that is registered on this page right now: a built-in, or a
 * plugin's transition that has loaded. What a caller that takes an id from
 * outside (the AI editing tools) checks before storing it.
 */
export function isRegisteredTransition(id: unknown): id is TransitionId {
  return typeof id === "string" && transitions.has(id);
}

function hasPluginId(descriptor: TransitionDescriptor): descriptor is RegisteredTransition {
  return isPluginTransitionId(descriptor.id);
}

/**
 * Add a transition. Registering the same object again is a no-op; a different
 * object under a taken id, a built-in's included, is refused.
 */
export function registerTransition(descriptor: TransitionDescriptor): void {
  const existing = transitions.get(descriptor.id);
  if (existing === descriptor) return;
  if (existing) throw new Error(`Transition "${descriptor.id}" is already registered.`);
  if (!hasPluginId(descriptor))
    throw new Error(`Transition id "${descriptor.id}" must look like owner/name.`);
  if (typeof descriptor.render !== "function")
    throw new Error(`Transition "${descriptor.id}" needs a render function.`);
  if (!Number.isFinite(descriptor.defaultDuration) || descriptor.defaultDuration <= 0)
    throw new Error(`Transition "${descriptor.id}" needs a default duration above 0 seconds.`);
  const seen = new Set<string>();
  for (const field of descriptor.params ?? []) {
    if (seen.has(field.key))
      throw new Error(`Transition "${descriptor.id}" lists the setting "${field.key}" twice.`);
    seen.add(field.key);
  }
  transitions.set(descriptor.id, descriptor);
  for (const fn of listeners) fn();
}

/**
 * Remove a transition, for tests and for a plugin that is switched off. A
 * built-in stays, and false is returned. Transitions already on a timeline
 * keep their `type` and draw as a crossfade until it is registered again.
 */
export function unregisterTransition(id: string): boolean {
  if (builtInIds.has(id)) return false;
  const gone = transitions.delete(id);
  if (gone) for (const fn of listeners) fn();
  return gone;
}

export function getTransition(id: string): RegisteredTransition | undefined {
  return transitions.get(id);
}

/** Every transition: the built-ins in their fixed order, then the others in the order they were registered. */
export function listTransitions(): RegisteredTransition[] {
  return [...transitions.values()];
}

/** Called after a transition is added or removed. Returns the unsubscribe. */
export function onTransitionsChanged(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** The ids in a list that are not registered here, each once. */
export function missingTransitions(ids: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const id of ids) if (!transitions.has(id)) out.add(id);
  return [...out];
}

/** `params` for a new transition of this type; empty when the type is not registered. */
export function defaultTransitionParams(id: string): Record<string, unknown> {
  return transitions.get(id)?.defaults?.() ?? {};
}
