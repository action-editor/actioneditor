/**
 * Segments: the transcript as sentences, each with its word timings and
 * its voice (plan D6, G4). A segment is what cards are cut over, so it is
 * closed where lib/cards/chunk.ts sentencesOf closes a sentence (a full
 * stop, question mark or ellipsis, or a pause of 0.8 s) and takes its voice
 * the same way (most time shared with a turn; a short interjection inside
 * one voice's say keeps that voice). One rule more: a run-on sentence is cut
 * at its longest pause until it is 30 s or shorter. These are SEGMENT_RULES,
 * versioned apart from the card rules so a card change does not move them.
 *
 * Rules are decided on the seconds as written, then every time becomes
 * whole ms (ids.ts ms). Words keep their text as written.
 */

import { isNoSpeechTranscript, isStaleNoSpeechTranscript } from "@/lib/transcript/no-speech";
import { assertUniqueIds, KIND_CODES, ms, recordId, suffixRepeats, voiceKey } from "./ids";
import { type BuildOptions, baseOf, isRow, numAt, offsetOf, type RecordFile, strAt, type TurnIn, withSome } from "./input";
import { SEGMENT_RULES, type SegmentRecord, type WordTiming } from "./types";

/** lib/cards/chunk.ts SENTENCE_PAUSE_SEC. */
export const SEGMENT_PAUSE_SEC = 0.8;
/** lib/cards/chunk.ts INTERJECTION_SEC. */
export const SEGMENT_INTERJECTION_SEC = 1.5;
export const SEGMENT_MAX_SEC = 30;

