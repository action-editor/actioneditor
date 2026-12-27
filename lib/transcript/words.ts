/**
 * Whisper word lists: one piece's words joined onto the words before it, and
 * a stored list repaired for reading.
 *
 * Every transcriber here cuts long audio into pieces that overlap: 60 s chunks
 * every 50 s (the tab, box Chrome and the Salad replica), a split upload's
 * parts (20 s), and inside transformers.js 29 s windows every 19 s; the tab
 * also hears a stretch around a gap again. Both pieces hear the overlap, and
 * their copies of it seldom agree to the frame: the first words of a piece
 * that opens mid-speech are often timed late.
 *
 * - The tab matched copies by time alone (the same word within 0.5 s) and
 *   appended the rest, so a copy timed further off was kept and landed after
 *   the earlier piece's last word, out of time order; the gap fill then saw a
 *   hole there and heard the stretch again, adding a copy with the very same
 *   times.
 * - The Salad merge and the split-upload merge keep the earlier piece's words
 *   up to the end of its last word, so when that word runs on to the end of
 *   its audio the later piece's words under it are lost.
 * - transformers.js ends a word where the next one starts (openai-whisper and
 *   faster-whisper cap such a word at sentence ends), so a word before a pause
 *   or a cough runs over it.
 *
 * joinTranscriptPieces pairs the two copies of the overlap word by word, in
 * order, and cuts at a word both pieces heard at the same moment, away from
 * both pieces' edges: the earlier piece's words before it, the later piece's
 * from it on. A word only the other piece heard goes in where the kept words
 * leave room for it (a word is a sound: two words over one sound are two
 * readings of it, and the kept piece's reading stands).
 *
 * fillTranscriptWords adds words heard again (the tab's gap fill) where the
 * existing words leave room, never replacing one.
 *
 * repairTranscriptWords reads a list as stored: where the stored order steps
 * back in time a later piece was appended out of order (or a stretch heard
 * again was spliced in), and each such run is filled into the words before
 * it; a word stored twice over one sound is kept once; and a word that ran
 * over a pause ends where the transcript's own timing says words end
 * (boundWordLengths). It never changes what is stored.
 *
 * Pure, no imports: the tab, box Chrome and the server use the same rules.
 */

export interface TimedWord {
	text: string;
	start: number;
	end: number;
}

/**
 * Two pieces' copies of one word can be timed this far apart (seconds) and
 * still pair. The tab's old 0.5 s missed copies timed 0.6 s late. Pairs are
 * made in order, as many as there can be, so a quick "no, no" stays two words
 * and a repeated word is not paired with its neighbour's copy.
 */
export const SAME_WORD_SEC = 1;

/** A piece's first words, up to this far into its audio, may be timed late together (they open mid-speech). */
const LATE_ZONE_SEC = 3.5;

/** A piece's first word this close to the start of its audio was put there by Whisper, not heard there. */
const OPENING_SEC = 0.3;

/** A pair whose two copies start this close agrees: the pieces' clocks meet there. */
const AGREE_SEC = 0.12;

/**
 * An earlier piece's word that starts this far past the end of its own audio
 * is not its own (salad-transcribe mergeParts' tolerance).
 */
const STALE_SEC = 0.15;

/** The stored order may step back this far (equal starts, rounding) without a later piece starting. */
const LATE_SEC = 0.15;

/**
 * Word lengths. openai-whisper and faster-whisper end a long word at a
 * sentence end at twice the median word length, the median capped at 0.7 s
 * (whisper/timing.py). Here every word is held to that, scaled by its letters
 * against the median word's so a long word keeps its length; the median is
 * the transcript's own.
 */
const LENGTH_FACTOR = 2;
const MEDIAN_CAP_SEC = 0.7;
/** Fewer timed words than this give no median worth measuring by. */
const MEDIAN_SAMPLE = 8;
/** The shortest a word's sound is taken to be. */
const MIN_SOUND_SEC = 0.05;
/** Without a median, a word's sound is taken to last at most this long. */
const FALLBACK_SOUND_SEC = 1;

/** The cell budget for pairing two overlaps word by word; past it pairs are found greedily. */
const ALIGN_CELLS = 250_000;

