/**
 * Transcript lines by who said them: each word takes the voice whose turn
 * covers most of it, and a change of voice starts a new line. Pure and
 * client-safe.
 *
 * Words are on the source clock (a split source's whole length); turns are on
 * the indexed file's own clock, so `offsetSec` (the part's start) moves them
 * onto the words' clock.
 */

import { INTERJECTION_SEC, type SpeakerTurn } from "./speaker-shots";

export type LineWord = { start: number; end: number };

/** Word indexes `from`..`to` inclusive, said by `voice` (null when no turn reaches them). */
export type SpeakerLine = { voice: number | null; from: number; to: number };

/** A word this far from every turn keeps the voice before it rather than taking the nearest. */
export const NEAREST_TURN_SEC = 1;

/** Distinct voices in the turns. */
export function voiceCount(turns: readonly SpeakerTurn[] | null | undefined): number {
	return new Set((turns ?? []).map((t) => t.voice)).size;
}

/** The voice for each word, in word order: most overlap wins, then the nearest turn within NEAREST_TURN_SEC. */
export function wordVoices(
	words: readonly LineWord[],
	turns: readonly SpeakerTurn[],
	offsetSec = 0,
): Array<number | null> {
	const sorted = turns
		.map((t) => ({ voice: t.voice, start: t.start + offsetSec, end: t.end + offsetSec }))
		.filter((t) => t.end > t.start)
		.sort((a, b) => a.start - b.start);
	// The longest turn so far, so a scan can stop once no earlier turn reaches the word.
	const reach: number[] = [];
	let far = Number.NEGATIVE_INFINITY;
	for (const t of sorted) {
		far = Math.max(far, t.end);
		reach.push(far);
	}
	const out: Array<number | null> = [];
	let first = 0;
	for (const w of words) {
		const ws = Math.min(w.start, w.end);
		const we = Math.max(w.start, w.end);
		while (first < sorted.length && reach[first] < ws - NEAREST_TURN_SEC) first++;
		let best: number | null = null;
		let bestOverlap = 0;
		let nearest: number | null = null;
		let nearestGap = NEAREST_TURN_SEC;
		for (let i = first; i < sorted.length; i++) {
			const t = sorted[i];
			if (t.start > we + NEAREST_TURN_SEC) break;
			const overlap = Math.min(we, t.end) - Math.max(ws, t.start);
			if (overlap > bestOverlap) {
				bestOverlap = overlap;
				best = t.voice;
			}
			// A zero-length word inside a turn overlaps by 0; it counts as inside.
			const gap = overlap >= 0 ? 0 : Math.max(t.start - we, ws - t.end);
			if (gap < nearestGap) {
				nearestGap = gap;
				nearest = t.voice;
			}
		}
		out.push(best ?? nearest);
	}
	return out;
}

/**
 * Lines of words by voice. A word no turn reaches stays with the line it is
 * in, and a short interruption between two runs of the same voice (under
 * INTERJECTION_SEC, a "yeah" over someone talking) stays in that line too.
 */
export function speakerLines(
	words: readonly LineWord[],
	turns: readonly SpeakerTurn[] | null | undefined,
	offsetSec = 0,
): SpeakerLine[] {
	if (!words.length) return [];
	if (!turns?.length) return [{ voice: null, from: 0, to: words.length - 1 }];
	const voices = wordVoices(words, turns, offsetSec);
	// Unknown words take the voice before them, or after them at the start.
	let carry: number | null = null;
	for (let i = 0; i < voices.length; i++) {
		if (voices[i] == null) voices[i] = carry;
		else carry = voices[i];
	}
	const firstKnown = voices.find((v) => v != null) ?? null;
	for (let i = 0; i < voices.length && voices[i] == null; i++) voices[i] = firstKnown;

	let runs: SpeakerLine[] = [];
	for (let i = 0; i < voices.length; i++) {
		const last = runs[runs.length - 1];
		if (last && last.voice === voices[i]) last.to = i;
		else runs.push({ voice: voices[i], from: i, to: i });
	}
	// Fold a short run back into the line it interrupts.
	let changed = true;
	while (changed && runs.length > 2) {
		changed = false;
		const next: SpeakerLine[] = [];
		for (let i = 0; i < runs.length; i++) {
			const run = runs[i];
			const before = next[next.length - 1];
			const after = runs[i + 1];
			const seconds = words[run.to].end - words[run.from].start;
			if (before && after && before.voice === after.voice && seconds < INTERJECTION_SEC) {
				before.to = after.to;
				i++;
				changed = true;
				continue;
			}
			next.push({ ...run });
		}
		runs = next;
	}
	return runs;
}

/** What a line is called: Speaker 1 talks the most (voices are numbered by talk time). */
export function speakerLabel(voice: number | null): string {
	return voice == null ? "Speaker" : `Speaker ${voice + 1}`;
}

/** One face to show beside a voice's lines: [voice, time on the file's own clock, x, y, width, height] in frame pixels. */
export type VoiceFace = [voice: number, tSec: number, x: number, y: number, width: number, height: number];

/**
 * Each voice's face for its thumbnail: of the faces the speakers pass matched
 * to the voice, the one at the 75th percentile of size, large enough to read
 * and past the odd oversized box a wrong match can leave.
 */
export function voiceFaces(
	faces: ReadonlyArray<{ tSec: number; box?: { x: number; y: number; width: number; height: number } | null; speaker?: number | null }>,
): VoiceFace[] {
	const byVoice = new Map<number, Array<{ tSec: number; box: { x: number; y: number; width: number; height: number } }>>();
	for (const f of faces) {
		if (f.speaker == null || !Number.isInteger(f.speaker) || !f.box) continue;
		const list = byVoice.get(f.speaker) ?? [];
		list.push({ tSec: f.tSec, box: f.box });
		byVoice.set(f.speaker, list);
	}
	const out: VoiceFace[] = [];
	for (const [voice, list] of [...byVoice].sort((a, b) => a[0] - b[0])) {
		list.sort((a, b) => a.box.width * a.box.height - b.box.width * b.box.height || a.tSec - b.tSec);
		const pick = list[Math.min(list.length - 1, Math.floor(list.length * 0.75))];
		const r = (n: number) => Math.round(n * 100) / 100;
		out.push([voice, r(pick.tSec), r(pick.box.x), r(pick.box.y), r(pick.box.width), r(pick.box.height)]);
	}
	return out;
}

/** A square head shot around a face box, a little wider than the face, kept inside the frame. */
export function headCrop(
	box: { x: number; y: number; width: number; height: number },
	frame: { width: number; height: number },
): { x: number; y: number; size: number } {
	const size = Math.min(Math.max(box.width, box.height) * 1.4, frame.width, frame.height);
	const cx = box.x + box.width / 2;
	const cy = box.y + box.height / 2;
	const x = Math.min(Math.max(0, cx - size / 2), frame.width - size);
	const y = Math.min(Math.max(0, cy - size / 2), frame.height - size);
	return { x, y, size };
}
