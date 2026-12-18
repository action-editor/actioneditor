/**
 * Captions in another language, kept in time with the speech.
 *
 * A cue holds a few words of a sentence. Translated one cue at a time, those
 * words lose their sentence: the tab's translator (Marian opus-mt, trained
 * largely on film subtitles) turned the closing fragment "captions." into
 * "- ¿Qué?" and a middle line's "speech" into "palabra.". So the cues are
 * joined back into sentences, each sentence is translated whole, and its
 * translation is shared back over the cues it came from in proportion to their
 * length, at word boundaries.
 *
 * Each translated word then gets a time inside its cue (word-by-word, karaoke,
 * bounce and typewriter need them): the cue's span shared out by word length,
 * following where the cue's own speech was, so a pause inside a cue stays a
 * pause and no word leaves its cue.
 *
 * Pure: the translator is passed in (services/caption-translate.ts).
 */

export interface TimedWord {
	text: string;
	startTime: number;
	endTime: number;
}

/** What this needs of a cue; the cue types elsewhere carry more. */
export interface CueForTranslation {
	text: string;
	startTime?: unknown;
	endTime?: unknown;
	trackId?: unknown;
	/** The spoken words' times, when the cue has them: the shape of the speech inside the cue. */
	words?: unknown;
}

/** A cue's new text and times. Null: the cue is dropped, its time given to a neighbour. Undefined: left as it is. */
export interface CuePatch {
	text: string;
	startTime?: number;
	endTime?: number;
	/** Absent when the cue has no times to share out. */
	words?: TimedWord[];
}

/** Translates lines one to one, in order. */
export type TranslateLinesFn = (lines: string[]) => Promise<string[]>;

