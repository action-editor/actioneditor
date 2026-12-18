/**
 * The id a cross-clip transition is stored under: `Transition.type` in
 * `./timeline`, and `transitionType` in the `transition/*` actions.
 *
 * The transitions themselves are in `video/transition-registry.ts` (the
 * built-ins in `video/transition-builtins.ts`); the picker lists that
 * registry. Add a transition there. These two types live here, apart from the
 * registry, so the timeline and action types can name them without importing
 * the registry's code.
 */

import type { TransitionType } from "./effects";

/** The id of a transition that is not built in: `owner/name`. */
export type PluginTransitionId = `${string}/${string}`;

/**
 * What a transition's `type` may hold: a built-in, or a registered id.
 * `TransitionType` stays the closed union of built-ins, so a `switch` over it
 * is still exhaustive; code that must accept a plugin's transition takes this.
 */
export type TransitionId = TransitionType | PluginTransitionId;
