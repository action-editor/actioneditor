/**
 * effect-chain.ts — Pure operations on a clip's effect list.
 *
 * These exist as standalone functions because the effect chain is stored twice:
 * the `EffectsBridge` keeps a runtime copy that the preview reads, and
 * `clip.effects` is the persisted copy that the export path reads. Any mutation
 * has to be applied to both, and for a while two of them weren't — toggling an
 * effect off hid it from the preview while the exported video still had it, and
 * reordering the chain changed the preview but not the render. Effects don't
 * commute, so "same effects, different order" is a different picture.
 *
 * Keeping the logic pure means the ordering and enable semantics can be asserted
 * without standing up a store, a bridge and a WebGL context.
 */

/** The minimum an effect needs for chain ordering; matches timeline `Effect`. */
export interface ChainEffect {
  readonly id: string;
  readonly enabled: boolean;
}

/**
 * Reorder `effects` to match `effectIds`.
 *
 * Ids in `effectIds` come first, in the order given. Effects the caller didn't
 * mention keep their relative order and are appended — a partial list must never
 * silently drop effects out of the chain, which would delete them from the render
 * rather than reordering them. Unknown ids are ignored.
 */
export function reorderEffectChain<T extends ChainEffect>(
  effects: readonly T[],
  effectIds: readonly string[],
): T[] {
  const byId = new Map(effects.map((e) => [e.id, e]));
  const ordered: T[] = [];
  const taken = new Set<string>();

  for (const id of effectIds) {
    const effect = byId.get(id);
    // Guard against a duplicated id reinserting the same effect twice.
    if (!effect || taken.has(id)) continue;
    ordered.push(effect);
    taken.add(id);
  }

  for (const effect of effects) {
    if (!taken.has(effect.id)) ordered.push(effect);
  }

  return ordered;
}

/**
 * Return `effects` with one entry's `enabled` flag set.
 *
 * Returns a new array whenever the id matches, so callers can rely on identity
 * change to trigger a re-render.
 */
export function setEffectEnabled<T extends ChainEffect>(
  effects: readonly T[],
  effectId: string,
  enabled: boolean,
): T[] {
  return effects.map((e) => (e.id === effectId ? { ...e, enabled } : e));
}
