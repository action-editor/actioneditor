/**
 * caption-script-align.ts — put the words we asked for on the times we measured.
 *
 * Karaoke captions for a TTS voiceover come from running Whisper over the audio
 * we just synthesized, which gives excellent timings and occasionally the wrong
 * words: a narration saying "Kokoro Adam" was captioned "Cocurro Adam", on
 * screen, in the export. Nothing about that is Whisper failing at its job — a
 * name it has never seen is a hard ask — but we do not need it to guess, because
 * we wrote the script.
 *
 * So the transcript is used only as a clock. Script tokens are aligned to
 * recognized tokens (edit distance, allowing either side to go unmatched), each
 * matched token inherits its recognized word's window, and the rest are
 * interpolated across the gap in proportion to how much there is to say. The
 * text is always the script's, punctuation and capitals included.
 *
 * Pure and dependency-free so it can be tested without a browser.
 */

export interface TimedWord {
	text: string;
	start: number;
	end: number;
}

/** Cost of leaving a token on either side unpaired. */
const SKIP_COST = 0.8;

/** Fallback slice for a word that has no measurable time of its own. */
const MIN_WORD_SEC = 0.04;

/**
 * Lower case, Latin accents off, punctuation gone; letters and marks of every
 * script kept. Keeping a-z only made every Hindi, Chinese and Japanese word
 * empty, and two empty words count as the same, so they paired at random.
 */
function normalize(word: string): string {
	return word
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^\p{L}\p{M}\p{N}]/gu, "");
}

/** Scripts written without spaces: each character is its own caption word. */
const UNSPACED = /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff]/u;
/** Punctuation that belongs to the character before it. */
const TRAILING = /^[\p{P}\u3000-\u303f\uff00-\uff0f\uff1a-\uff20]$/u;

/**
 * A token split into characters where its script has no spaces ("今天我来" →
 * 今 天 我 来), punctuation kept on the character before it; Latin runs inside
 * stay whole ("用AI剪辑" → 用 AI 剪 辑).
 */
function splitUnspaced(token: string): string[] {
	if (!UNSPACED.test(token)) return [token];
	const out: string[] = [];
	let latin = "";
	for (const ch of Array.from(token)) {
		if (UNSPACED.test(ch)) {
			if (latin) out.push(latin);
			latin = "";
			out.push(ch);
		} else if (TRAILING.test(ch) && out.length > 0 && !latin) {
			out[out.length - 1] += ch;
		} else {
			latin += ch;
		}
	}
	if (latin) out.push(latin);
	return out;
}

/** Recognized words split the same way, each piece an equal share of its word's time. */
function splitHeard(heard: TimedWord[]): TimedWord[] {
	return heard.flatMap((w) => {
		const parts = splitUnspaced(w.text);
		if (parts.length === 1) return [w];
		const step = (w.end - w.start) / parts.length;
		return parts.map((text, i) => ({ text, start: w.start + step * i, end: w.start + step * (i + 1) }));
	});
}

function levenshtein(a: string, b: string): number {
	if (a === b) return 0;
	if (!a.length) return b.length;
	if (!b.length) return a.length;
	let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const row = [i];
		for (let j = 1; j <= b.length; j++) {
			row[j] = Math.min(
				prev[j] + 1,
				row[j - 1] + 1,
				prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		}
		prev = row;
	}
	return prev[b.length];
}

/**
 * 0..1 over two words, by characters.
 *
 * Characters rather than whole-word equality because the whole point is pairing
 * a word with the thing that was heard instead of it: "kokoro" and "cocurro"
 * share enough to be obviously the same slot in the sentence.
 */
export function wordSimilarity(a: string, b: string): number {
	const x = normalize(a);
	const y = normalize(b);
	if (!x && !y) return 1;
	if (!x || !y) return 0;
	return 1 - levenshtein(x, y) / Math.max(x.length, y.length);
}

/** Script tokens, as they should appear on screen. */
export function scriptWords(script: string): string[] {
	return script.split(/\s+/).filter(Boolean).flatMap(splitUnspaced);
}

/**
 * For each script token, the recognized token it was heard as, or -1.
 *
 * Exported for the tests: the alignment is the part worth pinning, since the
 * timing arithmetic that follows is only as good as the pairing it starts from.
 */
