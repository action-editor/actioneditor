/**
 * Make the effects bridge hold a clip's saved chain before the chain is edited.
 *
 * The bridge keeps its own copy of each chain (what preview draws), and
 * `clip.effects` is what export renders and what a save writes. Nothing loads a
 * template's saved chains into the bridge: a reopened template, a woken session
 * (whose clips have new ids) or any clip whose effects came from the
 * `openreelClip` marker has its chain on the clip and none in the bridge.
 *
 * `editor_set_effects` replaced a chain by removing what the bridge listed — for
 * such a clip, nothing — and `addVideoEffect` appends to `clip.effects`, so the
 * saved chain held the old entries followed by the new ones. Adopting the clip's
 * chain first gives the removal every entry to remove.
 */

export interface EffectLike {
	id: string;
	type: string;
	enabled: boolean;
	params: Record<string, unknown>;
}

export interface ChainBridge {
	getEffects(clipId: string): ReadonlyArray<{ id: string }>;
	replaceEffects(clipId: string, effects: readonly EffectLike[]): void;
}

/**
 * Load `clipEffects` into the bridge when the bridge's chain for the clip is not
 * the same ids in the same order. Returns true when it had to.
 */
export function adoptClipEffectChain(
	bridge: ChainBridge,
	clipId: string,
	clipEffects: readonly EffectLike[] | undefined,
): boolean {
	const want = (clipEffects ?? []).map((e) => e.id);
	const have = bridge.getEffects(clipId).map((e) => e.id);
	if (want.length === have.length && want.every((id, i) => id === have[i])) {
		return false;
	}
	bridge.replaceEffects(clipId, clipEffects ?? []);
	return true;
}
