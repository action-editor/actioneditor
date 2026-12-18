/**
 * Cutting a file into cards from its transcript and its vision index.
 *
 * Speech cards are one speaker's continuous say, cut at sentence ends,
 * speaker changes and long pauses, so a question and its reply are two cards.
 * Scene cards follow the caption timeline and cover the whole file. A run
 * where a person, product, logo or object stays in frame is a card, and so
 * is a run of the same on-screen words. Where a file has no scenes, gap
 * cards fill what speech leaves, so every second is in at least one card.
 *
 * No model and no I/O: the same input always cuts the same cards.
 */

import type { ClipLink } from "@/lib/clip/links/types";
import type { VisionOverview } from "@/lib/source/vision/details-shape";
import { cardMentions } from "./mentions";
import { addSignpost, type Card, type CardRole, signpost, voiceSignpost } from "./types";

export interface CardWord {
	text: string;
	start: number;
	end: number;
}

export type CardOverview = Partial<Pick<VisionOverview, "durationSec" | "stepSec" | "captions" | "labels" | "text" | "turns">>;

/** A speech card is closed before it runs longer than this. */
export const SPEECH_MAX_SEC = 40;
/** Shorter than this joins its neighbour when the same voice says both. */
export const SPEECH_MIN_SEC = 3;
/** A pause this long ends a card. */
const PAUSE_SEC = 2;
/** A pause this long ends a sentence that has no full stop. */
const SENTENCE_PAUSE_SEC = 0.8;
/** A change of voice shorter than this is an interjection, not a turn. */
const INTERJECTION_SEC = 1.5;
const MAX_APPEARANCE_LABELS = 40;
const MAX_OBJECT_LABELS = 12;
const MAX_TEXT_CARDS = 30;

export interface Sentence {
	i0: number;
	i1: number;
	t0: number;
	t1: number;
	question: boolean;
	voice: number | null;
}

export type Turn = [voice: number, start: number, end: number];

function voiceIn(turns: readonly Turn[], t0: number, t1: number): number | null {
	const seconds = new Map<number, number>();
	for (const [voice, a, b] of turns) {
		const shared = Math.min(b, t1) - Math.max(a, t0);
		if (shared > 0) seconds.set(voice, (seconds.get(voice) ?? 0) + shared);
	}
	let best: number | null = null;
	let most = 0;
	for (const [voice, sec] of seconds) {
		if (sec > most) {
			best = voice;
			most = sec;
		}
	}
	return best;
}

