/**
 * What scripts/store-baselines.ts, scripts/store-trial-20.ts and the shadow
 * reads of lib/source/store/read.ts read and compare (plan F12; Stage 4 row 4.6): the fixed queries, and every reader's
 * answer in one normalized shape, so an answer from the rows readers of today
 * and one from the records can be laid side by side. Pure: no database, no
 * store, no Node module.
 *
 * Times are integer ms on the address's own clock (what the person sees), so
 * a reader that keeps seconds and one that keeps whole-file ms meet.
 */

export const READERS = ["transcript", "cards", "links", "details", "search", "similar", "hubs", "related"] as const;
export type Reader = (typeof READERS)[number];

/** A file as the person reached it. */
export interface FileRef {
	provider: string;
	fileId: string;
	name?: string;
	durationSec?: number;
}

export type Query =
	| { id: string; reader: "transcript" | "cards" | "links"; file: FileRef }
	| { id: string; reader: "details"; file: FileRef; fromSec: number; toSec: number }
	| { id: string; reader: "search"; q: string; why: string }
	| { id: string; reader: "similar"; file: FileRef; tSec: number }
	| { id: string; reader: "hubs" }
	| { id: string; reader: "related"; file: FileRef; t0: number; t1: number };

/** One item of a ranked answer. `file` is `${provider}::${fileId}`. */
export interface Hit {
	file: string;
	t0: number;
	t1: number;
	label?: string;
	score?: number;
}

export interface KeyedCard {
	/** `${kind}:${t0}-${t1}:${label}` (ms; lib/cards/types.ts cardKey): two look cards can share their times. */
	key: string;
	label: string;
	/** `${kind}:${key}` of each signpost, sorted. */
	posts: string[];
}

export interface KeyedLink {
	/** `${kind}:${a0}-${a1}>${b0}-${b1}` (ms). */
	key: string;
	strength: number;
	basis?: string;
}

export interface Hub {
	key: string;
	label: string;
	cards: number;
	files: number;
}

export type Answer =
	| { reader: "transcript"; words: Array<[text: string, start: number, end: number]> }
	| { reader: "cards"; cards: KeyedCard[]; links: KeyedLink[] }
	/** `rowsOnly`: links a person pinned or hid, and links to another file: never records of this file (plan H1). */
	| { reader: "links"; links: KeyedLink[]; rowsOnly: number }
	/** `part|t|label`, sorted: every face, object, line, tag, caption and look whose own time is in the window. */
	| { reader: "details"; items: string[] }
	| { reader: "search" | "similar" | "related"; hits: Hit[] }
	| { reader: "hubs"; hubs: Hub[] };

/** One query's answer as one reader gave it. */
export interface Answered {
	query: string;
	reader: Reader;
	answer: Answer | null;
	ms: number;
	error?: string;
	/** Passes or sources the reader said it did not search. */
	notSearched?: string[];
}

/** What a run of one reader over every query wrote. */
export interface AnswerSet {
	reader: "rows" | "records";
	/** Where the answers came from: `live` (the database), `dump` (the dumped rows), `bundle` or `turbopuffer`. */
	via: string;
	at: string;
	answers: Answered[];
}

// ─── normalizing ────────────────────────────────────────────────────────────

export const ms = (sec: unknown): number => Math.round(Number(sec) * 1000);
export const fileOf = (provider: string, fileId: string): string => `${provider}::${fileId}`;
export const flat = (text: unknown, max = 80): string =>
	String(text ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase()
		.slice(0, max);

export const cardKeyOf = (kind: string, t0Sec: number, t1Sec: number, label = ""): string => `${kind}:${ms(t0Sec)}-${ms(t1Sec)}:${flat(label, 200)}`;
export const linkKeyOf = (kind: string, a: readonly [number, number], b: readonly [number, number]): string =>
	`${kind}:${ms(a[0])}-${ms(a[1])}>${ms(b[0])}-${ms(b[1])}`;

/** Words as `[text, start ms, end ms]`, trimmed, in order. */
export function wordsAnswer(words: ReadonlyArray<{ text: string; start: number; end: number }>): Answer {
	return { reader: "transcript", words: words.map((w) => [String(w.text).trim(), ms(w.start), ms(w.end)]) };
}

export interface CardIn {
	kind: string;
	t0: number;
	t1: number;
	label?: string | null;
	signposts?: ReadonlyArray<{ kind: string; key: string }>;
}

export interface LinkIn {
	a: { t0: number; t1: number };
	b: { t0: number; t1: number };
	kind: string;
	strength?: number | null;
	basis?: string | null;
}

/**
 * A voice signpost names the file it was read under: `voice:<provider>:<file id>:<n>`
 * on rows, `voice:<file key>:<n>` in records. Only its number is compared.
 */
const postKey = (kind: string, key: string): string => {
	const voice = /^voice:.+:(\d+)$/.exec(key);
	return `${kind}:${voice ? `voice:${voice[1]}` : key}`;
};

export function keyedCard(c: CardIn): KeyedCard {
	return {
		key: cardKeyOf(c.kind, c.t0, c.t1, c.label ?? ""),
		label: flat(c.label, 200),
		posts: [...new Set((c.signposts ?? []).map((p) => postKey(p.kind, p.key)))].sort(),
	};
}

export function keyedLink(l: LinkIn): KeyedLink {
	return {
		key: linkKeyOf(l.kind, [l.a.t0, l.a.t1], [l.b.t0, l.b.t1]),
		strength: Math.round((Number(l.strength) || 0) * 1000) / 1000,
		...(l.basis ? { basis: l.basis } : {}),
	};
}

const byKey = <T extends { key: string }>(a: T, b: T) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export function cardsAnswer(cards: readonly CardIn[], links: readonly LinkIn[]): Answer {
	return { reader: "cards", cards: cards.map(keyedCard).sort(byKey), links: links.map(keyedLink).sort(byKey) };
}

/** A stored link of a file: one a records reader can hold (made by a build, both ends in the file) or one that stays a row. */
export interface StoredLinkIn extends LinkIn {
	origin?: string | null;
	sameFile: boolean;
}

export function linksAnswer(links: readonly StoredLinkIn[]): Answer {
	const kept = links.filter((l) => (l.origin ?? "auto") === "auto" && l.sameFile);
	return { reader: "links", links: kept.map(keyedLink).sort(byKey), rowsOnly: links.length - kept.length };
}

/** One detail item in its part, by its own time and what it says. */
export interface DetailIn {
	part: "face" | "object" | "text" | "tag" | "moment" | "look";
	tSec: number;
	label?: string | null;
}

/** Items whose own time lies in [fromSec, toSec] (both ends kept), as sorted strings. */
export function detailsAnswer(items: readonly DetailIn[], fromSec: number, toSec: number): Answer {
	const from = ms(fromSec);
	const to = ms(toSec);
	const out: string[] = [];
	for (const it of items) {
		const t = ms(it.tSec);
		if (t < from || t > to) continue;
		out.push(`${it.part}|${t}|${flat(it.label)}`);
	}
	return { reader: "details", items: out.sort() };
}

export function hitsAnswer(reader: "search" | "similar" | "related", hits: readonly Hit[]): Answer {
	return { reader, hits: hits.map((h) => ({ ...h, t0: Math.round(h.t0), t1: Math.round(h.t1) })) };
}

export function hubsAnswer(hubs: readonly Hub[]): Answer {
	return { reader: "hubs", hubs: hubs.map((h) => ({ key: h.key, label: flat(h.label), cards: h.cards, files: h.files })) };
}
