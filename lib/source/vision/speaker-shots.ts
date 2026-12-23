/**
 * Who to show while someone talks: shots built from a file's voice turns, and
 * the window that follows whoever is talking. Pure and client-safe.
 *
 * A shot changes only when another voice talks for a while: a turn shorter
 * than INTERJECTION_SEC ("yeah", "right") does not cut, a shot lasts at least
 * SHOT_MIN_SEC, and silence keeps the last speaker on screen.
 */

import { sameSubject, type Still } from "./box-motion";
import type { DetailBox, DetailFace } from "./details-shape";

export type SpeakerTurn = { voice: number; start: number; end: number };

export const INTERJECTION_SEC = 1.5;
export const SHOT_MIN_SEC = 3;
/** A face narrower than this share of the frame is a thumbnail (a screen share's corner tile): show the whole picture. */
export const THUMBNAIL_SHARE = 0.06;

/** Shots in time order; each runs until the next one starts. */
export function buildShots(turns: readonly SpeakerTurn[]): SpeakerTurn[] {
	const kept = [...turns]
		.filter((t) => t.end - t.start >= INTERJECTION_SEC)
		.sort((a, b) => a.start - b.start);
	const shots: SpeakerTurn[] = [];
	for (const t of kept) {
		const last = shots[shots.length - 1];
		if (last && last.voice === t.voice) {
			last.end = Math.max(last.end, t.end);
			continue;
		}
		// Too soon after the last cut: the cut waits until the last shot has
		// had its time, and is dropped when little of the turn is left by then.
		if (last && t.start - last.start < SHOT_MIN_SEC) {
			const start = last.start + SHOT_MIN_SEC;
			if (t.end - start < INTERJECTION_SEC) {
				last.end = Math.max(last.end, start);
				continue;
			}
			shots.push({ ...t, start });
			continue;
		}
		shots.push({ ...t });
	}
	// A shot runs until the next begins, so silence keeps its speaker.
	for (let i = 0; i < shots.length - 1; i++) shots[i].end = Math.max(shots[i].end, shots[i + 1].start);
	return shots;
}

/** The voice on screen at `t`, or null before the first shot. */
export function voiceAt(shots: readonly SpeakerTurn[], t: number): number | null {
	let lo = 0;
	let hi = shots.length - 1;
	let found = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (shots[mid].start <= t) {
			found = mid;
			lo = mid + 1;
		} else hi = mid - 1;
	}
	return found < 0 ? null : shots[found].voice;
}

/**
 * The talking voice's face at this moment, or null when there is none to
 * frame: nobody is talking yet, the voice has no face here, or its face is
 * only a thumbnail (speakerIsThumbnail tells that case apart).
 */
export function speakerFace(
	faces: ReadonlyArray<{ box: DetailBox; speaker?: number | null }>,
	voice: number | null,
	frameWidth: number,
): DetailBox | null {
	if (voice == null) return null;
	const own = faces.filter((f) => f.speaker === voice).sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height);
	const face = own[0]?.box;
	if (!face || face.width < frameWidth * THUMBNAIL_SHARE) return null;
	return face;
}

/** True when the talking voice has a face here and it is only a thumbnail: the picture shows whole, with bars. */
export function speakerIsThumbnail(
	faces: ReadonlyArray<{ box: DetailBox; speaker?: number | null }>,
	voice: number | null,
	frameWidth: number,
): boolean {
	if (voice == null) return false;
	const widest = Math.max(0, ...faces.filter((f) => f.speaker === voice).map((f) => f.box.width));
	return widest > 0 && widest < frameWidth * THUMBNAIL_SHARE;
}

/** Whether any turn in these rows has a face to follow. */
export function canFollowTalking(turns: readonly SpeakerTurn[] | undefined, faces: ReadonlyArray<{ speaker?: number | null }>): boolean {
	return !!turns?.length && faces.some((f) => f.speaker != null);
}

/**
 * One stretch of the cut: the face to frame from `start`. With no box, `whole`
 * says the voice is a thumbnail here (a screen share's corner tile), so the
 * whole picture shows with bars; without it the voice has no face on screen
 * and the window goes where the automatic one does.
 */
export type SpeakerCut = { start: number; voice: number | null; box: DetailBox | null; whole?: true };

/** The talking face on one still: its box, or `whole` when the picture should show whole instead. */
export type SpeakerHeld = { box: DetailBox | null; whole: boolean };

/** A still this close to a shot's start can frame it when none falls inside. */
const EDGE_STILL_SEC = 4;

/**
 * The cut for a stretch of a file: each shot opens on the talking face and
 * holds it (no slide), moving only when the face itself moves (a layout
 * change) or goes (a screen share with the speaker in a corner tile, which
 * shows whole). A change that one still alone shows is a detector miss and is
 * ignored, and changes inside a shot come no closer than SHOT_MIN_SEC.
 */
export function speakerCuts(
	shots: readonly SpeakerTurn[],
	stills: ReadonlyArray<Still<DetailFace>>,
	frameWidth: number,
	/** How a still's talking face is read. Default: speakerFace, with a thumbnail showing whole. */
	faceOf?: (rows: ReadonlyArray<{ box: DetailBox; speaker?: number | null }>, voice: number) => SpeakerHeld,
): SpeakerCut[] {
	const cuts: SpeakerCut[] = [];
	type Held = SpeakerHeld;
	const none: Held = { box: null, whole: false };
	const faceAt = (still: Still<DetailFace> | undefined, voice: number): Held => {
		if (!still) return none;
		if (faceOf) return faceOf(still.rows, voice);
		const box = speakerFace(still.rows, voice, frameWidth);
		return { box, whole: !box && speakerIsThumbnail(still.rows, voice, frameWidth) };
	};
	const same = (a: Held, b: Held) => (a.box && b.box ? sameSubject(a.box, b.box) : a.box === b.box && a.whole === b.whole);
	const cut = (start: number, voice: number, held: Held): SpeakerCut => ({
		start,
		voice,
		box: held.box,
		...(held.whole ? { whole: true as const } : {}),
	});
	for (const shot of shots) {
		const inside = stills.filter((s) => s.t >= shot.start && s.t < shot.end);
		let held: Held;
		if (inside.length) held = faceAt(inside[0], shot.voice);
		else {
			const near = [...stills].sort((a, b) => Math.abs(a.t - shot.start) - Math.abs(b.t - shot.start))[0];
			held = near && Math.abs(near.t - shot.start) <= EDGE_STILL_SEC ? faceAt(near, shot.voice) : none;
		}
		cuts.push(cut(shot.start, shot.voice, held));
		let lastCut = shot.start;
		for (let i = 1; i < inside.length; i++) {
			const face = faceAt(inside[i], shot.voice);
			if (same(face, held)) continue;
			// One still alone is not a change: the next must agree, or this is the shot's last.
			const next = inside[i + 1];
			if (next && !same(faceAt(next, shot.voice), face)) continue;
			if (inside[i].t - lastCut < SHOT_MIN_SEC) continue;
			held = face;
			lastCut = inside[i].t;
			cuts.push(cut(inside[i].t, shot.voice, face));
		}
	}
	return cuts;
}

/** The cut stretch at `t`, or null before the first. */
export function cutAt(cuts: readonly SpeakerCut[], t: number): SpeakerCut | null {
	let lo = 0;
	let hi = cuts.length - 1;
	let found = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (cuts[mid].start <= t) {
			found = mid;
			lo = mid + 1;
		} else hi = mid - 1;
	}
	return found < 0 ? null : cuts[found];
}
