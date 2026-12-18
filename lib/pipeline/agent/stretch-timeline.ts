/**
 * Resize a time window on the timeline so a slide ends when its voice does:
 * longer when the narration runs past the slide, shorter when it stops early.
 */

export type StretchableClip = {
	startTime?: number;
	duration?: number;
	/** Clip-local animation times. An exit fade sits at the clip's end. */
	keyframes?: ReadonlyArray<StretchableKeyframe>;
};

export type StretchableKeyframe = { id?: string; time: number };

export type StretchableTrack = {
	type?: string;
	clips?: StretchableClip[];
};

/**
 * `overlap` is the crossfade between slides: the next slide's clips begin that
 * long before this window ends, and the previous slide's clips run that long
 * into it. Both belong to their own slide, so the next slide moves with the
 * resize and the previous one is left alone.
 */
export function stretchTimelineRange<T extends StretchableTrack>(
	tracks: T[],
	windowStart: number,
	windowEnd: number,
	extra: number,
	overlap = 0,
): T[] {
	if (!Number.isFinite(extra) || extra === 0 || !(windowEnd > windowStart)) return tracks;
	const start = windowStart;
	const end = windowEnd;
	const lead = Math.max(0, Number.isFinite(overlap) ? overlap : 0);
	const delta = windowResizeDelta(end - start, extra);
	if (delta === 0) return tracks;
	return tracks.map((track) => {
		if (track.type === "audio") return track;
		return {
			...track,
			clips: (track.clips ?? []).map((clip) => {
				const t0 = clip.startTime ?? 0;
				const dur = clip.duration ?? 0;
				const t1 = t0 + dur;
				if (t0 >= end - lead - 1e-6) {
					return { ...clip, startTime: Math.max(start, t0 + delta) };
				}
				if (t1 <= start + lead + 1e-6) return clip;
				const overlaps = t1 > start + 1e-6 && t0 < end - 1e-6;
				if (overlaps) {
					// Growing: every clip in the window lengthens with it. Shrinking:
					// a clip is trimmed to the window's new end, never past it.
					if (delta > 0) return resizeClip(clip, dur + delta);
					const newEnd = Math.min(t1, end) + delta;
					return resizeClip(clip, Math.max(MIN_CLIP_SECONDS, newEnd - t0));
				}
				return clip;
			}),
		};
	});
}

/** The shortest a slide becomes when its voice is brief. */
export const MIN_WINDOW_SECONDS = 2.5;

/**
 * How much a window of `windowSeconds` really changes for a requested `extra`:
 * growth passes through, a cut stops at MIN_WINDOW_SECONDS.
 */
export function windowResizeDelta(windowSeconds: number, extra: number): number {
	if (!Number.isFinite(extra) || !(windowSeconds > 0)) return 0;
	if (extra >= 0) return extra;
	return Math.max(extra, Math.min(0, MIN_WINDOW_SECONDS - windowSeconds));
}
const MIN_CLIP_SECONDS = 0.2;

/**
 * Give a clip a new length and keep its exit at the end. The template importer
 * writes an out transition as keyframes at `duration - d` and `duration`
 * (ids `st-tr-out-*`). Left where they were, a slide's picture faded to
 * nothing at its old end while the voice was still on the slide, and a slide
 * cut short never faded at all.
 */
export function resizeClip<C extends StretchableClip>(clip: C, duration: number): C {
	const was = clip.duration ?? 0;
	const delta = duration - was;
	if (delta === 0) return clip;
	if (!clip.keyframes?.length) return { ...clip, duration };
	const keyframes = clip.keyframes.map((kf) =>
		isExitKeyframe(kf, was) ? { ...kf, time: Math.max(0, kf.time + delta) } : kf,
	);
	return { ...clip, duration, keyframes };
}

function isExitKeyframe(kf: StretchableKeyframe, duration: number): boolean {
	if (typeof kf.id === "string" && kf.id.startsWith("st-tr-out")) return true;
	return kf.time >= duration - 1e-3;
}

/** Where the last visual clip ends; audio (a bed, a voice) does not count. */
export function visualContentEnd(
	tracks: ReadonlyArray<{
		type?: string;
		clips?: ReadonlyArray<{ startTime?: number; duration?: number }>;
	}>,
): number {
	let end = 0;
	for (const track of tracks) {
		if (track.type === "audio") continue;
		for (const clip of track.clips ?? []) {
			const t1 = (clip.startTime ?? 0) + (clip.duration ?? 0);
			if (t1 > end) end = t1;
		}
	}
	return end;
}

/**
 * The crossfade a deck was laid out with, read back from the timeline: slides
 * of these `durations` that butt together end at their sum, and each
 * crossfade pulls the end in by its length. Rounded to 0.05 s, at most 1 s.
 */
export function inferSceneOverlap(durations: ReadonlyArray<number>, contentEnd: number): number {
	const n = durations.length;
	if (n < 2 || !(contentEnd > 0)) return 0;
	let sum = 0;
	for (const d of durations) sum += Number.isFinite(d) && d > 0 ? d : 0;
	const per = (sum - contentEnd) / (n - 1);
	if (!Number.isFinite(per) || per < 0.05) return 0;
	return Math.min(1, Math.round(per * 20) / 20);
}

export function karaokeWordsFromNarration(
	text: string,
	start: number,
	duration: number,
): Array<{ text: string; startTime: number; endTime: number }> {
	const words = text.split(/\s+/).filter(Boolean);
	if (words.length === 0 || !(duration > 0)) return [];
	const each = duration / words.length;
	return words.map((word, i) => ({
		text: word,
		startTime: start + i * each,
		endTime: start + (i + 1) * each,
	}));
}

/** Silence a slide keeps after its last spoken word. */
export const NARRATION_TAIL_SECONDS = 0.4;
/** A slide with footage keeps at least this much of it, voice or not. */
const FOOTAGE_MIN_SECONDS = 4;

/**
 * Seconds a slide window changes so it ends with its narration: positive to
 * grow, negative to cut. Cuts stop at the footage floor, then the helper's own.
 */
export function narrationWindowDelta(
	tracks: ReadonlyArray<{
		type?: string;
		clips?: ReadonlyArray<{ startTime?: number; duration?: number }>;
	}>,
	windowStart: number,
	sceneLen: number,
	spokenSeconds: number,
	overlap = 0,
): number {
	const want = spokenSeconds + NARRATION_TAIL_SECONDS;
	let delta = want - sceneLen;
	if (delta < 0) {
		const lead = Math.max(0, Number.isFinite(overlap) ? overlap : 0);
		// Footage that only crosses into this slide's crossfades belongs to a
		// neighbour and does not hold this slide open.
		const from = windowStart + lead;
		const to = windowStart + sceneLen - lead;
		const hasFootage = tracks.some(
			(track) =>
				track.type === "video" &&
				(track.clips ?? []).some((clip) => {
					const t0 = clip.startTime ?? 0;
					const t1 = t0 + (clip.duration ?? 0);
					return t1 > from + 1e-6 && t0 < to - 1e-6;
				}),
		);
		if (hasFootage) delta = Math.max(delta, Math.min(sceneLen, FOOTAGE_MIN_SECONDS) - sceneLen);
	}
	return windowResizeDelta(sceneLen, delta);
}
