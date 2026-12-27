/**
 * No-speech guard for finished transcripts.
 *
 * Whisper never answers "nothing here": on music, room tone or silence it
 * writes a few stock words it saw at the end of countless subtitled videos
 * ("You", "Thank you.", "Thanks for watching!"). Stored as-is, that one word
 * reads as a transcript, clip ideas run over it, and the source looks spoken.
 *
 * Every transcriber (the tab, the Salad transcribe server, the editor boxes)
 * reports the same document shape, and none of them sends segment scores
 * today (workers/transcribe/src/transcribe.py keeps only words, transformers.js
 * returns only word chunks). So the guard reads two things:
 *
 *   1. Segment scores, when a document carries `segments` with Whisper's
 *      no_speech_prob / avg_logprob / compression_ratio: every segment
 *      looking like a non-speech decode means no speech.
 *   2. The text itself: a short transcript (at most a few words) that is only
 *      stock hallucination phrases or sound tags ("[Music]", "♪"), over audio
 *      long enough that a real speaker would have said more.
 *
 * Pure and client-safe: the tab runs it before it saves, and every server
 * write of a finished transcript runs it again.
 */

import { captionWordsSpaced } from "@/packages/actioneditor-core/src/text/caption-layout";
import { plainText, wordCount } from "@/lib/text/words";

export interface NoSpeechSegment {
	no_speech_prob?: number;
	avg_logprob?: number;
	compression_ratio?: number;
	text?: string;
}

export interface NoSpeechInput {
	text?: unknown;
	words?: unknown;
	duration_sec?: unknown;
	segments?: unknown;
	noSpeech?: unknown;
}

export interface NoSpeechVerdict {
	noSpeech: boolean;
	/** Why it tripped: "segments", "phrase" or "sound-tags". */
	reason?: "segments" | "phrase" | "sound-tags" | "flagged";
}

/** Whisper's own thresholds (openai/whisper transcribe.py defaults). */
const NO_SPEECH_PROB = 0.6;
const LOGPROB_FLOOR = -1.0;
const COMPRESSION_RATIO_CEIL = 2.4;

/** A phrase-only transcript longer than this many words is kept. */
export const NO_SPEECH_MAX_WORDS = 8;
/** Audio at least this long that holds only a stock phrase is no speech. */
export const NO_SPEECH_MIN_DURATION_SEC = 5;

/**
 * Stock Whisper hallucinations on non-speech audio. A transcript is no speech when it is
 * one of these, or several of them back to back ("you you", "thank you thank you"),
 * whatever its capitals and punctuation.
 */
export const WHISPER_HALLUCINATION_PHRASES: readonly string[] = [
	"you",
	"thank you",
	"thank you very much",
	"thank you so much",
	"thanks",
	"thanks for watching",
	"thanks watching",
	"thank you for watching",
	"thanks for watching and see you next time",
	"thank you for watching and see you next time",
	"please subscribe",
	"please subscribe to my channel",
	"subscribe to my channel",
	"like and subscribe",
	"dont forget to like and subscribe",
	"see you next time",
	"see you in the next video",
	"bye",
	"bye bye",
	"okay",
	"ok",
	"oh",
	"uh",
	"um",
	"hmm",
	"mm",
	"so",
	"the end",
	"music",
	"applause",
	"laughter",
	"silence",
	// "[BLANK_AUDIO]", also when a word split leaves only "[BLANK".
	"blank audio",
	"blank",
	"transcribed by",
	// Spanish: subscribe. Italian: subtitles and corrections by QTSS. Portuguese: no sense at all.
	"suscríbete",
	"sottotitoli e revisione a cura di qtss",
	"ainda não tem mais um vídeo para mais",
	// Japanese: thank you (for watching), subscribe, making subtitles.
	"ありがとうございました",
	"ご視聴ありがとうございました",
	"ご視聴ありがとうございます",
	"ご清聴ありがとうございました",
	"チャンネル登録お願いします",
	"チャンネル登録をお願いします",
	"チャンネル登録をお願いいたします",
	"チャンネル登録よろしくお願いします",
	"字幕作成",
	"字幕作成しています",
	// Chinese, in both scripts: thank you (for watching), see you, like and subscribe.
	"谢谢",
	"謝謝",
	"谢谢大家",
	"謝謝大家",
	"谢谢观看",
	"謝謝觀看",
	"谢谢收看",
	"謝謝收看",
	"感谢观看",
	"感謝觀看",
	"感谢收看",
	"感謝收看",
	"下期再见",
	"我们下期再见",
	"请不吝点赞 订阅 转发 打赏支持明镜与点点栏目",
	"請不吝點贊 訂閱 轉發 打賞支持明鏡與點點欄目",
];

