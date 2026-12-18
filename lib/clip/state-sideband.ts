/**
 * Editor-only state of a video, image or audio clip, carried on its ShotStack
 * clip so a saved template reopens as it was left.
 *
 * The edit JSON has no channel for an OpenReel effects chain, keyframes, audio
 * fades or a cross-clip transition, so before this a save kept none of them: a
 * blurred end card, a push-in or a crossfade rendered in the session and was
 * gone after a reload or in any render from the saved template. The
 * `openreelClip` marker holds them (same pattern as `openreelTiming` and
 * `openreelMotion`), and the clip's `id` is written beside it so the importer
 * keeps the id that `transitionFrom` and the `__OPENREEL_EXT__` buckets name.
 */

export const CLIP_STATE_META_KEY = "openreelClip";

type Json = Record<string, unknown>;

export interface PersistedTransition {
	/** Id of the clip this one transitions from, on the same track. */
	clipId: string;
	type: string;
	duration: number;
	params: Json;
}

export interface PersistedClipState {
	effects?: Json[];
	audioEffects?: Json[];
	keyframes?: Json[];
	fade?: { fadeIn: number; fadeOut: number };
	automation?: Json;
	blendMode?: string;
	blendOpacity?: number;
	reversed?: boolean;
	transitionFrom?: PersistedTransition;
}

interface ClipLike {
	id: string;
	effects?: unknown;
	audioEffects?: unknown;
	keyframes?: unknown;
	fade?: unknown;
	automation?: unknown;
	blendMode?: unknown;
	blendOpacity?: unknown;
	reversed?: unknown;
}

interface TransitionLike {
	clipAId: string;
	clipBId: string;
	type: string;
	duration: number;
	params?: Json;
}

const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Plain-JSON copy, so typed arrays or class instances never reach the edit. */
function plain<T>(v: T): T {
	return JSON.parse(JSON.stringify(v)) as T;
}

function objArray(v: unknown): Json[] | undefined {
	if (!Array.isArray(v)) return undefined;
	const out = v.filter(isObj);
	return out.length > 0 ? out : undefined;
}

