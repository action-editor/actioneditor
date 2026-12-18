/**
 * Caption cues a phone can read: at most two lines, each a bounded number of
 * characters, broken at the end of a sentence or clause rather than wherever
 * the word count ran out. The canvas renderer shows a cue's words in lines of
 * `wordsPerLine`, so each cue also says how many words its first line takes.
 */

import { captionWordsSpaced, joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";

export interface CaptionChunkWord {
	text: string;
	start: number;
	end: number;
}

export interface CaptionCue {
	words: CaptionChunkWord[];
	/** The words laid out as the renderer draws them. */
	lines: string[];
	/** Words on the first line: what the renderer needs to draw the same lines. */
	wordsPerLine: number;
	start: number;
	end: number;
}

export interface CaptionChunkOptions {
	/** Characters a line holds before it wraps. 30 is a 64 px face across a 1080 px frame. */
	maxCharsPerLine?: number;
	/** Lines a cue shows at once: one or two. */
	maxLines?: 1 | 2;
	/** Seconds a cue stays before the next takes over. */
	maxSeconds?: number;
	/** Words a cue holds at most, whatever the characters allow. */
	maxWords?: number;
	/** Silence between two words that starts a new cue. */
	maxGapSeconds?: number;
}

const DEFAULTS: Required<CaptionChunkOptions> = {
	maxCharsPerLine: 30,
	maxLines: 2,
	maxSeconds: 4.5,
	maxWords: 10,
	maxGapSeconds: 1,
};

// Latin and the full-width marks Chinese and Japanese end sentences and clauses with.
const SENTENCE_END = /[.!?\u3002\uff01\uff1f]["')\]\u300d\u300f]*$/;
const CLAUSE_END = /[,;:\u3001\uff0c\uff1b\uff1a]["')\]\u300d\u300f]*$/;

/** A character drawn about twice as wide as a Latin letter: Han, kana, Hangul and full-width forms. */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u;

/** A line's width in Latin characters: a Chinese or Japanese character counts as two. */
function lineWidth(text: string): number {
	let n = 0;
	for (const ch of text) n += WIDE.test(ch) ? 2 : 1;
	return n;
}

/**
 * Words toward the cue's word cap. Whisper gives Chinese and Japanese one word
 * per character or two, so ten of them were a third of a line; they count by
 * their width instead, a Latin word's worth (five letters) at a time.
 */
function wordCount(words: CaptionChunkWord[]): number {
	return words.reduce((n, w, i) => {
		const spaced = i === 0 || captionWordsSpaced(words[i - 1].text, w.text);
		return n + (spaced && !WIDE.test(w.text) ? 1 : lineWidth(w.text) / 5);
	}, 0);
}

function chars(words: CaptionChunkWord[]): number {
	return lineWidth(joinCaptionWords(words.map((w) => w.text)));
}

/**
 * How the renderer splits a cue: the first `wordsPerLine` words, then the rest,
 * so the first line holds at least half the words. Of those splits, the one
 * whose longer line is shortest: half of seventeen Chinese words can be most of
 * the width when the words are one and two characters long.
 */
function cueLineWords(words: CaptionChunkWord[], maxCharsPerLine: number, maxLines: 1 | 2): CaptionChunkWord[][] {
	if (words.length === 0) return [];
	if (maxLines === 1 || words.length === 1 || chars(words) <= maxCharsPerLine) return [words];
	let best = Math.ceil(words.length / 2);
	let bestWidth = Math.max(chars(words.slice(0, best)), chars(words.slice(best)));
	for (let k = best + 1; k < words.length; k++) {
		const width = Math.max(chars(words.slice(0, k)), chars(words.slice(k)));
		if (width < bestWidth) {
			best = k;
			bestWidth = width;
		}
	}
	return [words.slice(0, best), words.slice(best)];
}

/** The cue's lines as text, spaced the way the words' script is written. */
export function cueLines(words: CaptionChunkWord[], maxCharsPerLine: number, maxLines: 1 | 2): string[] {
	return cueLineWords(words, maxCharsPerLine, maxLines).map((line) => joinCaptionWords(line.map((w) => w.text)));
}

function fits(words: CaptionChunkWord[], o: Required<CaptionChunkOptions>): boolean {
	if (wordCount(words) > o.maxWords) return false;
	const lines = cueLineWords(words, o.maxCharsPerLine, o.maxLines);
	return lines.length <= o.maxLines && lines.every((line) => chars(line) <= o.maxCharsPerLine || line.length === 1);
}

function toCue(words: CaptionChunkWord[], o: Required<CaptionChunkOptions>): CaptionCue {
	const split = cueLineWords(words, o.maxCharsPerLine, o.maxLines);
	const lines = split.map((line) => joinCaptionWords(line.map((w) => w.text)));
	return {
		words,
		lines,
		wordsPerLine: split.length > 1 ? split[0].length : words.length,
		start: words[0]?.start ?? 0,
		end: words[words.length - 1]?.end ?? 0,
	};
}

/** Split timed words into readable cues. Words keep their own timing. */
export function chunkCaptionWords(
	words: ReadonlyArray<CaptionChunkWord>,
	opts: CaptionChunkOptions = {},
): CaptionCue[] {
	const o = { ...DEFAULTS, ...opts };
	const clean = words.map((w) => ({ ...w, text: w.text.trim() })).filter((w) => w.text.length > 0);
	const cues: CaptionCue[] = [];
	let current: CaptionChunkWord[] = [];
	const flush = () => {
		if (current.length > 0) cues.push(toCue(current, o));
		current = [];
	};
	for (const word of clean) {
		if (current.length > 0) {
			const last = current[current.length - 1];
			const tooLong = word.end - (current[0]?.start ?? word.start) > o.maxSeconds;
			const gap = word.start - last.end > o.maxGapSeconds;
			if (tooLong || gap || !fits([...current, word], o)) flush();
		}
		current.push(word);
		const text = word.text;
		if (SENTENCE_END.test(text)) {
			flush();
			continue;
		}
		// A clause end once the cue is most of the way full: break here rather
		// than mid-phrase a few words later.
		const capacity = o.maxCharsPerLine * o.maxLines;
		if (CLAUSE_END.test(text) && chars(current) >= capacity * 0.55) flush();
	}
	flush();
	return cues;
}

/**
 * Characters a caption line holds at `fontPx` across `canvasWidth`: a bold
 * sans face averages ~0.56 em per character, and the line keeps a margin on
 * each side. A 64 px face on a 1080 px frame gives 25; the 30-character
 * default assumed a smaller face and ran off both edges of a 9:16 frame.
 */
export function captionCharsPerLine(canvasWidth: number, fontPx: number): number {
	if (!(canvasWidth > 0) || !(fontPx > 0)) return 30;
	return Math.max(12, Math.min(34, Math.floor((canvasWidth * 0.84) / (fontPx * 0.56))));
}

/** Caption font scale for a canvas height: 32 px reads on a 960 px frame, not a 1920 px one. */
export function captionFontScaleForCanvas(canvasHeight: number): number {
	if (!(canvasHeight > 0)) return 1;
	return Math.min(2.2, Math.max(1, Math.round((canvasHeight / 960) * 100) / 100));
}