const STOCK = WHISPER_HALLUCINATION_PHRASES.map(plainText).sort((a, b) => b.length - a.length);

/**
 * A subtitler's credit, which Whisper writes over music in most languages: "字幕by" and a name in
 * Chinese, "Legendas pela comunidade Amara.org" in Portuguese, and so on.
 */
const CREDIT = /^字幕by|amara org/u;

/** A token that is only a sound description: [Music], (applause), ♪, *music*. */
const SOUND_TAG_RE = /^[[(*♪♫🎵🎶].*[\])*♪♫🎵🎶]$|^[♪♫🎵🎶]+$/u;

/** `phrase` is what `text` begins with, up to where a word ends. */
function beginsWith(text: string, phrase: string): boolean {
	if (!text.startsWith(phrase)) return false;
	const next = text.slice(phrase.length, phrase.length + 2);
	return next === "" || next[0] === " " || !captionWordsSpaced(phrase, next);
}

/** True when `text` is one or more stock phrases back to back. */
export function isHallucinationPhrase(text: string): boolean {
	let rest = plainText(text);
	if (!rest) return false;
	if (CREDIT.test(rest)) return wordCount(rest) <= NO_SPEECH_MAX_WORDS;
	// Greedy: peel the longest phrase off the front until nothing is left.
	for (let guard = 0; rest && guard < 32; guard++) {
		const hit = STOCK.find((p) => beginsWith(rest, p));
		if (!hit) return false;
		rest = rest.slice(hit.length).trim();
	}
	return rest === "";
}

function wordTexts(input: NoSpeechInput): string[] {
	if (Array.isArray(input.words)) {
		const out: string[] = [];
		for (const w of input.words) {
			const t =
				w && typeof w === "object"
					? String((w as { text?: unknown; word?: unknown }).text ?? (w as { word?: unknown }).word ?? "")
					: "";
			if (t.trim()) out.push(t.trim());
		}
		if (out.length > 0) return out;
	}
	const text = typeof input.text === "string" ? input.text : "";
	return text.split(/\s+/).filter(Boolean);
}

/** Audio length: duration_sec when known, else the last word's end. */
function durationOf(input: NoSpeechInput): number | null {
	const d = Number(input.duration_sec);
	if (input.duration_sec != null && Number.isFinite(d) && d > 0) return d;
	if (!Array.isArray(input.words)) return null;
	let last = 0;
	for (const w of input.words) {
		const end = Number((w as { end?: unknown } | null)?.end);
		if (Number.isFinite(end) && end > last) last = end;
	}
	return last > 0 ? last : null;
}

function segmentLooksSilent(s: NoSpeechSegment): boolean {
	const nsp = Number(s.no_speech_prob);
	const lp = Number(s.avg_logprob);
	const cr = Number(s.compression_ratio);
	if (Number.isFinite(nsp) && nsp >= NO_SPEECH_PROB && (!Number.isFinite(lp) || lp <= LOGPROB_FLOOR)) {
		return true;
	}
	// A looping decode ("you you you ...") compresses far better than speech.
	if (Number.isFinite(cr) && cr > COMPRESSION_RATIO_CEIL && Number.isFinite(lp) && lp <= LOGPROB_FLOOR) {
		return true;
	}
	return false;
}

