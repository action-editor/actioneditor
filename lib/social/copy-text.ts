/**
 * social-copy-text.ts — Pure text helpers for generated social copy.
 *
 * - Aspect ratios ("9:16") in queue titles are not timestamps: strip them
 *   before a title reaches the model, and scrub copy that cites one as a time.
 * - Truncate at word boundaries, never inside a word or a hashtag.
 * - Hashtags are single tokens: "massive industry" becomes #MassiveIndustry,
 *   not "#massive industry" (which posts as "#massive" plus a bare "industry").
 * - Fallback tags are topic keywords without stopwords, never the title split
 *   into words.
 * - Grounding: which text the copy writer is given when the clip's own
 *   transcript is empty or no speech.
 *
 * No browser or server imports: shared by the tab, the worker and the server.
 */

import { HASHTAG, lastWordEnd, plainWords, tagParts, withoutLoops, wordCount } from "@/lib/text/words";
import { isHallucinationPhrase } from "@/lib/transcript/no-speech";

// ─── Aspect ratios ──────────────────────────────────────────────────────────

const RATIO_VALUES = [
	"9:16",
	"16:9",
	"1:1",
	"4:5",
	"5:4",
	"4:3",
	"3:4",
	"2:3",
	"3:2",
	"21:9",
	"9:21",
] as const;

function ratioPattern(values: readonly string[]): string {
	const alts = values.map((r) => r.replace(":", "\\s?[:x×]\\s?"));
	return `(?<![\\d:.])(?:${alts.join("|")})(?![\\d:])`;
}

const RATIO = ratioPattern(RATIO_VALUES);

/** Words a model puts in front of a time when it misreads the ratio. */
const TIME_LEAD =
	"(?:at|till|til|until|by|around|from|to|after|before|past|near|@)\\s+(?:the\\s+)?(?:minute\\s+|mark\\s+|timestamp\\s+)?";