/** The transcript as sentences: closed by a full stop, a question mark, or a pause. */
export function sentencesOf(words: readonly CardWord[], turns: readonly Turn[] = []): Sentence[] {
	const out: Sentence[] = [];
	let i0 = 0;
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		const next = words[i + 1];
		const closes = /[.?!…]["')\]]?$/.test(w.text.trim()) || !next || next.start - w.end >= SENTENCE_PAUSE_SEC;
		if (!closes) continue;
		const t0 = words[i0].start;
		const t1 = Math.max(w.end, t0 + 0.05);
		out.push({ i0, i1: i + 1, t0, t1, question: /\?["')\]]?$/.test(w.text.trim()), voice: turns.length ? voiceIn(turns, t0, t1) : null });
		i0 = i + 1;
	}
	// A word or two from someone else inside one speaker's say stays with that speaker.
	for (let s = 1; s + 1 < out.length; s++) {
		const cur = out[s];
		if (cur.t1 - cur.t0 >= INTERJECTION_SEC) continue;
		const before = out[s - 1].voice;
		if (before != null && before === out[s + 1].voice && cur.voice !== before && !cur.question) cur.voice = before;
	}
	return out;
}

const NUMBER_WORDS = /(\d[\d,.]*\s?(%|percent|x|k|m|bn|million|billion|dollars|euros|pounds)\b|[$€£]\s?\d)/i;
const CTA_WORDS = /\b(subscribe|follow (me|us)|sign up|link (in|below)|click|download|book a call|check out|comment below|share this|join (us|the))\b/i;
const ADVICE_WORDS = /\b(you should|you need to|make sure|don't|never|always|the trick is|my advice|here's how|the best way)\b/i;
const STORY_WORDS = /\b(i remember|one day|years? ago|when i was|last (week|month|year)|back then|so i|we were)\b/i;

/** A first guess at what a card does, from its words alone. The labelling call corrects it. */
export function guessRole(text: string, afterQuestion = false): CardRole {
	const t = text.trim();
	if (/\?["')\]]?$/.test(t)) return "question";
	if (afterQuestion) return "answer";
	if (CTA_WORDS.test(t)) return "cta";
	if (NUMBER_WORDS.test(t)) return "number";
	if (STORY_WORDS.test(t)) return "story";
	if (ADVICE_WORDS.test(t)) return "advice";
	return "other";
}

/** A sentence that opens with one of these carries on the thought before it. */
const CARRIES_ON = /^(and|but|so|because|or|which|then|also|plus|though|although|whereas|while|except|that's why|which is why|i mean|you know)\b/i;

function startsCarrying(words: readonly CardWord[], s: Sentence): boolean {
	return CARRIES_ON.test(words.slice(s.i0, Math.min(s.i1, s.i0 + 3)).map((w) => w.text.trim()).join(" "));
}

function endsOpen(words: readonly CardWord[], s: Sentence): boolean {
	return !/[.?!…]["')\]]?$/.test(words[s.i1 - 1]?.text.trim() ?? "");
}

/**
 * One speaker's long say as pieces no longer than `maxSec`, cut at the best
 * place rather than wherever the limit falls: at the longest breath, not
 * before a sentence that carries on ("and", "because"), not after one that
 * trails off without a full stop.
 */
function splitLong(words: readonly CardWord[], piece: Sentence[], maxSec: number, minSec: number): Sentence[][] {
	const out: Sentence[][] = [];
	let rest = piece;
	while (rest.length > 1 && rest[rest.length - 1].t1 - rest[0].t0 > maxSec) {
		let best = -1;
		let bestScore = Number.NEGATIVE_INFINITY;
		let lastFit = -1;
		for (let k = 1; k < rest.length; k++) {
			const left = rest[k - 1].t1 - rest[0].t0;
			if (left > maxSec) break;
			lastFit = k;
			const right = rest[rest.length - 1].t1 - rest[k].t0;
			if (left < minSec || right < minSec) continue;
			const gap = Math.max(0, rest[k].t0 - rest[k - 1].t1);
			const score =
				Math.min(gap, 2) * 2 -
				(startsCarrying(words, rest[k]) ? 1.5 : 0) -
				(endsOpen(words, rest[k - 1]) ? 0.75 : 0) +
				// A fuller card beats a scrap, all else equal.
				(left / maxSec) * 1.2;
			if (score > bestScore) {
				bestScore = score;
				best = k;
			}
		}
		const at = best > 0 ? best : lastFit;
		if (at <= 0) break;
		out.push(rest.slice(0, at));
		rest = rest.slice(at);
	}
	out.push(rest);
	return out;
}

export interface SpeechGroups {
	/** The words the sentences index into. */
	words: CardWord[];
	sentences: Sentence[];
	/** Sentence index each card starts at, in order; the first is 0. */
	starts: number[];
}

/** Where the transcript is cut into speech cards, by rule: voices, pauses, questions, length. */
export function speechGroups(
	words: readonly CardWord[],
	turns: readonly Turn[] = [],
	opts: { maxSec?: number; minSec?: number } = {},
): SpeechGroups {
	const maxSec = opts.maxSec ?? SPEECH_MAX_SEC;
	const minSec = opts.minSec ?? SPEECH_MIN_SEC;
	const clean = words.filter((w) => w.text.trim() && Number.isFinite(w.start) && Number.isFinite(w.end) && w.end >= w.start);
	const sentences = sentencesOf(clean, turns);

	// One voice without a long pause is a run; a question closes a piece so what follows can be its answer.
	const pieces: Sentence[][] = [];
	let cur: Sentence[] = [];
	for (const s of sentences) {
		const last = cur[cur.length - 1];
		if (last) {
			const newVoice = s.voice != null && cur[0].voice != null && s.voice !== cur[0].voice;
			const paused = s.t0 - last.t1 >= PAUSE_SEC;
			const asked = last.question && !s.question && last.t1 - cur[0].t0 >= 1;
			if (newVoice || paused || asked) {
				pieces.push(cur);
				cur = [];
			}
		}
		cur.push(s);
	}
	if (cur.length) pieces.push(cur);
	const groups = pieces.flatMap((piece) => splitLong(clean, piece, maxSec, minSec));

	// A scrap too short to stand joins the same voice beside it, unless it is a question or a reply.
	const merged: Sentence[][] = [];
	for (const group of groups) {
		const prev = merged[merged.length - 1];
		const length = group[group.length - 1].t1 - group[0].t0;
		const sameVoice = prev && prev[0].voice === group[0].voice;
		const near = prev && group[0].t0 - prev[prev.length - 1].t1 < PAUSE_SEC;
		const fits = prev && group[group.length - 1].t1 - prev[0].t0 <= maxSec;
		const prevAsked = prev?.[prev.length - 1].question;
		if (prev && length < minSec && sameVoice && near && fits && !prevAsked && !group[group.length - 1].question) prev.push(...group);
		else merged.push([...group]);
	}
	const starts: number[] = [];
	let at = 0;
	for (const group of merged) {
		starts.push(at);
		at += group.length;
	}
	return { words: clean, sentences, starts };
}

/** The speech cards a set of cuts makes. */
export function cardsOfGroups(groups: SpeechGroups): Card[] {
	const { words, sentences, starts } = groups;
	const out: Card[] = [];
	for (let g = 0; g < starts.length; g++) {
		const first = sentences[starts[g]];
		const last = sentences[(starts[g + 1] ?? sentences.length) - 1];
		if (!first || !last) continue;
		const text = words
			.slice(first.i0, last.i1)
			.map((w) => w.text.trim())
			.join(" ");
		const before = g > 0 ? sentences[starts[g] - 1] : null;
		// Word times that jump back between sentences (a transcript joined from pieces) would end a card before it starts.
		const own = sentences.slice(starts[g], starts[g + 1] ?? sentences.length);
		out.push({
			kind: "speech",
			t0: Math.min(...own.map((s) => s.t0)),
			t1: Math.max(...own.map((s) => s.t1)),
			speaker: first.voice,
			text,
			role: guessRole(text, !!before?.question),
			signposts: [],
		});
	}
	return out;
}

/** What each person says, in order: one card per continuous say. */
export function speechCards(
	words: readonly CardWord[],
	turns: readonly Turn[] = [],
	opts: { maxSec?: number; minSec?: number } = {},
): Card[] {
	return cardsOfGroups(speechGroups(words, turns, opts));
}

/**
 * The place a caption's setting names, short enough for two scenes to share:
 * "Indoor, likely a home office with a sign behind one man" is "home office".
 * Empty when the setting says only indoors or outdoors.
 */
export function placeName(setting: string): string {
	const parts = setting
		.toLowerCase()
		.split(/[,.;(]| with | where | and | for | behind | showing /)
		.map((p) =>
			p
				.replace(/\b(likely|possibly|probably|perhaps|appears to be|seems to be|maybe|an?|the|in|at|of|setting|environment|area|space)\b/g, " ")
				// How a place is lit or kept is not where it is.
				.replace(/\b(dimly|brightly|well|poorly|softly|warmly|naturally)[- ]lit\b/g, " ")
				.replace(/\b(bright|dark|dim|lit|sunny|cozy|cosy|clean|tidy|cluttered|messy|modern|contemporary|stylish|spacious|small|large|simple|plain|professional|typical|generic|neutral|blurred|blurry|virtual)\b/g, " ")
				.replace(/\s+/g, " ")
				.trim(),
		)
		.filter((p) => p && !/^(indoors?|outdoors?|inside|outside|unknown|unclear|none|n\/a|room|background|backdrop|interior|exterior|scene|location|place)$/.test(p));
	const name = parts[0] ?? "";
	return name.split(" ").length <= 4 ? name : "";
}

/** The caption timeline as cards: neighbouring captions that say the same are one scene. */
export function sceneCards(overview: CardOverview | null | undefined): Card[] {
	const captions = [...(overview?.captions ?? [])].filter((c) => Number.isFinite(c.t)).sort((a, b) => a.t - b.t);
	const out: Card[] = [];
	const duration = overview?.durationSec ?? 0;
	for (let i = 0; i < captions.length; i++) {
		const c = captions[i];
		const next = captions[i + 1];
		// A scene lasts until the next caption starts, so scenes leave no hole between them.
		const end = Math.max(c.end > c.t ? c.end : c.t, next ? next.t : Math.max(duration, c.end, c.t + (overview?.stepSec ?? 2)));
		const start = i === 0 ? Math.min(c.t, 0) : c.t;
		const last = out[out.length - 1];
		const same = last && (last.text === c.caption || (!!c.setting && last.label === c.setting && last.text === c.caption));
		if (same) {
			last.t1 = end;
			continue;
		}
		const card: Card = { kind: "scene", t0: Math.max(0, start), t1: end, text: c.caption, signposts: [] };
		if (c.setting) addSignpost(card, signpost("place", placeName(c.setting)));
		out.push(card);
	}
	return out.filter((c) => c.t1 > c.t0);
}

function runs(times: readonly number[], step: number): Array<[number, number]> {
	const sorted = [...times].filter(Number.isFinite).sort((a, b) => a - b);
	const out: Array<[number, number]> = [];
	for (const t of sorted) {
		const last = out[out.length - 1];
		if (last && t - last[1] <= step * 2.5) last[1] = t;
		else out.push([t, t]);
	}
	return out.map(([a, b]) => [a, b + step]);
}

/** A run where one person, product, logo or object stays in frame. */
export function appearanceCards(overview: CardOverview | null | undefined): Card[] {
	const step = overview?.stepSec && overview.stepSec > 0 ? overview.stepSec : 2;
	const labels = [...(overview?.labels ?? [])].sort((a, b) => b.count - a.count);
	const named = labels.filter((l) => l.kind !== "object").slice(0, MAX_APPEARANCE_LABELS);
	// "person" as an object is every talking head; the faces and voices already say that.
	const objects = labels.filter((l) => l.kind === "object" && l.count >= 3 && !/^(person|people|man|woman|face)$/i.test(l.label)).slice(0, MAX_OBJECT_LABELS);
	const out: Card[] = [];
	for (const l of [...named, ...objects]) {
		const kind = l.kind === "object" ? "object" : l.kind;
		for (const [t0, t1] of runs(l.times ?? [], step)) {
			const card: Card = { kind: "appearance", t0, t1, label: l.label, signposts: [] };
			addSignpost(card, signpost(kind, l.label));
			out.push(card);
		}
	}
	return out;
}

/** A run of the same words on screen. */
export function textCards(overview: CardOverview | null | undefined): Card[] {
	const lines = [...(overview?.text ?? [])]
		.filter((t) => t.text.trim().length >= 3)
		.sort((a, b) => b.score * b.count - a.score * a.count)
		.slice(0, MAX_TEXT_CARDS);
	const out: Card[] = [];
	for (const line of lines) {
		for (const [a, b] of line.spans ?? []) {
			if (!(b > a)) continue;
			const card: Card = { kind: "text", t0: a, t1: b, label: line.text.trim().slice(0, 120), signposts: [] };
			addSignpost(card, signpost("text", line.text));
			out.push(card);
		}
	}
	return out;
}

/** The stretches of [0, duration] that no card covers, longer than `minSec`. */
export function uncovered(cards: readonly Pick<Card, "t0" | "t1">[], durationSec: number, minSec = 0.5): Array<[number, number]> {
	const sorted = [...cards].sort((a, b) => a.t0 - b.t0);
	const out: Array<[number, number]> = [];
	let at = 0;
	for (const c of sorted) {
		if (c.t0 - at >= minSec) out.push([at, c.t0]);
		at = Math.max(at, c.t1);
	}
	if (durationSec - at >= minSec) out.push([at, durationSec]);
	return out;
}

/** How one speech card leads to the next: a reply, or the same speaker picking up again. */
export function sequenceLinks(file: { provider: string; fileId: string }, speech: readonly Card[]): ClipLink[] {
	const out: ClipLink[] = [];
	const end = (c: Card) => ({ provider: file.provider, fileId: file.fileId, t0: c.t0, t1: c.t1 });
	for (let i = 0; i + 1 < speech.length; i++) {
		const a = speech[i];
		const b = speech[i + 1];
		if (b.t0 - a.t1 > 6) continue;
		const voices = a.speaker != null && b.speaker != null;
		if (voices && a.speaker !== b.speaker) {
			out.push({ a: end(a), b: end(b), kind: "response", strength: a.role === "question" ? 0.85 : 0.6, why: a.role === "question" ? "The other speaker answers the question." : "The other speaker replies." });
		} else if (a.role === "question") {
			out.push({ a: end(a), b: end(b), kind: "response", strength: 0.6, why: "What is said right after the question." });
		}
		// The same speaker, back after someone else spoke.
		const after = speech[i + 2];
		if (voices && after && a.speaker !== b.speaker && after.speaker === a.speaker && after.t0 - a.t1 <= 30) {
			out.push({ a: end(a), b: end(after), kind: "continues", strength: 0.5, why: "The same speaker picks up after the reply." });
		}
	}
	return out;
}

export function turnsOf(overview?: CardOverview | null): Turn[] {
	return (overview?.turns ?? []).filter((t) => Array.isArray(t) && t[2] > t[1]) as Turn[];
}

export interface CardBuild {
	cards: Card[];
	links: ClipLink[];
	durationSec: number;
}

/**
 * Every card of one file. Speech cards carry the people, products and logos
 * in frame while they are said, and the place they are said in, so one card
 * sits under several signposts.
 */
export function buildCards(
	file: { provider: string; fileId: string },
	words: readonly CardWord[],
	overview?: CardOverview | null,
	opts: { speech?: Card[] } = {},
): CardBuild {
	const turns = turnsOf(overview);
	// Speech cards whose cuts a model has checked are passed in; the rest are cut by rule.
	// Topics a model wrote stay with a passed-in card; the ones read off the words are read again below.
	const speech = opts.speech
		? opts.speech.map((c) => ({ ...c, signposts: c.labelled ? c.signposts.filter((s) => s.kind === "topic") : [] }))
		: speechCards(words, turns);
	const scenes = sceneCards(overview);
	const seen = appearanceCards(overview);
	const text = textCards(overview);
	const lastWord = words.length ? words[words.length - 1].end : 0;
	const durationSec = Math.max(overview?.durationSec ?? 0, lastWord, ...scenes.map((c) => c.t1));

	// What is said comes first: the names and subjects of the card, then who says it, then what is on screen.
	const said = cardMentions(speech.map((c) => c.text));
	speech.forEach((card, i) => {
		for (const topic of said[i]) addSignpost(card, signpost("topic", topic));
		if (card.speaker != null) addSignpost(card, voiceSignpost(file.provider, file.fileId, card.speaker));
		for (const other of seen) {
			if (!(other.t0 < card.t1 && other.t1 > card.t0)) continue;
			// A chair or a plant in the room is not what the card is about; it stays on its own "in frame" card.
			for (const s of other.signposts) if (s.kind !== "object") addSignpost(card, s);
		}
		const mid = (card.t0 + card.t1) / 2;
		const scene = scenes.find((s) => s.t0 <= mid && s.t1 > mid);
		for (const s of scene?.signposts ?? []) addSignpost(card, s);
	});

	// Scenes cover the file when there are any; without them, gaps fill what speech leaves.
	const gaps: Card[] =
		scenes.length > 0
			? uncovered(scenes, durationSec, 1).map(([t0, t1]) => ({ kind: "gap" as const, t0, t1, signposts: [] }))
			: uncovered(speech, durationSec, 1).map(([t0, t1]) => ({ kind: "gap" as const, t0, t1, signposts: [] }));

	const cards = [...speech, ...scenes, ...seen, ...text, ...gaps].sort((a, b) => a.t0 - b.t0 || a.t1 - b.t1);
	return { cards, links: sequenceLinks(file, speech), durationSec };
}