/** The earlier piece ("a") or the later one ("b"). */
type Side = "a" | "b";

/** A word's text for comparing two copies: letters and digits, lower case. */
export function wordKey(text: string): string {
	return String(text ?? "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, "");
}

function letters(text: string): number {
	return Math.max(1, wordKey(text).length);
}

function median(values: number[]): number {
	const sorted = [...values].sort((x, y) => x - y);
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function finite<T extends TimedWord>(w: T | null | undefined): w is T {
	return !!w && Number.isFinite(w.start) && Number.isFinite(w.end);
}

/** Sorted by start; equal starts keep their order. The same array when it already is. */
function inOrder<T extends TimedWord>(words: readonly T[]): T[] {
	for (let i = 1; i < words.length; i++) {
		if (words[i].start < words[i - 1].start) {
			return words
				.map((w, k) => ({ w, k }))
				.sort((x, y) => x.w.start - y.w.start || x.k - y.k)
				.map((x) => x.w);
		}
	}
	return words as T[];
}

/** The first index whose start is at least t (words sorted by start). */
function firstAtOrAfter(words: readonly TimedWord[], t: number): number {
	let lo = 0;
	let hi = words.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (words[mid].start < t) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/**
 * How long a word typically lasts in this list: the median length (at most
 * 0.7 s) times its letters over the median word's. Null when fewer than
 * MEDIAN_SAMPLE words have a length.
 */
function typicalLength(words: readonly TimedWord[]): ((w: TimedWord) => number) | null {
	const lengths: number[] = [];
	const sizes: number[] = [];
	for (const w of words) {
		const d = w.end - w.start;
		if (!(d > 0) || !Number.isFinite(d)) continue;
		lengths.push(d);
		sizes.push(letters(w.text));
	}
	if (lengths.length < MEDIAN_SAMPLE) return null;
	const typical = Math.min(MEDIAN_CAP_SEC, median(lengths));
	if (!(typical > 0)) return null;
	const typicalLetters = Math.max(1, median(sizes));
	return (w) => typical * Math.max(1, letters(w.text) / typicalLetters);
}

/** The longest a word may last, from the list's own timing; null when the list is too short to tell. */
export function wordLengthCap(words: readonly TimedWord[]): ((w: TimedWord) => number) | null {
	const typical = typicalLength(words);
	return typical ? (w) => LENGTH_FACTOR * typical(w) : null;
}

/**
 * Words that run longer than wordLengthCap allows end there; starts and
 * everything else are kept. A list too short to judge is returned as it is.
 */
export function boundWordLengths<T extends TimedWord>(words: readonly T[]): { words: T[]; bounded: number } {
	const cap = wordLengthCap(words);
	if (!cap) return { words: [...words], bounded: 0 };
	let bounded = 0;
	const out = words.map((w) => {
		const most = cap(w);
		if (!(w.end - w.start > most)) return w;
		bounded++;
		return { ...w, end: w.start + most };
	});
	return { words: out, bounded };
}

/**
 * How long a word's sound lasts from its start: its own length, at most its
 * typical length. A word both pieces heard takes the shorter of its two
 * copies (`heard`): Whisper ends a word where the next one starts, so a piece
 * that missed the next word runs this one over it, and the other piece's copy
 * says where it really stopped.
 */
type Sound = (w: TimedWord) => number;

function soundOf(words: readonly TimedWord[], heard?: ReadonlyMap<TimedWord, number>): Sound {
	const typical = typicalLength(words);
	return (w) =>
		Math.max(
			MIN_SOUND_SEC,
			Math.min(heard?.get(w) ?? w.end - w.start, typical ? typical(w) : FALLBACK_SOUND_SEC),
		);
}

/** For each pair, the copy kept (`keep` says which) mapped to the shorter of the two copies' lengths. */
function pairLengths<T extends TimedWord>(
	pairs: ReadonlyArray<[number, number]>,
	a: readonly T[],
	b: readonly T[],
	keep: (p: [number, number]) => T,
): Map<TimedWord, number> {
	const out = new Map<TimedWord, number>();
	for (const p of pairs) {
		const lengths = [a[p[0]], b[p[1]]].map((w) => w.end - w.start).filter((d) => d > 0);
		if (lengths.length) out.set(keep(p), Math.min(...lengths));
	}
	return out;
}

/** Two words over one sound: their sounds share at least half of the shorter one. */
function oneSound(u: TimedWord, v: TimedWord, sound: Sound): boolean {
	const su = sound(u);
	const sv = sound(v);
	const shared = Math.min(u.start + su, v.start + sv) - Math.max(u.start, v.start);
	return shared >= Math.min(su, sv) / 2;
}

/** Pairs [i, j] of a[i] and b[j]: the same word within SAME_WORD_SEC, in order; the most pairs, then the closest times. Both lists sorted. */
function alignCopies(a: readonly TimedWord[], b: readonly TimedWord[]): Array<[number, number]> {
	const n = a.length;
	const m = b.length;
	if (!n || !m) return [];
	const ka = a.map((w) => wordKey(w.text));
	const kb = b.map((w) => wordKey(w.text));
	const same = (i: number, j: number) =>
		ka[i] !== "" && ka[i] === kb[j] && Math.abs(a[i].start - b[j].start) <= SAME_WORD_SEC;
	if ((n + 1) * (m + 1) > ALIGN_CELLS) {
		// Greedy: each word of b takes the nearest unpaired copy in a after the last pair.
		const pairs: Array<[number, number]> = [];
		let from = 0;
		for (let j = 0; j < m; j++) {
			let best = -1;
			for (let i = Math.max(from, firstAtOrAfter(a, b[j].start - SAME_WORD_SEC)); i < n && a[i].start <= b[j].start + SAME_WORD_SEC; i++) {
				if (!same(i, j)) continue;
				if (best < 0 || Math.abs(a[i].start - b[j].start) < Math.abs(a[best].start - b[j].start)) best = i;
			}
			if (best >= 0) {
				pairs.push([best, j]);
				from = best + 1;
			}
		}
		return pairs;
	}
	const width = m + 1;
	const count = new Int32Array((n + 1) * width);
	const cost = new Float64Array((n + 1) * width);
	const step = new Uint8Array((n + 1) * width); // 0 skip a[i], 1 skip b[j], 2 pair them
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			const here = i * width + j;
			let c = count[here + width];
			let k = cost[here + width];
			let s = 0;
			if (count[here + 1] > c || (count[here + 1] === c && cost[here + 1] < k)) {
				c = count[here + 1];
				k = cost[here + 1];
				s = 1;
			}
			if (same(i, j)) {
				const pc = count[here + width + 1] + 1;
				const pk = cost[here + width + 1] + Math.abs(a[i].start - b[j].start);
				if (pc > c || (pc === c && pk < k)) {
					c = pc;
					k = pk;
					s = 2;
				}
			}
			count[here] = c;
			cost[here] = k;
			step[here] = s;
		}
	}
	const pairs: Array<[number, number]> = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		const s = step[i * width + j];
		if (s === 2) {
			pairs.push([i, j]);
			i++;
			j++;
		} else if (s === 1) j++;
		else i++;
	}
	return pairs;
}