function tidy(text: string): string {
	return text
		.replace(/[ \t]{2,}/g, " ")
		.replace(/ +([,.!?;:])/g, "$1")
		.replace(/([,;:])(?=[.!?])/g, "")
		.replace(/\(\s*\)|\[\s*\]/g, "")
		.replace(/ +\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.replace(/^[\s·•|,–—-]+|[\s·•|,–—-]+$/g, "")
		.trim();
}

/** The aspect ratio in a title ("row 1 · 9:16" → "9:16"), or null. */
export function aspectRatioIn(text: string): string | null {
	const m = new RegExp(RATIO, "i").exec(text ?? "");
	return m ? m[0].replace(/\s/g, "").replace(/[x×]/i, ":") : null;
}

/**
 * Drop aspect-ratio suffixes and tags from a clip title before it goes to the
 * model: "disrupt an industry · 9:16" → "disrupt an industry". A ratio counts
 * when it follows a separator (· | – —), sits in brackets, or ends the title;
 * an inline "1:1 coaching" is left alone.
 */
export function stripAspectRatio(title: string): string {
	if (!title) return "";
	let t = title.replace(new RegExp(`\\s*(?:[·•|–—]|\\s-)\\s*${RATIO}`, "gi"), " ");
	t = t.replace(new RegExp(`\\s*[([]\\s*${RATIO}\\s*[)\\]]`, "gi"), " ");
	t = t.replace(new RegExp(`\\s+${RATIO}\\s*$`, "i"), "");
	t = t.replace(new RegExp(`^\\s*${RATIO}\\s*$`, "i"), "");
	return tidy(t);
}

/** A name this app gave a video that came with none: its row in the table, its number, its seconds. */
const GIVEN_NAME = /^(?:(?:row|clip) \d+|clip \d+s - \d+s|untitled(?: clip)?)$/i;

/**
 * A queue title as words about the video, for the model and for the post: without the aspect
 * ratio and "(copy)", and empty when it is only a name the app gave ("row 3 · 9:16"). The board
 * shows that name; copy that repeats it says "Row 3" to the people who watch.
 */
export function contentTitle(title: string | null | undefined): string {
	const text = stripAspectRatio((title ?? "").replace(/(?:\s*\(copy\))+\s*$/i, ""));
	return GIVEN_NAME.test(text) ? "" : text;
}

/**
 * Copy that cites the ratio as a time ("Watch till 9:16", "In this clip at
 * 9:16", "🚀 9:16" at the end of a title) loses the ratio and its lead word.
 * Only the ratios passed are scrubbed (the clip's own ratio, from its title or
 * reframe settings), so a real "1:1 coaching" or "at 4:30" survives. With no
 * list, 9:16 and 16:9 are scrubbed (they never mean anything else in copy).
 */
export function scrubRatioMentions(text: string, ratios?: ReadonlyArray<string | null | undefined>): string {
	const list = (ratios ?? []).filter((r): r is string => !!r && RATIO_VALUES.includes(r as (typeof RATIO_VALUES)[number]));
	const pattern = ratioPattern(list.length ? [...new Set(list)] : ["9:16", "16:9"]);
	if (!text || !new RegExp(pattern, "i").test(text)) return text;
	let t = text.replace(new RegExp(`\\s*\\b${TIME_LEAD}${pattern}(?:\\s+mark)?`, "gi"), "");
	t = t.replace(new RegExp(`\\s*[·•|–—-]?\\s*[([]?\\s*${pattern}\\s*[)\\]]?`, "gi"), "");
	// Keep line breaks: tidy each line on its own.
	return t
		.split("\n")
		.map((line) => tidy(line))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

// ─── Truncation ─────────────────────────────────────────────────────────────

/**
 * Cut to at most `max` characters at a word boundary. Never ends inside a
 * word, and never inside a hashtag (a cut hashtag is dropped whole). Adds no
 * ellipsis unless `ellipsis` is set (then it fits inside `max`).
 */
export function truncateAtWord(text: string, max: number, opts?: { ellipsis?: boolean }): string {
	const s = (text ?? "").trim();
	if (s.length <= max) return s;
	const room = opts?.ellipsis ? max - 1 : max;
	if (room <= 0) return "";
	// A trailing hashtag that was itself shortened would already be removed;
	// also drop a dangling "#", a separator or a bracket that opens.
	const cut = s
		.slice(0, lastWordEnd(s, room))
		.replace(/[\s#＃·•|｜,;:、，；：「『（【《–—-]+$/u, "")
		.trimEnd();
	if (!cut) return "";
	return opts?.ellipsis ? `${cut}…` : cut;
}

/** The end of a sentence and what closes after it. Japanese, Chinese and Hindi put no space behind theirs. */
const SENTENCE_END = String.raw`[.!?…]+[)"'”’\]]*(?=\s|$)|[。！？।]+[」』）】》)"'”’\]]*`;

/**
 * A post's text cut to the limit after its last whole sentence or line, line
 * breaks kept. At a word when that would leave less than a third of the room.
 */
export function truncateAtSentence(text: string, max: number): string {
	const s = (text ?? "").trim();
	if (s.length <= max) return s;
	let cut = 0;
	for (const m of s.slice(0, max + 1).matchAll(new RegExp(`${SENTENCE_END}|(?=\\n)`, "gu"))) {
		const end = m.index + m[0].length;
		if (end <= max) cut = end;
	}
	return cut >= max / 3 ? s.slice(0, cut).trim() : truncateAtWord(s, max);
}

// ─── Titles ─────────────────────────────────────────────────────────────────

/**
 * Title length per platform, in characters. YouTube and Pinterest post a
 * title of up to 100. Google Business event titles stop at 58. TikTok video
 * posts carry no title at all (GHL sends only the caption, which TikTok
 * allows up to 2,200); the generated "title" is a review/hook line, held to
 * TikTok's 90-character photo-post title so it is usable there too. The
 * others have no posted title and keep 100.
 */
export const TITLE_LIMITS: Readonly<Record<string, number>> = {
	youtube: 100,
	pinterest: 100,
	google_business: 58,
	tiktok: 90,
};

export const DEFAULT_TITLE_LIMIT = 100;

export function titleLimitFor(platform: string | null | undefined): number {
	return TITLE_LIMITS[(platform ?? "").trim().toLowerCase()] ?? DEFAULT_TITLE_LIMIT;
}

/** Words a complete title does not end on ("…websites for instant team" is still a fragment, but "…for" is worse). */
const DANGLING =
	/\s+(?:a|an|the|and|or|but|nor|so|yet|to|of|in|on|at|by|for|from|with|into|onto|about|as|than|that|which|who|your|my|our|their|his|her|its|this|these|those|is|are|was|were|be|will|can|&|\+)$/iu;

/** One emoji code point, variation selector or joiner. */
const EMOJI = String.raw`(?:\p{Extended_Pictographic}|\u{FE0F}|\u{200D})`;
const EMOJI_RUN = new RegExp(EMOJI, "u");

/** Punctuation between two clauses of a title, as written in the West and in Japanese and Chinese. */
const CLAUSE_BREAK = "[:;|·•：；｜]";

function endsSentence(text: string): boolean {
	return new RegExp(`(?:${SENTENCE_END})$`, "u").test(text.replace(new RegExp(`(?:\\s|${EMOJI})+$`, "u"), ""));
}

/**
 * Fit a title into `max` characters as a complete sentence or clause, never a
 * word-boundary fragment. In order:
 *   1. drop trailing hashtags (they are not the title);
 *   2. end at the last sentence end (. ! ? 。 ।) that fits, keeping an emoji right after it;
 *   3. end at the last clause break that fits (: ; — – & | · or an emoji between phrases);
 *   4. last resort: cut at a word and drop dangling connectors ("for", "and", "the").
 * Pieces shorter than a third of `max` (or 12 characters) are not taken when
 * a later step does better. `complete` is false only for step 4.
 */
export function fitTitle(text: string, max: number): { text: string; complete: boolean } {
	let s = (text ?? "").replace(/\s+/g, " ").trim();
	if (s.length <= max) return { text: s, complete: true };
	if (max <= 0) return { text: "", complete: false };
	// 1. Trailing hashtags.
	const noTags = s.replace(new RegExp(`(?:\\s*${HASHTAG})+$`, "u"), "").trim();
	if (noTags && noTags !== s) {
		s = noTags;
		if (s.length <= max) return { text: s, complete: true };
	}
	const minLen = Math.min(Math.max(12, Math.floor(max / 3)), max);
	const window = s.slice(0, max + 1);
	// 2. Sentence ends inside the limit.
	let best = "";
	for (const m of window.matchAll(new RegExp(SENTENCE_END, "gu"))) {
		const end = (m.index ?? 0) + m[0].length;
		if (end > max) break;
		let head = s.slice(0, end);
		// Keep the emoji that closes the sentence ("…in 1 click! 💻✨").
		const after = new RegExp(`^\\s*(?:${EMOJI}\\s*)+`, "u").exec(s.slice(end))?.[0] ?? "";
		if (after && head.length + after.trimEnd().length <= max) head += after.trimEnd();
		if (head.trim().length >= minLen) best = head.trim();
	}
	if (best) return { text: best, complete: true };
	// 3. Clause breaks: punctuation separators, or an emoji between two phrases.
	for (const m of window.matchAll(new RegExp(`\\s*(?:${CLAUSE_BREAK}|\\s[—–&+-]\\s|(?:${EMOJI}\\s*)+)\\s*`, "gu"))) {
		const start = m.index ?? 0;
		const sep = m[0];
		// An emoji break keeps its emoji with the head; a punctuation break drops the separator.
		const head = EMOJI_RUN.test(sep) && !new RegExp(`${CLAUSE_BREAK}|[—–&+]`, "u").test(sep) ? s.slice(0, start + sep.trimEnd().length) : s.slice(0, start);
		if (head.trim().length > max) break;
		const clean = head.replace(DANGLING, "").trim();
		if (clean.length >= minLen && clean.length <= max && !DANGLING.test(` ${clean.split(" ").pop()}`)) best = clean;
	}
	if (best) return { text: best, complete: true };
	// 4. Word boundary, minus dangling connectors and separators.
	let cut = truncateAtWord(s, max);
	for (let i = 0; i < 4 && DANGLING.test(cut); i++) cut = cut.replace(DANGLING, "").trim();
	cut = cut.replace(/[\s,;:·•|–—-]+$/u, "").trim();
	return { text: cut, complete: endsSentence(cut) };
}

// ─── Hashtags ───────────────────────────────────────────────────────────────

/** Common words that are never a hashtag on their own. */
export const STOPWORDS = new Set(
	(
		"a an and or but if then so as at by for from in into of off on onto out over to up with without " +
		"the this that these those there here where when what which who whom whose why how " +
		"i me my mine we us our ours you your yours he him his she her hers it its they them their theirs " +
		"is am are was were be been being do does did done have has had having can could will would shall should may might must " +
		"not no yes very really just only also too even still yet ever never always maybe perhaps " +
		"about above after again against all any because before below between both down during each few more most other " +
		"same some such than through under until while once own " +
		"get got gets getting go goes going gone make makes made let lets like know knows knew think thing things " +
		"people person guy guys stuff kind sort lot lots way ways want wants say says said see seen look looks " +
		"okay ok yeah oh um uh hmm well right now today new one two three"
	).split(/\s+/),
);

/**
 * One hashtag token (no "#"): letters, digits and "_", multi-word tags joined
 * in PascalCase. Returns null for an empty or oversized tag.
 */
export function toHashtag(raw: string): string | null {
	const words = tagParts(String(raw ?? ""));
	if (words.length === 0) return null;
	const joined =
		words.length === 1
			? words[0]
			: words.map((w) => (/^\p{Ll}/u.test(w) ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join("");
	if (joined.length < 2 || joined.length > 40) return null;
	return joined;
}

/** Hashtag tokens, deduped case-insensitively, in order. */
export function normalizeTagList(tags: readonly string[], max = 20): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of tags) {
		const tag = toHashtag(raw);
		if (!tag) continue;
		const key = tag.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(tag);
		if (out.length >= max) break;
	}
	return out;
}

/**
 * Topic keywords as hashtags: words of four or more letters that are not
 * stopwords or numbers, most frequent first (ties keep text order). Empty
 * when the text has none — no tags is better than "#And #people #maybe".
 */
export function keywordTags(text: string, max = 5): string[] {
	const counts = new Map<string, { n: number; first: number }>();
	plainWords(stripAspectRatio(text)).forEach((w, i) => {
		if (w.length < 4 || STOPWORDS.has(w) || /^\d+$/.test(w)) return;
		const c = counts.get(w);
		if (c) c.n += 1;
		else counts.set(w, { n: 1, first: i });
	});
	return [...counts.entries()]
		.sort((a, b) => b[1].n - a[1].n || a[1].first - b[1].first)
		.slice(0, max)
		.map(([w]) => w);
}

/**
 * True when the tags are just the title split into words: three or more tags
 * that each are one title word, in title order.
 */
export function isTitleSplit(tags: readonly string[], title: string): boolean {
	const titleWords = plainWords(stripAspectRatio(title));
	if (tags.length < 3 || titleWords.length < 3) return false;
	const lowered = tags.map((t) => t.replace(/^#/, "").toLowerCase());
	if (!lowered.every((t) => titleWords.includes(t))) return false;
	let at = -1;
	for (const t of lowered) {
		const idx = titleWords.indexOf(t, at + 1);
		if (idx < 0) return false;
		at = idx;
	}
	return true;
}

/**
 * Clean the model's tags: real hashtag tokens, no stopwords, no ratio. When
 * the model only split the title into words, replace them with topic keywords
 * of `ground` (the transcript), or none.
 */
export function sanitizeGeneratedTags(
	tags: readonly string[],
	opts: { title?: string; ground?: string; max?: number },
): string[] {
	const max = opts.max ?? 20;
	if (opts.title && isTitleSplit(tags, opts.title)) {
		return normalizeTagList(keywordTags(opts.ground ?? "", Math.min(max, 5)), max);
	}
	return normalizeTagList(tags, max * 2)
		.filter((t) => {
			const key = t.toLowerCase();
			if (STOPWORDS.has(key)) return false;
			if (/^\d+(?:x\d+)?$/.test(key)) return false;
			return true;
		})
		.slice(0, max);
}

// ─── Grounding ──────────────────────────────────────────────────────────────

/** A transcript shorter than this many real words cannot carry the copy. */
export const MIN_GROUNDING_WORDS = 8;

/** Fewer real words than this is not speech to write from (Whisper's "you"). */
const SHORT_SPEECH_WORDS = 3;

export type GroundingBasis = "clip" | "source" | "idea" | "none";

export interface GroundingChoice {
	text: string;
	basis: GroundingBasis;
	/** True when nothing substantive exists: copy must not invent a topic. */
	lowConfidence: boolean;
	/** One line for the result / UI saying what the copy was written from. */
	note?: string;
}

/** Whether a text says enough to write copy from. */
export function substantive(text: string | null | undefined, minWords = MIN_GROUNDING_WORDS): boolean {
	const t = (text ?? "").trim();
	if (!t) return false;
	// Each word once: "पने अपने पने पने" is Whisper going round over music, not four words.
	const said = [...new Set(withoutLoops(t).split(" "))].join(" ");
	return wordCount(said) >= minWords && !isHallucinationPhrase(t);
}

/**
 * Pick the text the copy is written from:
 *   1. the clip's own transcript, when it has real speech;
 *   2. the source transcript over the clip's span (the render may be silent
 *      or broken while the source is fine);
 *   3. the clip idea's title + summary;
 *   4. nothing — low confidence, and the caller says so instead of inventing.
 */
export function chooseCopyGrounding(input: {
	clipTranscript?: string | null;
	clipNoSpeech?: boolean;
	sourceSpanTranscript?: string | null;
	ideaTitle?: string | null;
	ideaSummary?: string | null;
}): GroundingChoice {
	const clip = input.clipNoSpeech ? "" : (input.clipTranscript ?? "").trim();
	const source = (input.sourceSpanTranscript ?? "").trim();
	const fromSource: GroundingChoice = {
		text: source,
		basis: "source",
		lowConfidence: false,
		note: "The clip's own transcript was empty or no speech, so the copy was written from the source transcript over the clip's span.",
	};
	if (substantive(clip)) return { text: clip, basis: "clip", lowConfidence: false };
	if (substantive(source)) return fromSource;
	// A short clip with a few real words ("Lovable builds it for you") is still speech.
	if (substantive(clip, SHORT_SPEECH_WORDS)) return { text: clip, basis: "clip", lowConfidence: false };
	if (substantive(source, SHORT_SPEECH_WORDS)) return fromSource;
	const ideaTitle = contentTitle(input.ideaTitle);
	const ideaSummary = (input.ideaSummary ?? "").trim();
	const idea = [ideaTitle, ideaSummary].filter(Boolean).join(". ");
	if (substantive(idea, 4)) {
		return {
			text: idea,
			basis: "idea",
			lowConfidence: true,
			note: "No usable transcript for this clip; the copy was written from the clip idea's title and summary only. Check it against the video.",
		};
	}
	return {
		text: "",
		basis: "none",
		lowConfidence: true,
		note: "No transcript, source transcript or clip idea text for this clip, so there is nothing to write copy from. Write the copy by hand or fix the clip's audio first.",
	};
}

/** Words of a transcript between two times, from a word list with start/end. */
export function transcriptSpanText(
	wordsList: ReadonlyArray<{ text?: unknown; word?: unknown; start?: unknown; end?: unknown }>,
	fromSec: number,
	toSec: number,
): string {
	if (!Array.isArray(wordsList) || !(toSec > fromSec)) return "";
	const out: string[] = [];
	for (const w of wordsList) {
		const start = Number(w?.start);
		const end = Number(w?.end ?? w?.start);
		if (!Number.isFinite(start)) continue;
		if (end < fromSec || start > toSec) continue;
		const text = String(w?.text ?? w?.word ?? "").trim();
		if (text) out.push(text);
	}
	return out.join(" ").replace(/\s+/g, " ").trim();
}
