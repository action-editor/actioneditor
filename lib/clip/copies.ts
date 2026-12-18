/**
 * Copies of clips and tracks inside one edit.
 *
 * A saved clip's `id` names it everywhere else in its edit: `openreelTiming`'s
 * `afterClipId`, `openreelClip`'s `transitionFrom`, and every bucket of the
 * `__OPENREEL_EXT__` blob (crop, text animation, masks, colour grade, …). The
 * importer gives a second clip under one id a new id when the edit is opened,
 * but whatever reads the edit before that keys by id too: resolveEditTiming gave
 * both copies one start, and the extension data reached the first copy only, so
 * a crop or a text animation on a repeated slide was gone from every repeat.
 *
 * So a server step that copies a clip or a track inside an edit goes through
 * here. The copy gets an id no other clip in the edit has, its timing and
 * transition references follow the copies made with it, the copies of one
 * saved track share one new track id (the `openreelTrack` marker), and every
 * extension entry of the original is written again under the copy's id.
 *
 * A whole edit copied into a new row (template_clone, a fork, a ratio clone)
 * is not a copy in this sense: ids are unique per edit, so they stay as they
 * are there and the extension data still matches them.
 */

import { v4 as uuidv4 } from "uuid";
import { CLIP_STATE_META_KEY } from "@/lib/clip/state-sideband";
import { TIMING_CLIP_META_KEY } from "@/lib/clip/timing";
import {
	OPENREEL_EXT_MERGE_KEY,
	parseExtensions,
	serializeExtensions,
	type OpenReelExtensions,
} from "@/lib/editor/extensions";
import { TRACK_META_KEY } from "@/lib/editor/sideband/track-meta";

type Json = Record<string, unknown>;

interface TrackLike {
	clips?: unknown[];
}

interface EditLike {
	timeline?: { tracks?: readonly (TrackLike | null | undefined)[] } | null;
	merge?: unknown;
}

const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function clipsOf(edit: EditLike | null | undefined): Json[] {
	const out: Json[] = [];
	for (const track of edit?.timeline?.tracks ?? []) {
		for (const clip of track?.clips ?? []) if (isObj(clip)) out.push(clip);
	}
	return out;
}

/** Every clip id in the edit. */
export function clipIdsInEdit(edit: EditLike | null | undefined): Set<string> {
	const out = new Set<string>();
	for (const clip of clipsOf(edit)) {
		if (typeof clip.id === "string" && clip.id) out.add(clip.id);
	}
	return out;
}

function trackIdsInEdit(edit: EditLike | null | undefined): Set<string> {
	const out = new Set<string>();
	for (const clip of clipsOf(edit)) {
		const meta = clip[TRACK_META_KEY];
		if (isObj(meta) && typeof meta.id === "string" && meta.id) out.add(meta.id);
	}
	return out;
}

/**
 * `preferred` while nothing holds it, then `preferred-2`, `preferred-3`, …:
 * a copy reads as a copy of what it was made from, and a run over the same
 * edit names its copies the same way every time.
 */
function claim(used: Set<string>, preferred: string): string {
	let id = preferred;
	for (let n = 2; used.has(id); n++) id = `${preferred}-${n}`;
	used.add(id);
	return id;
}

export interface EditCopies {
	/**
	 * An id no clip in the edit has: `preferred` while it is free. Either way it
	 * is taken, so the next claim gets another.
	 */
	claimClipId(preferred: string): string;
	/** The clip `to` was made as a copy of `from` (one clip copied in place). */
	noteCopy(from: string, to: string): void;
	/**
	 * Copies of `tracks`, taken together as one copy (a repeated slide, a
	 * template laid into a bigger edit). Every clip keeps its id while no clip in
	 * the edit has it and gets a new one otherwise, a timing or transition
	 * reference to a clip of the same copy follows that clip, and the clips of one
	 * saved track share one track id, their own while it is free. The inputs are
	 * not changed.
	 */
	copyTracks<T extends TrackLike>(tracks: readonly T[]): T[];
	/**
	 * Write the extension entries of every copied clip under its copy's id, in
	 * `edit.merge`'s `__OPENREEL_EXT__` entry. Whether the edit changed.
	 */
	writeExtensions(edit: EditLike): boolean;
}

/**
 * Start copying inside `edit`: its clip and track ids are taken. With no edit,
 * the edit is the one the copies are being laid into (combineTemplatesForRow).
 * `mint` names the copies of masks, particles, speed keyframes and tracked
 * paths inside the extension data.
 */