/**
 * The pairs, with the later piece's opening word added. A piece that opens in
 * a pause puts its first word at the start of its audio, however long before
 * the word was said, so that copy can be further off than SAME_WORD_SEC ("And"
 * at 50.02 for one said at 51.06: it stood twice). It pairs with the earlier
 * piece's copy when that is the first word the earlier piece heard from there
 * on, and the words right after both copies are a pair already.
 */
function pairOpening(
	pairs: Array<[number, number]>,
	a: readonly TimedWord[],
	b: readonly TimedWord[],
	start: number,
): Array<[number, number]> {
	const first = pairs[0];
	if (!first || first[1] !== 1 || first[0] < 1) return pairs;
	const i = first[0] - 1;
	const late = a[i].start - b[0].start;
	const opens = b[0].start <= start + OPENING_SEC && late > 0 && late <= LATE_ZONE_SEC;
	const pause = i === 0 || a[i - 1].start < start;
	const key = wordKey(b[0].text);
	return opens && pause && key !== "" && key === wordKey(a[i].text) ? [[i, 0], ...pairs] : pairs;
}

/**
 * `kept` (sorted) with each of `spare` (sorted) that does not lie over the
 * sound of a word already there. One pass; the result is sorted. A word let
 * in ends the word before it, and ends where the next one starts, as Whisper
 * would have timed them had one piece heard both.
 */