/** What to persist for one clip; undefined when there is nothing beyond the edit JSON. */
export function clipStateFor(
	clip: ClipLike,
	transitions: readonly TransitionLike[] | undefined,
): PersistedClipState | undefined {
	const out: PersistedClipState = {};
	const effects = objArray(clip.effects);
	if (effects) out.effects = plain(effects);
	const audioEffects = objArray(clip.audioEffects);
	if (audioEffects) out.audioEffects = plain(audioEffects);
	const keyframes = objArray(clip.keyframes);
	if (keyframes) out.keyframes = plain(keyframes);
	if (isObj(clip.fade)) {
		const fadeIn = finite(clip.fade.fadeIn) ? clip.fade.fadeIn : 0;
		const fadeOut = finite(clip.fade.fadeOut) ? clip.fade.fadeOut : 0;
		if (fadeIn > 0 || fadeOut > 0) out.fade = { fadeIn, fadeOut };
	}
	if (isObj(clip.automation) && Object.keys(clip.automation).length > 0) {
		out.automation = plain(clip.automation);
	}
	if (typeof clip.blendMode === "string" && clip.blendMode && clip.blendMode !== "normal") {
		out.blendMode = clip.blendMode;
	}
	if (finite(clip.blendOpacity) && clip.blendOpacity !== 1) out.blendOpacity = clip.blendOpacity;
	if (clip.reversed === true) out.reversed = true;
	const t = transitions?.find((x) => x.clipBId === clip.id && x.clipAId);
	if (t && typeof t.type === "string" && finite(t.duration) && t.duration > 0) {
		out.transitionFrom = {
			clipId: t.clipAId,
			type: t.type,
			duration: t.duration,
			params: plain(isObj(t.params) ? t.params : {}),
		};
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The track's transitions whose two clips are both still on the track.
 *
 * Removing a clip (`clip/remove`, a delete-and-replace, a media swap) leaves any
 * transition naming it on `track.transitions`, and the preview draws nothing for
 * it. Saving it anyway wrote a `transitionFrom` whose clip id matched no clip in
 * the row, and could shadow a live transition into the same clip, since
 * `clipStateFor` takes the first match. A save keeps only what the session shows.
 */
export function liveTransitions<T extends TransitionLike>(
	clips: ReadonlyArray<{ id: string }>,
	transitions: readonly T[] | undefined,
): T[] {
	if (!transitions || transitions.length === 0) return [];
	const ids = new Set(clips.map((c) => c.id));
	return transitions.filter(
		(t) => ids.has(t.clipAId) && ids.has(t.clipBId) && t.clipAId !== t.clipBId,
	);
}

/** True when some clip on the track transitions from this one. */
export function isTransitionSource(
	clipId: string,
	transitions: readonly TransitionLike[] | undefined,
): boolean {
	return Boolean(transitions?.some((x) => x.clipAId === clipId));
}

/**
 * Stamp (or strip) the marker on a ShotStack clip. The importer keeps the whole
 * clip as `originalClip` and the exporter spreads it back, so a stale marker
 * must be removed rather than left to ride along.
 */
export function withClipState<T extends Json>(
	stClip: T,
	clipId: string,
	state: PersistedClipState | undefined,
): T {
	const { [CLIP_STATE_META_KEY]: _drop, ...rest } = stClip;
	const out: Json = state ? { ...rest, [CLIP_STATE_META_KEY]: state } : rest;
	// Always, not only beside a marker. A clip with no effects or keyframes was
	// saved without its id, so it came back with a new one on every reopen and
	// every idle wake: an agent's cached clip ids went stale, and whatever
	// `__OPENREEL_EXT__` keeps by clip id (a crop, rounded corners, a 3D tilt on
	// a plain clip) named a clip that no longer existed and was dropped. It also
	// replaces an id carried in by `originalClip`, which is another clip's when
	// this one is a duplicate.
	out.id = clipId;
	return out as T;
}

/** The marker on a ShotStack clip, validated field by field. */
export function readClipState(stClip: Json): PersistedClipState | undefined {
	const raw = stClip[CLIP_STATE_META_KEY];
	if (!isObj(raw)) return undefined;
	const out: PersistedClipState = {};
	const effects = objArray(raw.effects);
	if (effects) out.effects = effects;
	const audioEffects = objArray(raw.audioEffects);
	if (audioEffects) out.audioEffects = audioEffects;
	const keyframes = objArray(raw.keyframes);
	if (keyframes) out.keyframes = keyframes;
	if (isObj(raw.fade)) {
		out.fade = {
			fadeIn: finite(raw.fade.fadeIn) ? Math.max(0, raw.fade.fadeIn) : 0,
			fadeOut: finite(raw.fade.fadeOut) ? Math.max(0, raw.fade.fadeOut) : 0,
		};
	}
	if (isObj(raw.automation)) out.automation = raw.automation;
	if (typeof raw.blendMode === "string" && raw.blendMode) out.blendMode = raw.blendMode;
	if (finite(raw.blendOpacity)) out.blendOpacity = raw.blendOpacity;
	if (raw.reversed === true) out.reversed = true;
	if (isObj(raw.transitionFrom)) {
		const t = raw.transitionFrom;
		if (typeof t.clipId === "string" && t.clipId && typeof t.type === "string" && finite(t.duration) && t.duration > 0) {
			out.transitionFrom = {
				clipId: t.clipId,
				type: t.type,
				duration: t.duration,
				params: isObj(t.params) ? t.params : {},
			};
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Rebuild a track's transitions from its clips' markers. A transition whose
 * source clip is gone (deleted, or on another track since) is dropped.
 */
export function transitionsFromClipStates(
	clips: ReadonlyArray<{ id: string }>,
	states: ReadonlyMap<string, PersistedClipState>,
	newId: () => string,
): Array<{ id: string; clipAId: string; clipBId: string; type: string; duration: number; params: Json }> {
	const ids = new Set(clips.map((c) => c.id));
	const out: Array<{ id: string; clipAId: string; clipBId: string; type: string; duration: number; params: Json }> = [];
	for (const clip of clips) {
		const t = states.get(clip.id)?.transitionFrom;
		if (!t || !ids.has(t.clipId) || t.clipId === clip.id) continue;
		out.push({ id: newId(), clipAId: t.clipId, clipBId: clip.id, type: t.type, duration: t.duration, params: t.params });
	}
	return out;
}