export function createEditCopies(edit?: EditLike | null, mint: () => string = uuidv4): EditCopies {
	const usedClipIds = clipIdsInEdit(edit);
	const usedTrackIds = trackIdsInEdit(edit);
	/** One map per copy: each clip id of the original to its id in the copy. */
	const copies: Array<Map<string, string>> = [];

	return {
		claimClipId: (preferred) => claim(usedClipIds, preferred),

		noteCopy(from, to) {
			if (from && to && from !== to) copies.push(new Map([[from, to]]));
		},

		copyTracks(tracks) {
			const idOf = new Map<Json, string>();
			const ids = new Map<string, string>();
			const trackIds = new Map<string, string>();
			for (const track of tracks) {
				for (const clip of track?.clips ?? []) {
					if (!isObj(clip)) continue;
					if (typeof clip.id === "string" && clip.id) {
						const id = claim(usedClipIds, clip.id);
						idOf.set(clip, id);
						// A clip id twice in the original: references name the first.
						if (!ids.has(clip.id)) ids.set(clip.id, id);
					}
					const meta = clip[TRACK_META_KEY];
					if (isObj(meta) && typeof meta.id === "string" && meta.id && !trackIds.has(meta.id)) {
						trackIds.set(meta.id, claim(usedTrackIds, meta.id));
					}
				}
			}
			copies.push(ids);
			return tracks.map((track) => ({
				...track,
				clips: (track?.clips ?? []).map((clip) => (isObj(clip) ? copyClip(clip, idOf.get(clip), ids, trackIds) : clip)),
			}));
		},

		writeExtensions(target) {
			const renamed = copies
				.map((ids) => ({ ids, pairs: [...ids].filter(([from, to]) => from !== to) }))
				.filter(({ pairs }) => pairs.length > 0);
			if (renamed.length === 0) return false;
			const merge = target.merge;
			if (!Array.isArray(merge)) return false;
			const at = merge.findIndex((m) => isObj(m) && String(m.find ?? "").includes(OPENREEL_EXT_MERGE_KEY));
			if (at < 0) return false;
			const raw = (merge[at] as Json).replace;
			const ext = typeof raw === "string" ? parseExtensions(raw) : null;
			if (!ext) return false;
			let changed = false;
			for (const { ids, pairs } of renamed) {
				if (copyExtensions(ext, pairs, ids, mint)) changed = true;
			}
			if (!changed) return false;
			merge[at] = { ...(merge[at] as Json), replace: serializeExtensions(ext) };
			return true;
		},
	};
}

function copyClip(
	clip: Json,
	id: string | undefined,
	ids: Map<string, string>,
	trackIds: Map<string, string>,
): Json {
	const out: Json = { ...clip };
	if (id !== undefined) out.id = id;
	const meta = clip[TRACK_META_KEY];
	if (isObj(meta) && typeof meta.id === "string" && trackIds.has(meta.id)) {
		out[TRACK_META_KEY] = { ...meta, id: trackIds.get(meta.id) };
	}
	const timing = clip[TIMING_CLIP_META_KEY];
	if (isObj(timing) && typeof timing.afterClipId === "string" && ids.has(timing.afterClipId)) {
		out[TIMING_CLIP_META_KEY] = { ...timing, afterClipId: ids.get(timing.afterClipId) };
	}
	const state = clip[CLIP_STATE_META_KEY];
	const from = isObj(state) && isObj(state.transitionFrom) ? state.transitionFrom : null;
	if (from && typeof from.clipId === "string" && ids.has(from.clipId)) {
		out[CLIP_STATE_META_KEY] = { ...(state as Json), transitionFrom: { ...from, clipId: ids.get(from.clipId) } };
	}
	return out;
}

/** The extension buckets that hold one entry per clip, keyed by its id. */
const CLIP_KEYED_BUCKETS = [
	"clips",
	"textAnimations",
	"emphasisAnimations",
	"svgAnimations",
	"avatars",
	"talkingObjects",
	"backgroundRemoval",
	"colorGrading",
	"aiImages",
	"talkingPortraits",
	"voiceovers",
] as const satisfies ReadonlyArray<keyof OpenReelExtensions>;

/**
 * For each `[from, to]`, the entries that name `from` again under `to`. What
 * was already under `to` goes first: the claim made `to` an id no clip had, so
 * an entry under it belonged to nothing. `ids` is the whole copy (kept ids too):
 * a reference inside an entry to a clip copied with it follows that clip, and
 * one to a clip left behind is dropped, since the copy owns no frame, sound or
 * hand overlay of its own.
 */
