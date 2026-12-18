/**
 * Which editor track a saved clip sits on, carried on the clip.
 *
 * The edit JSON's tracks are `{ clips }` and nothing else, so a track had no
 * identity in a saved template: every load minted new track ids (an agent's
 * cached ids were stale after any idle reload), and a track's name and its
 * muted, hidden and locked switches reset to their defaults on every reopen.
 * The marker rides each clip (same pattern as `openreelClip`, `openreelTiming`
 * and `openreelBackground`) because the importer reads a track's identity from
 * the clip that opens it: one saved track can split into several editor tracks
 * when it mixes clip kinds.
 *
 * A track with no clips is not written at all, so it has nothing to carry this.
 */

export const TRACK_META_KEY = "openreelTrack";

type Json = Record<string, unknown>;

export interface PersistedTrackMeta {
	id: string;
	name?: string;
	muted?: true;
	hidden?: true;
	locked?: true;
}

interface TrackLike {
	id: string;
	name?: unknown;
	muted?: unknown;
	hidden?: unknown;
	locked?: unknown;
}

/** The marker for a track: its id and name, and only the switches that are on. */
export function trackMetaFor(track: TrackLike): PersistedTrackMeta {
	const out: PersistedTrackMeta = { id: track.id };
	if (typeof track.name === "string" && track.name) out.name = track.name;
	if (track.muted === true) out.muted = true;
	if (track.hidden === true) out.hidden = true;
	if (track.locked === true) out.locked = true;
	return out;
}

/**
 * Stamp the marker on a ShotStack clip. It replaces one carried in by
 * `originalClip`, which names the track the clip was loaded on, not the one it
 * was moved to.
 */
export function withTrackMeta<T extends Json>(stClip: T, track: TrackLike): T {
	return { ...stClip, [TRACK_META_KEY]: trackMetaFor(track) };
}

/** The marker on a ShotStack clip, validated field by field. */
export function readTrackMeta(stClip: Json): PersistedTrackMeta | undefined {
	const raw = stClip[TRACK_META_KEY];
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const meta = raw as Json;
	if (typeof meta.id !== "string" || !meta.id) return undefined;
	const out: PersistedTrackMeta = { id: meta.id };
	if (typeof meta.name === "string" && meta.name) out.name = meta.name;
	if (meta.muted === true) out.muted = true;
	if (meta.hidden === true) out.hidden = true;
	if (meta.locked === true) out.locked = true;
	return out;
}

/**
 * Whether loading should turn this track into a captions track.
 *
 * Before captions had a track type of their own (May 2026), subtitles sat as
 * titles on a text track named "Captions", and loading still turns such a track
 * into a captions track. The importer sets `fromSavedMarker` on a track it
 * rebuilt from a saved marker, and a marker is only ever saved for a track that
 * is not a captions track (their words are saved as subtitles), so a marked
 * "Captions" is a text track somebody gave that name. Turning it into a
 * captions track hid its titles and the next save dropped them.
 */
export function isLegacyCaptionsTrack(track: { type: string; name: string; fromSavedMarker?: unknown }): boolean {
	return track.type === "text" && track.name === "Captions" && track.fromSavedMarker !== true;
}

/**
 * Hands out track ids on load. A saved id is reused once; a second track
 * claiming it gets a new one, and so does a clip with no marker. That second
 * track is a copy of the first (a slide repeated in a deck generated before
 * lib/clip/copies.ts, a clip copied between templates, one saved track that
 * splits into several editor tracks by clip kind), so it keeps the saved name
 * and switches: a muted slide stays muted in every repeat.
 */
export function createTrackClaims(mint: () => string): {
	claim: (stClip: Json) => { id: string; meta?: PersistedTrackMeta };
} {
	const used = new Set<string>();
	return {
		claim(stClip) {
			const meta = readTrackMeta(stClip);
			if (meta && !used.has(meta.id)) {
				used.add(meta.id);
				return { id: meta.id, meta };
			}
			let id = mint();
			while (used.has(id)) id = mint();
			used.add(id);
			return meta ? { id, meta: { ...meta, id } } : { id };
		},
	};
}