function addWhereRoom<T extends TimedWord>(kept: readonly T[], spare: readonly T[], sound: Sound): T[] {
	if (!spare.length) return [...kept];
	const out: T[] = [];
	let k = 0;
	for (const w of spare) {
		while (k < kept.length && kept[k].start <= w.start) out.push(kept[k++]);
		let clash = false;
		// Words before it whose sound may reach it; then words after it within its own sound.
		for (let x = out.length - 1; x >= 0 && !clash && w.start - out[x].start < FALLBACK_SOUND_SEC * 4; x--) {
			clash = oneSound(out[x], w, sound);
		}
		for (let x = k; x < kept.length && !clash && kept[x].start < w.start + sound(w); x++) {
			clash = oneSound(kept[x], w, sound);
		}
		if (clash) continue;
		const last = out.length - 1;
		if (last >= 0 && out[last].end > w.start && out[last].start < w.start) out[last] = { ...out[last], end: w.start };
		const next = k < kept.length ? kept[k].start : Number.POSITIVE_INFINITY;
		out.push(w.end > next && next > w.start ? { ...w, end: next } : w);
	}
	while (k < kept.length) out.push(kept[k++]);
	return out;
}

/**
 * A word only one piece heard, moved into the other piece's clock: by the
 * shift (b's copy's start less a's) of the pairs either side of it, in
 * proportion. With a pair on one side only, a word of b's late zone (before
 * `lateUntil`, where a piece's first words run late together) takes that
 * pair's shift; any other word stays where it is.
 */
function inClockOf<T extends TimedWord>(
	w: T,
	from: Side,
	pairs: ReadonlyArray<[number, number]>,
	a: readonly TimedWord[],
	b: readonly TimedWord[],
	lateUntil: number,
): T {
	const own = (p: [number, number]) => (from === "a" ? a[p[0]].start : b[p[1]].start);
	const shift = (p: [number, number]) => b[p[1]].start - a[p[0]].start;
	let lo = 0;
	let hi = pairs.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (own(pairs[mid]) <= w.start) lo = mid + 1;
		else hi = mid;
	}
	const left = lo > 0 ? pairs[lo - 1] : null;
	const right = lo < pairs.length ? pairs[lo] : null;
	let d = 0;
	if (left && right) {
		const span = own(right) - own(left);
		const f = span > 0 ? Math.min(1, Math.max(0, (w.start - own(left)) / span)) : 0.5;
		d = shift(left) * (1 - f) + shift(right) * f;
	} else if ((left ?? right) && from === "b" && w.start < lateUntil) {
		d = shift((left ?? right) as [number, number]);
	}
	const by = from === "b" ? -d : d;
	return by ? { ...w, start: w.start + by, end: w.end + by } : w;
}

/** The pair to cut at: one whose copies agree, in the overlap's middle half, nearest its middle; else the best there is. */
function cutPair(
	pairs: ReadonlyArray<[number, number]>,
	a: readonly TimedWord[],
	b: readonly TimedWord[],
	start: number,
	end: number,
): [number, number] | null {
	const mid = (start + end) / 2;
	const quarter = (end - start) / 4;
	let best: [number, number] | null = null;
	let bestKey: number[] = [];
	for (const p of pairs) {
		const at = (a[p[0]].start + b[p[1]].start) / 2;
		const off = Math.abs(b[p[1]].start - a[p[0]].start);
		const agrees = off <= AGREE_SEC;
		const middle = at >= start + quarter && at <= end - quarter;
		// 0 agreeing in the middle half, 1 in the middle half, 2 agreeing elsewhere, 3 any.
		const key = [middle ? (agrees ? 0 : 1) : agrees ? 2 : 3, agrees ? 0 : off, Math.abs(at - mid)];
		let better = !best;
		for (let x = 0; !better && x < key.length; x++) {
			if (key[x] !== bestKey[x]) {
				better = key[x] < bestKey[x];
				break;
			}
		}
		if (better) {
			best = p;
			bestKey = key;
		}
	}
	return best;
}