function copyExtensions(
	ext: OpenReelExtensions,
	pairs: ReadonlyArray<readonly [string, string]>,
	ids: Map<string, string>,
	mint: () => string,
): boolean {
	const targets = new Set(pairs.map(([, to]) => to));
	const loose = ext as unknown as Json;
	let changed = false;

	const copyRecord = (record: unknown, then?: (entry: Json) => void) => {
		if (!isObj(record)) return;
		for (const [from, to] of pairs) {
			if (from in record) {
				const entry = structuredClone(record[from]);
				if (isObj(entry)) then?.(entry);
				record[to] = entry;
				changed = true;
			} else if (to in record) {
				delete record[to];
				changed = true;
			}
		}
	};

	/** An array of entries that each carry a `clipId`. */
	const copyList = (key: string, copy: (entry: Json, to: string) => Json) => {
		const list = loose[key];
		if (!Array.isArray(list)) return;
		const next = list.filter((e) => !(isObj(e) && typeof e.clipId === "string" && targets.has(e.clipId)));
		for (const [from, to] of pairs) {
			for (const e of list) if (isObj(e) && e.clipId === from) next.push(copy(structuredClone(e), to));
		}
		if (next.length === list.length && next.every((e, i) => e === list[i])) return;
		loose[key] = next;
		changed = true;
	};

	// Masks first: a motion entry names the masks its frame made.
	const maskIds = new Map<string, string>();
	copyList("masks", (mask, to) => {
		const id = mint();
		if (typeof mask.id === "string") maskIds.set(mask.id, id);
		return { ...mask, id, clipId: to };
	});
	copyList("particles", (particle, to) => ({ ...particle, id: mint(), clipId: to }));
	copyList("speed", (speed, to) => ({
		...speed,
		clipId: to,
		...(Array.isArray(speed.keyframes)
			? { keyframes: speed.keyframes.map((k) => (isObj(k) ? { ...k, id: mint() } : k)) }
			: {}),
		...(Array.isArray(speed.freezeFrames)
			? { freezeFrames: speed.freezeFrames.map((f) => (isObj(f) ? { ...f, id: mint(), clipId: to } : f)) }
			: {}),
	}));

	for (const bucket of CLIP_KEYED_BUCKETS) {
		copyRecord(
			loose[bucket],
			bucket === "svgAnimations"
				? (entry) => {
						const hand = entry.hand;
						if (!isObj(hand) || typeof hand.overlayClipId !== "string") return;
						const overlay = ids.get(hand.overlayClipId);
						if (overlay) entry.hand = { ...hand, overlayClipId: overlay };
						else {
							const { overlayClipId: _left, ...rest } = hand;
							entry.hand = rest;
						}
					}
				: undefined,
		);
	}

	const motion = loose.motion;
	if (isObj(motion)) {
		copyRecord(motion.clips, (entry) => {
			if (typeof entry.frameClipId === "string") {
				const frame = ids.get(entry.frameClipId);
				if (frame) entry.frameClipId = frame;
				else delete entry.frameClipId;
			}
			if (Array.isArray(entry.soundClipIds)) {
				const sounds = entry.soundClipIds.flatMap((s) => {
					const sound = typeof s === "string" ? ids.get(s) : undefined;
					return sound ? [sound] : [];
				});
				if (sounds.length > 0) entry.soundClipIds = sounds;
				else delete entry.soundClipIds;
			}
			if (Array.isArray(entry.maskIds)) {
				const masks = entry.maskIds.flatMap((m) => {
					const mask = typeof m === "string" ? maskIds.get(m) : undefined;
					return mask ? [mask] : [];
				});
				if (masks.length > 0) entry.maskIds = masks;
				else delete entry.maskIds;
			}
		});
	}

	// A tracked path follows the clip it was tracked on; an element pinned to
	// one follows the copy of that path when its clip was copied too.
	const tracking = loose.motionTracking;
	if (isObj(tracking) && (Array.isArray(tracking.tracks) || Array.isArray(tracking.attachments))) {
		const paths = Array.isArray(tracking.tracks) ? tracking.tracks : [];
		const pins = Array.isArray(tracking.attachments) ? tracking.attachments : [];
		const pathIds = new Map<string, string>();
		const nextPaths = paths.filter((p) => !(isObj(p) && typeof p.clipId === "string" && targets.has(p.clipId)));
		const nextPins = pins.filter((a) => !(isObj(a) && typeof a.elementId === "string" && targets.has(a.elementId)));
		for (const [from, to] of pairs) {
			for (const p of paths) {
				if (!isObj(p) || p.clipId !== from) continue;
				const trackId = mint();
				if (typeof p.trackId === "string") pathIds.set(p.trackId, trackId);
				nextPaths.push({ ...structuredClone(p), trackId, clipId: to });
			}
		}
		for (const [from, to] of pairs) {
			for (const a of pins) {
				if (!isObj(a) || a.elementId !== from) continue;
				const trackId = typeof a.trackId === "string" ? (pathIds.get(a.trackId) ?? a.trackId) : a.trackId;
				nextPins.push({ ...structuredClone(a), elementId: to, trackId });
			}
		}
		const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((e, i) => e === b[i]);
		if (!same(nextPaths, paths) || !same(nextPins, pins)) {
			loose.motionTracking = { ...tracking, tracks: nextPaths, attachments: nextPins };
			changed = true;
		}
	}

	return changed;
}
