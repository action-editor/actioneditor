/**
 * Keyframes of a text, SVG or shape clip, in its `_shotstack` side-band record.
 *
 * These clips live in the title and graphics engines, and a save writes only what
 * their records hold. The records had no keyframes field and both loaders built
 * every such clip with `keyframes: []`, so an opacity fade, a motion path or a
 * transition baked to keyframes played in the session and was gone on reopen and
 * in any render from the saved template. The record carries them now, and the
 * exporter writes them on the clip's `openreelClip` marker, the same place a
 * video clip's keyframes go.
 */

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * What a save writes into the record: a plain-JSON copy, or `undefined` for a
 * clip with none. Assign it even when undefined, so a record spread from the last
 * save does not keep keyframes the user has since removed.
 */
export function keyframesForSideband(keyframes: unknown): Json[] | undefined {
	if (!Array.isArray(keyframes)) return undefined;
	const out = keyframes.filter(isObj);
	return out.length > 0 ? (JSON.parse(JSON.stringify(out)) as Json[]) : undefined;
}

/** What a loader gives the engine clip: its own array, empty when none are saved. */
export function keyframesFromSideband(data: Json | undefined): Json[] {
	const raw = data?.keyframes;
	if (!Array.isArray(raw)) return [];
	return JSON.parse(JSON.stringify(raw.filter(isObj))) as Json[];
}