/**
 * The words before, then the words of a later piece whose audio starts at
 * `overlap.start`; the earlier piece's audio ran to `overlap.end`. Times are
 * in one clock (source seconds). Either list may come in any order; the
 * result runs in time order with one copy of each word both pieces heard.
 */
export function joinTranscriptPieces<T extends TimedWord>(
	before: readonly T[],
	after: readonly T[],
	overlap: { start: number; end: number },
): T[] {
	const S = overlap.start;
	const E = Math.max(overlap.start, overlap.end);
	const A = inOrder(before.filter(finite));
	const B = inOrder(after.filter(finite));
	if (!B.length) return [...A];
	if (!A.length) return [...B];
	if (!(E > S)) {
		// No overlap: the later piece follows on, less a second reading of a sound already there.
		const kept = A.filter((w) => w.start < E + STALE_SEC);
		return addWhereRoom(kept, B, soundOf([...kept.slice(-200), ...B.slice(0, 200)]));
	}
	const head: T[] = [];
	const a: T[] = [];
	for (const w of A) {
		if (w.start >= E + STALE_SEC) continue; // past the end of the earlier piece's audio
		(w.start < S - SAME_WORD_SEC ? head : a).push(w);
	}
	const split = firstAtOrAfter(B, E + SAME_WORD_SEC);
	const b = B.slice(0, split);
	const pairs = pairOpening(alignCopies(a, b), a, b, S);
	const pairedA = new Set(pairs.map((p) => p[0]));
	const pairedB = new Set(pairs.map((p) => p[1]));
	const cut = cutPair(pairs, a, b, S, E);
	const kept0 = cut ? cut[0] : -1;
	const sound = soundOf(
		[...head.slice(-200), ...a, ...B.slice(0, split + 200)],
		pairLengths(pairs, a, b, (p) => (cut && p[0] >= kept0 ? b[p[1]] : a[p[0]])),
	);
	let keepA: T[];
	let keepB: T[];
	let spare: T[];
	if (cut) {
		keepA = a.slice(0, cut[0]);
		keepB = B.slice(cut[1]);
		spare = [
			...a.flatMap((w, i) => (i >= cut[0] && !pairedA.has(i) ? [inClockOf(w, "a", pairs, a, b, -Infinity)] : [])),
			...b.flatMap((w, j) => (j < cut[1] && !pairedB.has(j) ? [inClockOf(w, "b", pairs, a, b, S + LATE_ZONE_SEC)] : [])),
		];
	} else {
		// Nothing both heard: each keeps its own half of the overlap.
		const t = (S + E) / 2;
		const at = firstAtOrAfter(B, t);
		keepA = a.filter((w) => w.start < t);
		keepB = B.slice(at);
		spare = [...a.filter((w) => w.start >= t), ...B.slice(0, at)];
	}
	const kept: T[] = [...head, ...keepA];
	// Where the later piece takes over its clock may sit a little behind: never step back.
	let floor = kept.length ? kept[kept.length - 1].start : Number.NEGATIVE_INFINITY;
	for (const w of keepB) {
		if (w.start < floor) kept.push({ ...w, start: floor, end: Math.max(w.end, floor) });
		else {
			kept.push(w);
			floor = w.start;
		}
	}
	return addWhereRoom(kept, inOrder(spare), sound);
}

/**
 * The words with `extra` (the same audio heard again) added where they leave
 * room: a word both have keeps the existing copy, and an extra word over the
 * sound of an existing one is left out. Either list may come in any order.
 */