/** Whether a finished transcript is really "no speech". */
export function detectNoSpeech(input: NoSpeechInput | null | undefined): NoSpeechVerdict {
	if (!input || typeof input !== "object") return { noSpeech: false };
	if (input.noSpeech === true) return { noSpeech: true, reason: "flagged" };

	const words = wordTexts(input);
	if (words.length === 0) return { noSpeech: false };

	// Every token a sound tag ("[Music]", "♪"): nobody spoke, at any length.
	if (words.every((w) => SOUND_TAG_RE.test(w) || plainText(w) === "")) {
		return { noSpeech: true, reason: "sound-tags" };
	}

	if (Array.isArray(input.segments) && input.segments.length > 0) {
		const segs = input.segments.filter(
			(s): s is NoSpeechSegment => !!s && typeof s === "object",
		);
		const scored = segs.filter(
			(s) => Number.isFinite(Number(s.no_speech_prob)) || Number.isFinite(Number(s.compression_ratio)),
		);
		if (scored.length > 0 && scored.length === segs.length && scored.every(segmentLooksSilent)) {
			return { noSpeech: true, reason: "segments" };
		}
	}

	if (wordCount(words.join(" ")) > NO_SPEECH_MAX_WORDS) return { noSpeech: false };
	const spoken = words.filter((w) => !SOUND_TAG_RE.test(w)).join(" ");
	if (!isHallucinationPhrase(spoken)) return { noSpeech: false };
	// A real two-second "Thank you." clip stays; only a stock phrase over
	// audio long enough for more speech is a hallucination. Unknown length
	// (a single-shot tab decode) counts as long: the phrase list is narrow.
	const duration = durationOf(input);
	if (duration != null && duration < NO_SPEECH_MIN_DURATION_SEC) return { noSpeech: false };
	return { noSpeech: true, reason: "phrase" };
}

/**
 * The document to store: unchanged when it has speech, otherwise emptied and
 * flagged `noSpeech: true` (words [], text ""), keeping what Whisper wrote in
 * `no_speech_text` for anyone checking the call.
 */
export function applyNoSpeechGuard<T extends NoSpeechInput>(input: T): T & { noSpeech?: boolean } {
	const doc = input as T & { noSpeech?: boolean };
	if (!doc || typeof doc !== "object") return doc;
	const verdict = detectNoSpeech(doc);
	if (!verdict.noSpeech) return doc;
	if (doc.noSpeech === true && Array.isArray(doc.words) && doc.words.length === 0) return doc;
	const original = typeof doc.text === "string" ? doc.text.trim() : "";
	return {
		...doc,
		text: "",
		words: [],
		noSpeech: true,
		no_speech_reason: verdict.reason,
		...(original ? { no_speech_text: original.slice(0, 200) } : {}),
	};
}

/** True when a stored transcript_json was saved as no speech. */
export function isNoSpeechTranscript(doc: unknown): boolean {
	return !!doc && typeof doc === "object" && (doc as { noSpeech?: unknown }).noSpeech === true;
}

/**
 * True when a stored transcript is a Whisper hallucination that was saved
 * before the guard ran on writes ("You", "You You" over a 40 s music video):
 * it still carries the stock words and no `noSpeech` flag. Readers treat it
 * as missing, so the file is transcribed again and the fresh write stores it
 * as no speech, instead of reusing "You" for clip ideas and social copy.
 * A transcript already flagged `noSpeech` is a real answer, not stale.
 */
export function isStaleNoSpeechTranscript(doc: unknown): boolean {
	if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
	if (isNoSpeechTranscript(doc)) return false;
	return detectNoSpeech(doc as NoSpeechInput).noSpeech;
}

/** The stored transcript to reuse, or null when it is missing or a stale hallucination. */
export function reusableTranscriptJson<T>(doc: T): T | null {
	if (doc == null) return null;
	return isStaleNoSpeechTranscript(doc) ? null : doc;
}

/** What the transcribe tools tell the caller for a no-speech file. */
export const NO_SPEECH_MESSAGE =
	"No speech found: the audio is music, sound or silence, so the transcript is empty and clip ideas skip this file.";
