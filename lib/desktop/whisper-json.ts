/**
 * Reads the JSON whisper.cpp writes with `--output-json-full` and turns it
 * into the editor's transcript: the text and one entry per word with its
 * start and end in seconds.
 *
 * whisper.cpp reports tokens, which are pieces of words: " transc", "ribe".
 * A piece that begins with a space begins a word; the pieces after it belong
 * to that word. Chinese, Japanese and Thai are written without spaces, so
 * there every token is a word of its own (karaoke lights them one by one),
 * and so is an English name inside them ("Content" "Rewards"). Marker tokens
 * (`[_BEG_]`, `[_TT_150]`, `<|endoftext|>`) carry no text and are skipped.
 *
 * whisper.cpp writes each token's bytes as they are, and a character can be
 * split across two tokens. Given the file's bytes, the reader joins those
 * bytes back into the character; given text, a split character is already
 * lost.
 *
 * Pure: used by the desktop app and by the check that runs the real program
 * (scripts/desktop/check-transcribe.ts).
 */

export interface WhisperWord {
	text: string;
	start: number;
	end: number;
}

export interface WhisperTranscript {
	language: string;
	text: string;
	words: WhisperWord[];
}

interface Token {
	text?: unknown;
	offsets?: { from?: unknown; to?: unknown };
}

interface Segment {
	text?: unknown;
	offsets?: { from?: unknown; to?: unknown };
	tokens?: unknown;
}

const PUNCTUATION = /^[\p{P}\p{S}]+$/u;
const MARKER = /^\s*(\[_[A-Z]+_?\d*\]|<\|[^|]*\|>)\s*$/;
/** Han, kana, Thai, Lao, Myanmar or Khmer, or CJK punctuation: scripts written without spaces. */
const UNSPACED = /[\u3000-\u303f\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff]/u;
/** Languages whisper.cpp writes with no spaces between words at all. */
const UNSPACED_LANGUAGES = new Set(["zh", "ja", "yue", "th", "lo", "my", "km"]);

/**
 * Text as whisper.cpp wrote it. From the file's bytes (read as latin1, one
 * character a byte) the token's bytes are decoded as UTF-8 with what an
 * earlier token left unfinished; from text it is used as it is.
 */
type Decode = (text: string, stream: boolean) => string;

function textDecoder(fromBytes: boolean): Decode {
	if (!fromBytes) return (text) => text;
	const decoder = new TextDecoder("utf-8");
	return (text, stream) => {
		// A character past 255 means the writer escaped it: already text.
		for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 255) return text;
		const bytes = new Uint8Array(text.length);
		for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
		return stream ? decoder.decode(bytes, { stream: true }) : new TextDecoder("utf-8").decode(bytes);
	};
}

function seconds(ms: unknown): number | null {
	const n = typeof ms === "number" ? ms : Number.NaN;
	return Number.isFinite(n) && n >= 0 ? Math.round(n) / 1000 : null;
}

/** `raw`: the file's bytes (best), its text, or the parsed object. */
export function parseWhisperJson(raw: unknown): WhisperTranscript {
	const fromBytes = raw instanceof Uint8Array;
	const source = fromBytes ? latin1(raw) : raw;
	const root = (typeof source === "string" ? JSON.parse(source) : source) as {
		result?: { language?: unknown };
		transcription?: unknown;
	} | null;
	const segments = Array.isArray(root?.transcription) ? (root.transcription as Segment[]) : [];
	const language = typeof root?.result?.language === "string" ? root.result.language : "";
	const unspacedLanguage = UNSPACED_LANGUAGES.has(language);
	const decode = textDecoder(fromBytes);
	const words: WhisperWord[] = [];
	const parts: string[] = [];

	for (const segment of segments) {
		const segmentText = typeof segment?.text === "string" ? decode(segment.text, false).trim() : "";
		if (segmentText) parts.push(segmentText);
		const tokens = Array.isArray(segment?.tokens) ? (segment.tokens as Token[]) : [];
		let current: WhisperWord | null = null;
		let anyToken = false;
		for (const token of tokens) {
			const raw = typeof token?.text === "string" ? token.text : "";
			if (!raw || MARKER.test(raw)) continue;
			const text = decode(raw, true);
			const start = seconds(token.offsets?.from);
			const end = seconds(token.offsets?.to);
			if (start === null || end === null) continue;
			anyToken = true;
			const piece = text.trim();
			if (!piece) continue;
			const last = current?.text.slice(-1) ?? "";
			const startsWord =
				/^\s/.test(text) ||
				current === null ||
				(!PUNCTUATION.test(piece) && (UNSPACED.test(last) || UNSPACED.test(piece[0]))) ||
				// Written without spaces, an English name comes in pieces: a capital after a small letter starts a word.
				(unspacedLanguage && /[a-z]/.test(last) && /^[A-Z]/.test(piece));
			if (startsWord) {
				if (current) words.push(current);
				current = { text: piece, start, end: Math.max(end, start) };
			} else if (current) {
				current.text += piece;
				// Punctuation is written after the pause that follows the word: it
				// joins the word's text and leaves the word ending where it was said.
				if (!PUNCTUATION.test(piece)) current.end = Math.max(current.end, end);
			}
		}
		if (current) words.push(current);
		// A segment written without tokens still has its own times: spread its words across them.
		if (!anyToken && segmentText) {
			const from = seconds(segment.offsets?.from);
			const to = seconds(segment.offsets?.to);
			const list = segmentText.split(/\s+/).filter(Boolean);
			if (from !== null && to !== null && list.length) {
				const step = Math.max(0, to - from) / list.length;
				list.forEach((text, i) => {
					words.push({
						text,
						start: Math.round((from + step * i) * 1000) / 1000,
						end: Math.round((from + step * (i + 1)) * 1000) / 1000,
					});
				});
			}
		}
	}

	// Times never run backwards, whatever the decoder reported, and a word the
	// decoder gave no length lasts until the next one starts (a fifth of a second at most).
	let floor = 0;
	for (let i = 0; i < words.length; i++) {
		const word = words[i];
		if (word.start < floor) word.start = floor;
		if (word.end < word.start) word.end = word.start;
		floor = word.start;
	}
	for (let i = 0; i < words.length - 1; i++) {
		const word = words[i];
		const next = words[i + 1].start;
		if (word.end <= word.start && next > word.start) word.end = Math.min(next, Math.round((word.start + 0.2) * 1000) / 1000);
	}

	const joined = parts.join(" ").replace(/\s+/g, " ").trim();
	return { language, text: unspacedLanguage ? joined.replace(/(?<=\S) (?=\S)/gu, (m, at: number) => (UNSPACED.test(joined[at - 1]) || UNSPACED.test(joined[at + 1]) ? "" : m)) : joined, words };
}

function latin1(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return out;
}