export function fillTranscriptWords<T extends TimedWord>(words: readonly T[], extra: readonly T[]): T[] {
	const A = inOrder(words.filter(finite));
	const B = inOrder(extra.filter(finite));
	if (!B.length) return [...A];
	if (!A.length) return [...B];
	// Only words near the other list's can pair with it.
	const a0 = firstAtOrAfter(A, B[0].start - SAME_WORD_SEC);
	const a = A.slice(a0, firstAtOrAfter(A, B[B.length - 1].start + SAME_WORD_SEC));
	const b0 = firstAtOrAfter(B, A[0].start - SAME_WORD_SEC);
	const b = B.slice(b0, firstAtOrAfter(B, A[A.length - 1].start + SAME_WORD_SEC));
	const pairs = alignCopies(a, b);
	const paired = new Set(pairs.map((p) => b0 + p[1]));
	const sound = soundOf(
		[...A.slice(Math.max(0, a0 - 100), a0), ...a, ...b, ...A.slice(a0 + a.length, a0 + a.length + 100)],
		pairLengths(pairs, a, b, (p) => a[p[0]]),
	);
	const late = B[0].start + LATE_ZONE_SEC;
	return addWhereRoom(
		A,
		inOrder(B.flatMap((w, j) => (paired.has(j) ? [] : [j >= b0 && j < b0 + b.length ? inClockOf(w, "b", pairs, a, b, late) : w]))),
		sound,
	);
}

// ─── Reading a stored list ───────────────────────────────────────────────────

export interface RepairedWords<T> {
	words: T[];
	/** Words left out: copies, second readings of one sound, words without usable times. */
	dropped: number;
	/** The stored list did not run in time order. */
	reordered: boolean;
	/** Words that ran on past their length cap and now end there. */
	bounded: number;
}

/**
 * A word list as it reads correctly: in time order, each word once, and no
 * word running on over a pause. See the module note; the input is not changed.
 */
export function repairTranscriptWords<T extends TimedWord>(
	words: readonly T[],
	opts: { boundLengths?: boolean } = {},
): RepairedWords<T> {
	const valid = (Array.isArray(words) ? words : []).filter(finite);
	// Runs: where the stored order steps back in time, a later piece was appended.
	const runs: T[][] = [];
	let reach = Number.NEGATIVE_INFINITY;
	let reordered = false;
	for (let i = 0; i < valid.length; i++) {
		const w = valid[i];
		if (i > 0 && w.start < valid[i - 1].start) reordered = true;
		if (!runs.length || w.start < reach - LATE_SEC) runs.push([]);
		runs[runs.length - 1].push(w);
		if (w.start > reach) reach = w.start;
	}
	let joined: T[] = inOrder(runs[0] ?? []);
	for (const run of runs.slice(1)) joined = fillTranscriptWords(joined, run);
	// The same word twice over one sound is one word: an exact copy, or two
	// copies whose spans (each at most its length cap) share half the shorter.
	// Words one after the other share nothing, so "no, no" stays two.
	const cap = wordLengthCap(joined);
	const span = (w: TimedWord) => Math.min(w.end - w.start, cap ? cap(w) : FALLBACK_SOUND_SEC);
	const key = (w: TimedWord) => wordKey(w.text) || String(w.text ?? "").trim().toLowerCase();
	const twins = (o: TimedWord, w: TimedWord) => {
		if (key(o) !== key(w)) return false;
		if (o.start === w.start && o.end === w.end) return true;
		const so = span(o);
		const sw = span(w);
		if (!(so > 0 && sw > 0)) return false;
		return Math.min(o.start + so, w.start + sw) - Math.max(o.start, w.start) >= Math.min(so, sw) / 2;
	};
	const once: T[] = [];
	for (const w of joined) {
		let twin = false;
		for (let k = once.length - 1; k >= 0 && !twin && w.start - once[k].start <= SAME_WORD_SEC; k--) {
			twin = twins(once[k], w);
		}
		if (!twin) once.push(w);
	}
	const bounded = opts.boundLengths === false ? { words: once, bounded: 0 } : boundWordLengths(once);
	return {
		words: bounded.words,
		dropped: (Array.isArray(words) ? words.length : 0) - once.length,
		reordered,
		bounded: bounded.bounded,
	};
}

/** repairTranscriptWords' words alone: what every reader of a stored transcript should show. */
export function normalizeTranscriptWords<T extends TimedWord>(words: readonly T[]): T[] {
	return repairTranscriptWords(words).words;
}