export function alignTokens(script: string[], heard: string[]): number[] {
	const n = script.length;
	const m = heard.length;
	// cost[i][j] = cheapest way to consume i script and j heard tokens.
	const cost: number[][] = Array.from({ length: n + 1 }, () =>
		new Array<number>(m + 1).fill(0),
	);
	for (let i = 1; i <= n; i++) cost[i][0] = i * SKIP_COST;
	for (let j = 1; j <= m; j++) cost[0][j] = j * SKIP_COST;
	for (let i = 1; i <= n; i++) {
		for (let j = 1; j <= m; j++) {
			cost[i][j] = Math.min(
				cost[i - 1][j - 1] + (1 - wordSimilarity(script[i - 1], heard[j - 1])),
				cost[i - 1][j] + SKIP_COST,
				cost[i][j - 1] + SKIP_COST,
			);
		}
	}

	const pairOf = new Array<number>(n).fill(-1);
	let i = n;
	let j = m;
	while (i > 0 && j > 0) {
		const pair =
			cost[i - 1][j - 1] + (1 - wordSimilarity(script[i - 1], heard[j - 1]));
		if (cost[i][j] === pair) {
			pairOf[i - 1] = j - 1;
			i--;
			j--;
		} else if (cost[i][j] === cost[i - 1][j] + SKIP_COST) {
			i--;
		} else {
			j--;
		}
	}
	return pairOf;
}

/**
 * The script, timed by the transcript.
 *
 * Returns an empty array when there is nothing to time against, so the caller
 * can fall back to its own estimate rather than emit captions at time zero.
 */
export function alignScriptToTranscript(
	script: string,
	heard: TimedWord[],
): TimedWord[] {
	const words = scriptWords(script);
	if (words.length === 0 || heard.length === 0) return [];
	// Chinese and Japanese pair character with character: Whisper's words are
	// one or two characters, the script's are one.
	if (words.some((w) => UNSPACED.test(w))) heard = splitHeard(heard);

	const pairOf = alignTokens(
		words,
		heard.map((w) => w.text),
	);

	const audioStart = heard[0].start;
	const audioEnd = Math.max(audioStart, heard[heard.length - 1].end);

	// A matched word owns its own window, plus any recognized words that were
	// skipped right after it — that is what a name heard as two words looks like,
	// and its second half belongs to the same script token.
	const out: TimedWord[] = words.map((text) => ({ text, start: -1, end: -1 }));
	for (let k = 0; k < words.length; k++) {
		const j = pairOf[k];
		if (j < 0) continue;
		let end = heard[j].end;
		const nextPaired = pairOf.slice(k + 1).find((p) => p >= 0) ?? heard.length;
		for (let extra = j + 1; extra < nextPaired; extra++) {
			end = Math.max(end, heard[extra].end);
		}
		out[k] = { text: words[k], start: heard[j].start, end };
	}

	// Unmatched runs get the gap between their neighbours, split by how long the
	// words are: "a" and "extraordinary" should not take the same slice.
	let k = 0;
	while (k < words.length) {
		if (out[k].start >= 0) {
			k++;
			continue;
		}
		let runEnd = k;
		while (runEnd < words.length && out[runEnd].start < 0) runEnd++;
		const from = k > 0 ? out[k - 1].end : audioStart;
		const to = runEnd < words.length ? out[runEnd].start : audioEnd;
		const span = Math.max(to - from, MIN_WORD_SEC * (runEnd - k));
		const weights = words.slice(k, runEnd).map((w) => Math.max(1, w.length));
		const total = weights.reduce((a, b) => a + b, 0);
		// Offsets come off a running fraction rather than an accumulated cursor, so
		// the last word of the run lands exactly on the next known word's start
		// instead of a rounding error past it.
		let taken = 0;
		for (let idx = k; idx < runEnd; idx++) {
			const before = taken;
			taken += weights[idx - k];
			out[idx] = {
				text: words[idx],
				start: from + (span * before) / total,
				end: from + (span * taken) / total,
			};
		}
		k = runEnd;
	}

	// Whisper windows can overlap, and an interpolated run can spill past the word
	// after it. Karaoke highlights the word whose window contains the playhead, so
	// two words claiming one instant is a visible flicker.
	for (let idx = 0; idx < out.length; idx++) {
		if (idx > 0 && out[idx].start < out[idx - 1].end) {
			out[idx].start = out[idx - 1].end;
		}
		if (out[idx].end < out[idx].start + MIN_WORD_SEC) {
			out[idx].end = out[idx].start + MIN_WORD_SEC;
		}
	}
	return out;
}