const CLOSES = /[.?!…]["')\]]?$/;
const ASKS = /\?["')\]]?$/;

/** The transcript document as transcript_json (or a tab's transcript) holds it. */
export interface TranscriptIn {
	model?: string | null;
	language?: string | null;
	words?: unknown;
	noSpeech?: boolean;
}

/** A word a segment can hold, with its place in the transcript's `words`. */
export interface KeptWord {
	i: number;
	text: string;
	start: number;
	end: number;
}

/** The words in order: text and finite times; deleted and empty ones left out (lib/cards/store.ts wordsFromTranscriptJson does the same). */
export function keptWords(words: unknown): KeptWord[] {
	if (!Array.isArray(words)) return [];
	const out: KeptWord[] = [];
	words.forEach((raw, i) => {
		if (!isRow(raw) || raw.deleted === true) return;
		const text = typeof raw.text === "string" ? raw.text : typeof raw.word === "string" ? raw.word : "";
		const start = numAt(raw, "start");
		const end = numAt(raw, "end");
		if (!text.trim() || start === undefined || end === undefined) return;
		out.push({ i, text, start, end: Math.max(start, end) });
	});
	return out;
}

interface Sentence {
	a: number;
	b: number;
	t0: number;
	t1: number;
	question: boolean;
	voice: number | null;
}

function turnsOf(turns: readonly TurnIn[] | undefined): Array<[number, number, number]> {
	const out: Array<[number, number, number]> = [];
	for (const t of turns ?? []) {
		const start = numAt(t, "start", "start_sec");
		const end = numAt(t, "end", "end_sec");
		if (Number.isInteger(t.voice) && t.voice >= 0 && start !== undefined && end !== undefined && end > start) out.push([t.voice, start, end]);
	}
	return out;
}

/** The voice that shares the most time with [t0, t1] (lib/cards/chunk.ts voiceIn). */
function voiceIn(turns: ReadonlyArray<[number, number, number]>, t0: number, t1: number): number | null {
	const seconds = new Map<number, number>();
	for (const [voice, a, b] of turns) {
		const shared = Math.min(b, t1) - Math.max(a, t0);
		if (shared > 0) seconds.set(voice, (seconds.get(voice) ?? 0) + shared);
	}
	let best: number | null = null;
	let most = 0;
	for (const [voice, s] of seconds) {
		if (s > most) {
			best = voice;
			most = s;
		}
	}
	return best;
}

function sentence(words: readonly KeptWord[], a: number, b: number): Sentence {
	const t0 = words[a].start;
	return { a, b, t0, t1: Math.max(words[b - 1].end, t0 + 0.05), question: ASKS.test(words[b - 1].text.trim()), voice: null };
}

/** Cut [a, b) at its longest pause until each part is SEGMENT_MAX_SEC or shorter. */
function capped(words: readonly KeptWord[], a: number, b: number, out: Sentence[]): void {
	const whole = sentence(words, a, b);
	if (whole.t1 - whole.t0 <= SEGMENT_MAX_SEC || b - a < 2) {
		out.push(whole);
		return;
	}
	let cut = a + 1;
	let widest = Number.NEGATIVE_INFINITY;
	for (let i = a + 1; i < b; i++) {
		const gap = words[i].start - words[i - 1].end;
		if (gap > widest) {
			widest = gap;
			cut = i;
		}
	}
	capped(words, a, cut, out);
	capped(words, cut, b, out);
}

/** The kept words as sentences with their voices. Exported for the tie to lib/cards/chunk.ts sentencesOf. */
export function segmentSentences(words: readonly KeptWord[], turns?: readonly TurnIn[]): Sentence[] {
	const out: Sentence[] = [];
	let a = 0;
	for (let i = 0; i < words.length; i++) {
		const next = words[i + 1];
		const closes = CLOSES.test(words[i].text.trim()) || !next || next.start - words[i].end >= SEGMENT_PAUSE_SEC;
		if (!closes) continue;
		capped(words, a, i + 1, out);
		a = i + 1;
	}
	const list = turnsOf(turns);
	if (list.length) for (const s of out) s.voice = voiceIn(list, s.t0, s.t1);
	for (let s = 1; s + 1 < out.length; s++) {
		const cur = out[s];
		if (cur.t1 - cur.t0 >= SEGMENT_INTERJECTION_SEC) continue;
		const before = out[s - 1].voice;
		if (before != null && before === out[s + 1].voice && cur.voice !== before && !cur.question) cur.voice = before;
	}
	return out;
}

/**
 * A transcript with no speech in it: saved as no speech, or a stock
 * hallucination saved before the guard ran (lib/transcript/no-speech.ts).
 * Cards read the second as no words too (lib/cards/store.ts
 * wordsFromTranscriptJson), so it makes no segments.
 */
export function transcriptHasNoSpeech(transcript: unknown): boolean {
	return isNoSpeechTranscript(transcript) || isStaleNoSpeechTranscript(transcript);
}

/** The transcript's stamp: how many words, and where the last ends (the card build's transcript stamp without its rules). */
export function transcriptStamp(words: readonly KeptWord[]): string {
	return `${words.length}:${words.length ? ms(words[words.length - 1].end) : 0}`;
}

/**
 * One file's transcript as segment records. `turns` are the who-is-talking
 * turns (source_speaker_turns), when that pass has run. A transcript that
 * heard no speech has no segments.
 */
export function segmentsFromTranscript(
	file: RecordFile,
	transcript: TranscriptIn | null | undefined,
	turns?: readonly TurnIn[],
	opts?: BuildOptions,
): SegmentRecord[] {
	if (!transcript || transcriptHasNoSpeech(transcript)) return [];
	const offset = offsetOf(opts);
	const words = keptWords(transcript.words);
	const model = strAt(transcript, "model");
	const language = strAt(transcript, "language");
	const stamp = transcriptStamp(words);
	const records = segmentSentences(words, turns).map((s) => {
		const held = words.slice(s.a, s.b);
		const timings: WordTiming[] = held.map((w) => [ms(w.start) + offset, Math.max(ms(w.end), ms(w.start)) + offset, w.text]);
		const t0 = ms(s.t0) + offset;
		const t1 = ms(s.t1) + offset;
		const text = held
			.map((w) => w.text.trim())
			.join(" ")
			.replace(/\s+/g, " ");
		const record: SegmentRecord = {
			...baseOf(file, "segment", recordId(file.key, KIND_CODES.segment, [t0, t1]), t0, t1, text),
			rules: SEGMENT_RULES,
			words: timings,
			w0: held[0].i,
			w1: held[held.length - 1].i + 1,
			keys: s.voice == null ? [] : [`person:${voiceKey(file.key, s.voice)}`],
			question: s.question,
		};
		return withSome(record, { model, language, stamp, voice: s.voice ?? undefined });
	});
	const unique = suffixRepeats(records);
	assertUniqueIds(unique);
	return unique;
}

/** The words back as transcript_json words, in order, in the address's seconds (`offsetMs` taken off). */
export function transcriptFromSegments(
	segments: readonly SegmentRecord[],
	opts?: BuildOptions,
): { model?: string; language?: string; text: string; words: Array<{ text: string; start: number; end: number }> } {
	const offset = offsetOf(opts);
	const ordered = [...segments].sort((x, y) => x.w0 - y.w0 || x.t0_ms - y.t0_ms);
	const words = ordered.flatMap((s) => s.words.map(([start, end, text]) => ({ text, start: (start - offset) / 1000, end: (end - offset) / 1000 })));
	const out: { model?: string; language?: string; text: string; words: typeof words } = {
		text: ordered.map((s) => s.text).join(" "),
		words,
	};
	const first = ordered[0];
	if (first?.model) out.model = first.model;
	if (first?.language) out.language = first.language;
	return out;
}