/** A cue that ends a sentence ends its group. */
const SENTENCE_END = /[.!?…。！？]["'”’»)\]]*$/;
/** A pause this long between cues starts a new group even without a full stop. */
export const SENTENCE_GAP_SEC = 2.5;
/** A group without a full stop is closed at a cue boundary once it is this long. */
export const MAX_GROUP_CHARS = 280;
/** A silence this long between two spoken words inside a cue is a pause a translated word should not start in. */
const PAUSE_SEC = 0.3;

const QUESTION = /[?¿？]/;
const LEADING_DASH = /^\s*[-–—]\s*/;
/** Scripts written without spaces between words. */
const UNSPACED = /[぀-ヿ㐀-鿿豈-﫿]/;
const UNSPACED_BREAK = /[、。，！？；：,.!?;:]/;

function num(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Letters and digits: what a word's length is measured in. */
function letters(text: string): number {
	return text.replace(/[^\p{L}\p{N}]/gu, "").length;
}

/** A word's share of a line: its length, plus one for the break after it, so a short word still gets a moment. */
function wordWeight(word: string): number {
	return Math.max(1, letters(word)) + 1;
}

/** A line's length in the same measure as its words. */
function lineWeight(text: string): number {
	return Math.max(1, squash(text).split(" ").filter(Boolean).reduce((a, w) => a + wordWeight(w), 0));
}

function squash(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * Consecutive cues joined into sentences, as lists of cue indices. A group ends
 * after a cue that ends a sentence, before a long pause, before a cue on
 * another track or out of time order, or once it is long. Cues with no text
 * belong to no group.
 */
export function groupCuesIntoSentences(cues: readonly CueForTranslation[]): number[][] {
	const groups: number[][] = [];
	let current: number[] = [];
	let chars = 0;
	const close = () => {
		if (current.length) groups.push(current);
		current = [];
		chars = 0;
	};
	for (let i = 0; i < cues.length; i++) {
		const cue = cues[i];
		const text = squash(cue.text ?? "");
		if (!text) continue;
		const prev = current.length ? cues[current[current.length - 1]] : null;
		if (prev) {
			const prevEnd = num(prev.endTime);
			const prevStart = num(prev.startTime);
			const start = num(cue.startTime);
			const gap = prevEnd !== null && start !== null ? start - prevEnd : 0;
			const backwards = prevStart !== null && start !== null && start < prevStart;
			if ((prev.trackId ?? null) !== (cue.trackId ?? null) || gap > SENTENCE_GAP_SEC || backwards || chars >= MAX_GROUP_CHARS) {
				close();
			}
		}
		current.push(i);
		chars += text.length + 1;
		if (SENTENCE_END.test(text)) close();
	}
	close();
	return groups;
}

/**
 * A group's translation shared back over its cues in proportion to the
 * source cues' lengths, cut at word boundaries (a character boundary for a
 * script written without spaces, after a comma or stop when one is near).
 * Every cue gets something when there are at least as many words as cues;
 * otherwise the cues left without words get "".
 */
export function shareTranslation(translated: string, sources: readonly string[]): string[] {
	const k = sources.length;
	const text = squash(translated);
	if (k === 0) return [];
	if (k === 1) return [text];
	const unspaced = !/\s/.test(text) && UNSPACED.test(text);
	const units = unspaced ? Array.from(text) : text.split(" ").filter(Boolean);
	const joiner = unspaced ? "" : " ";
	const m = units.length;
	if (m === 0) return sources.map(() => "");
	const sourceWeights = sources.map(lineWeight);
	const sourceTotal = sourceWeights.reduce((a, b) => a + b, 0);
	const unitWeights = units.map((u) => (unspaced ? 1 : wordWeight(u)));
	const unitTotal = unitWeights.reduce((a, b) => a + b, 0);
	// Where each unit starts, as a share of the translation.
	const startAt: number[] = [];
	let acc = 0;
	for (const w of unitWeights) {
		startAt.push(acc / unitTotal);
		acc += w;
	}
	startAt.push(1);
	// Cut j: the unit index where cue j+1 starts.
	const cuts: number[] = [];
	let target = 0;
	for (let j = 0; j < k - 1; j++) {
		target += sourceWeights[j] / sourceTotal;
		let best = 1;
		let bestScore = Number.POSITIVE_INFINITY;
		for (let i = 1; i < m; i++) {
			// A cut just after a comma or a stop reads better; prefer it when it is close.
			const afterBreak = UNSPACED_BREAK.test(units[i - 1].slice(-1));
			const score = Math.abs(startAt[i] - target) - (afterBreak ? 0.06 : 0);
			if (score < bestScore) {
				bestScore = score;
				best = i;
			}
		}
		cuts.push(m === 1 ? (target < 0.5 ? 0 : 1) : best);
	}
	if (m >= k) {
		// Every cue gets at least one unit, in order.
		for (let j = 0; j < cuts.length; j++) cuts[j] = Math.max(cuts[j], j === 0 ? 1 : cuts[j - 1] + 1);
		for (let j = cuts.length - 1; j >= 0; j--) cuts[j] = Math.min(cuts[j], j === cuts.length - 1 ? m - 1 : cuts[j + 1] - 1, m - (k - 1 - j));
	} else {
		for (let j = 1; j < cuts.length; j++) cuts[j] = Math.max(cuts[j], cuts[j - 1]);
	}
	const out: string[] = [];
	let from = 0;
	for (let j = 0; j < k; j++) {
		const to = j < k - 1 ? cuts[j] : m;
		out.push(units.slice(from, Math.max(from, to)).join(joiner));
		from = Math.max(from, to);
	}
	return out;
}

/** The words a translated cue is timed by: spaced words, or phrases for a script without spaces. */
export function captionTokens(text: string): string[] {
	const clean = squash(text);
	if (!clean) return [];
	if (/\s/.test(clean) || !UNSPACED.test(clean)) return clean.split(" ").filter(Boolean);
	const out: string[] = [];
	let current = "";
	for (const ch of Array.from(clean)) {
		current += ch;
		if (UNSPACED_BREAK.test(ch)) {
			out.push(current);
			current = "";
		}
	}
	if (current) out.push(current);
	return out;
}

/** Spoken words inside the cue's span, in order, with how much of the speech each is. */
function speechShape(cue: { start: number; end: number; words?: unknown }): Array<{ start: number; end: number; weight: number }> {
	if (!Array.isArray(cue.words)) return [];
	const out: Array<{ start: number; end: number; weight: number }> = [];
	for (const w of cue.words as unknown[]) {
		if (!w || typeof w !== "object") continue;
		const rec = w as { text?: unknown; startTime?: unknown; endTime?: unknown };
		const s = num(rec.startTime);
		const e = num(rec.endTime);
		if (s === null || e === null) continue;
		const start = Math.max(cue.start, Math.min(cue.end, s));
		const end = Math.max(cue.start, Math.min(cue.end, e));
		if (!(end > start)) continue;
		out.push({ start, end, weight: wordWeight(typeof rec.text === "string" ? rec.text : "") });
	}
	return out.sort((a, b) => a.start - b.start);
}

const ms = (t: number) => Math.round(t * 1000) / 1000;

/**
 * Times for a translated cue's words: the cue's span shared out over them by
 * length. Where the cue's spoken words are known, a share of the text is
 * placed where that share of the speech was, so a pause inside the cue stays
 * one; otherwise the span is shared evenly by length. The first word starts at
 * the cue's start and the last ends at its end; each word lasts until the next
 * one starts, as the transcribed cues do (lib/caption/subtitle-builder.ts).
 */
export function translatedWordTimes(text: string, cue: { startTime: number; endTime: number; words?: unknown }): TimedWord[] {
	const tokens = captionTokens(text);
	const start = cue.startTime;
	const end = cue.endTime;
	if (tokens.length === 0 || !Number.isFinite(start) || !Number.isFinite(end) || !(end > start)) return [];
	const weights = tokens.map(wordWeight);
	const total = weights.reduce((a, b) => a + b, 0);
	const shares: number[] = [];
	let acc = 0;
	for (const w of weights) {
		shares.push(acc / total);
		acc += w;
	}
	const evenly = shares.map((f) => start + f * (end - start));
	const shape = speechShape({ start, end, words: cue.words });
	let starts = evenly;
	if (shape.length > 0) {
		const shapeTotal = shape.reduce((a, b) => a + b.weight, 0);
		const timeAt = (f: number): number => {
			let before = 0;
			for (let i = 0; i < shape.length; i++) {
				const w = shape[i];
				const share = w.weight / shapeTotal;
				if (f < before + share) {
					const into = (f - before) / share;
					const next = shape[i + 1];
					// Past the middle of a word a pause follows: the word belongs after the pause.
					if (next && into > 0.5 && next.start - w.end > PAUSE_SEC) return next.start;
					return w.start + into * (w.end - w.start);
				}
				before += share;
			}
			return shape[shape.length - 1].end;
		};
		starts = shares.map(timeAt);
		starts[0] = start;
		// Keep every word on screen for a moment, in order, inside the cue.
		const eps = Math.max(0.001, Math.min(0.04, (end - start) / (tokens.length * 4)));
		for (let i = 1; i < starts.length; i++) starts[i] = Math.max(starts[i], starts[i - 1] + eps);
		if (starts[starts.length - 1] > end - eps) starts = evenly;
	}
	return tokens.map((t, i) => ({
		text: t,
		startTime: ms(starts[i]),
		endTime: ms(i + 1 < tokens.length ? starts[i + 1] : end),
	}));
}

/**
 * The failure shapes a short line comes back in: a dialogue dash the source
 * did not start with, a question the source did not ask, or far more words
 * than went in. The dash and the question marks are taken off; `suspect`
 * says the line was in one of those shapes.
 */
export function cleanTranslation(source: string, translated: string): { text: string; suspect: boolean } {
	let text = squash(translated);
	const src = squash(source);
	let suspect = text.length === 0;
	if (LEADING_DASH.test(text) && !LEADING_DASH.test(src)) {
		text = text.replace(LEADING_DASH, "");
		suspect = true;
	}
	if (QUESTION.test(text) && !QUESTION.test(src)) {
		text = squash(text.replace(/[¿]/g, "").replace(/\s*[?？]+/g, "."))
			.replace(/\.{2,}/g, ".")
			.replace(/^\.\s*/, "");
		suspect = true;
	}
	const srcWords = src.split(" ").filter(Boolean).length;
	const outWords = text.split(" ").filter(Boolean).length;
	if (srcWords <= 3 && outWords > srcWords * 4 + 2) suspect = true;
	return { text, suspect };
}

/** A line's closing punctuation, to put back on a line translated without it. */
function closingPunctuation(text: string): string {
	return text.match(/[.!?…。！？]+["'”’»)\]]*$/)?.[0] ?? "";
}

function capitalizeLike(model: string, text: string): string {
	const first = model.match(/\p{L}/u)?.[0];
	if (!first || first === first.toLowerCase() || !text) return text;
	return text.replace(/\p{L}/u, (c) => c.toUpperCase());
}

/**
 * Translate caption cues by sentence and share the sentences back over the
 * cues (see the module comment). The result lines up with `cues`: a patch, or
 * undefined for a cue left as it is (no text), or null for a cue whose share of
 * a sentence came back empty, whose time goes to the cue before it in the
 * sentence (or after it, for the first).
 *
 * A short sentence that comes back in a failure shape (cleanTranslation) is
 * asked again as bare words; when that fails too, it keeps its own words, which
 * is better than a confident wrong line.
 */
export async function translateCaptionCues(
	cues: readonly CueForTranslation[],
	translate: TranslateLinesFn,
): Promise<Array<CuePatch | null | undefined>> {
	const out: Array<CuePatch | null | undefined> = cues.map(() => undefined);
	const groups = groupCuesIntoSentences(cues);
	if (groups.length === 0) return out;
	const sentences = groups.map((g) => squash(g.map((i) => cues[i].text).join(" ")));
	const raw = await translate(sentences);
	for (let gi = 0; gi < groups.length; gi++) {
		const group = groups[gi];
		const source = sentences[gi];
		let { text, suspect } = cleanTranslation(source, raw[gi] ?? "");
		if (suspect && source.split(" ").length <= 3) {
			const bare = source.replace(/[.!?…。！？]+["'”’»)\]]*$/, "").trim();
			const lowered = /^\p{Lu}\p{Ll}/u.test(bare) ? bare.charAt(0).toLowerCase() + bare.slice(1) : bare;
			const again = bare ? cleanTranslation(bare, (await translate([lowered]))[0] ?? "") : { text: "", suspect: true };
			text = again.suspect || !again.text ? source : capitalizeLike(source, `${again.text.replace(/[.!?…。！？]+$/, "")}${closingPunctuation(source)}`);
		}
		if (!text) text = source;
		const shares = shareTranslation(text, group.map((i) => squash(cues[i].text)));
		// A cue whose share came back empty gives its time to the cue before it
		// in the sentence or, at the sentence's start, to the cue after it.
		const spans: Array<{ keep: number; indices: number[]; text: string }> = [];
		let pending: number[] = [];
		for (let j = 0; j < group.length; j++) {
			const i = group[j];
			if (!shares[j]) {
				if (spans.length) spans[spans.length - 1].indices.push(i);
				else pending.push(i);
				continue;
			}
			spans.push({ keep: i, indices: [...pending, i], text: shares[j] });
			pending = [];
		}
		for (const span of spans) {
			const own = cues[span.keep];
			// Its own words came back (a line kept as it was): its own times still fit.
			if (span.indices.length === 1 && span.text === squash(own.text)) continue;
			const members = span.indices.map((i) => cues[i]);
			const starts = members.map((c) => num(c.startTime));
			const ends = members.map((c) => num(c.endTime));
			const patch: CuePatch = { text: span.text };
			if (starts.every((t) => t !== null) && ends.every((t) => t !== null)) {
				const startTime = Math.min(...(starts as number[]));
				const endTime = Math.max(...(ends as number[]));
				if (startTime !== num(own.startTime)) patch.startTime = startTime;
				if (endTime !== num(own.endTime)) patch.endTime = endTime;
				const words = members.flatMap((c) => (Array.isArray(c.words) ? (c.words as unknown[]) : []));
				const timed = translatedWordTimes(span.text, { startTime, endTime, words });
				if (timed.length) patch.words = timed;
			}
			for (const i of span.indices) out[i] = i === span.keep ? patch : null;
		}
	}
	return out;
}
