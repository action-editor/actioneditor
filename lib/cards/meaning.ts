/**
 * lib/cards/meaning.ts — card meaning vectors for a file kept on This
 * computer: which text a card's vector is made from, how the
 * vectors of a file are kept as one block, and how a search's vector is
 * ranked against them.
 *
 * The text follows the account store's rule
 * (lib/source/store/records/cards.ts readyText): what was said or seen in
 * the card, then what is seen, in frame and on screen while it runs, then
 * what it is about. So "a red car" finds the moment someone talks while a
 * red car is in the picture, not only the moment the words are said.
 *
 * Speech and scene cards get a vector. The things in frame and the text on
 * screen ride in the texts of the cards they overlap, as there.
 *
 * A spoken card with something around it gets a second vector, of its
 * sentence alone (`own`), and a search takes the higher score. Measured
 * 2026-12-22 on 525 cards: a plain paraphrase of the words scored 0.42 on
 * average against the sentence and 0.345 against the fuller text (37 and 30
 * of 40 shown), while "a document on screen while he talks about the team"
 * scored 0.19 and 0.44. The account store keeps the same two
 * (lib/source/store/card-vectors.ts cardOwnText).
 *
 * Pure: no storage, no model, no browser. services/local-card-meaning.ts
 * holds those.
 */

import { noteId } from "@/lib/clip/links/types";
import type { Card } from "./types";

/** One card's place in a file's block of vectors. */
export interface MeaningRow {
	/** noteId of the card: provider, file and its time range. */
	id: string;
	kind: "speech" | "scene";
	/** Seconds on the file's clock. */
	t0: number;
	t1: number;
	/** Hash of the text the vector was made from. */
	textHash: string;
	/** A line to show for the match: the words said, or the scene. */
	snippet: string;
	/** The spoken card's second vector, of its sentence alone. */
	own?: true;
}

/** What tells one vector of a block from another: the card, and which of its two. */
export const meaningKey = (row: Pick<MeaningRow, "id" | "own">): string => (row.own ? `${row.id}~own` : row.id);

/** A row with the text to embed. */
export interface MeaningText extends MeaningRow {
	text: string;
}

/** A file's card vectors: `rows.length` vectors of `dim` floats, laid end to end in the rows' order. */
export interface MeaningBlock {
	model: string;
	dim: number;
	rows: MeaningRow[];
	vectors: Float32Array;
}

export interface MeaningHit extends MeaningRow {
	/** Cosine of the search's vector and the card's, both unit length. */
	score: number;
}

/**
 * 64 bits of a text as 16 hex, to tell whether a card's words changed since
 * its vector was made. Compared only with hashes made here, so it need not
 * be the account store's (and this module stays free of the store's code).
 */
export function meaningTextHash(text: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 2654435761);
		h2 = Math.imul(h2 ^ c, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

const clean = (v: unknown, max = 900): string =>
	String(v ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);

function few(texts: readonly string[], n: number, max: number): string {
	return [...new Set(texts.filter(Boolean))].slice(0, n).join("; ").slice(0, max);
}

/** The text one card's vector is made from, from the cards around it. Empty for a card with nothing said or seen. */
export function cardMeaningText(card: Card, around: readonly Card[]): string {
	const own = card.kind === "speech" ? clean(card.text) : card.kind === "scene" ? clean(card.text, 420) : "";
	if (!own) return "";
	const inRange = around.filter((o) => o !== card && o.t0 < card.t1 && o.t1 >= card.t0);
	const seen = few(inRange.filter((o) => o.kind === "scene").map((o) => clean(o.text)), 2, 420);
	const inFrame = few(inRange.filter((o) => o.kind === "appearance").map((o) => clean(o.label)), 8, 200);
	const onScreen = few(inRange.filter((o) => o.kind === "text").map((o) => clean(o.label)), 6, 200);
	const about = few(
		card.signposts.filter((p) => ["topic", "person", "product", "logo"].includes(p.kind) && !/^(voice|face|look|avatar):/.test(p.key)).map((p) => clean(p.label) || clean(p.key)),
		6,
		160,
	);
	return [
		card.kind === "speech" ? `Said: ${own}` : `Seen: ${own}`,
		card.kind !== "scene" && seen && `Seen: ${seen}`,
		inFrame && `In frame: ${inFrame}`,
		onScreen && `On screen: ${onScreen}`,
		about && `About: ${about}`,
	]
		.filter(Boolean)
		.join("\n");
}

/** A spoken card's sentence alone, as its second vector is made from it; "" for any other card. */
export function cardOwnMeaningText(card: Card): string {
	const said = card.kind === "speech" ? clean(card.text) : "";
	return said ? `Said: ${said}` : "";
}

/** The cards of a file that get a vector, each with its text: a spoken card with something around it twice. Two cards over the same range keep the first. */
export function meaningTexts(file: { provider: string; fileId: string }, cards: readonly Card[]): MeaningText[] {
	const out: MeaningText[] = [];
	const seen = new Set<string>();
	for (const card of cards) {
		if (card.kind !== "speech" && card.kind !== "scene") continue;
		const text = cardMeaningText(card, cards);
		if (!text) continue;
		const id = noteId({ provider: file.provider, fileId: file.fileId, t0: card.t0, t1: card.t1 });
		if (seen.has(id)) continue;
		seen.add(id);
		const row = { id, kind: card.kind, t0: card.t0, t1: card.t1, snippet: clean(card.summary || card.text, 240) };
		out.push({ ...row, textHash: meaningTextHash(text), text });
		const own = cardOwnMeaningText(card);
		if (own && own !== text) out.push({ ...row, own: true, textHash: meaningTextHash(own), text: own });
	}
	return out;
}

/** The texts that have no current vector in `block`: none kept, another model's, or made from other words. */
export function meaningTextsWaiting(texts: readonly MeaningText[], block: Pick<MeaningBlock, "model" | "rows"> | null, model: string): MeaningText[] {
	if (!block || block.model !== model) return [...texts];
	const kept = new Map(block.rows.map((r) => [meaningKey(r), r.textHash]));
	return texts.filter((t) => kept.get(meaningKey(t)) !== t.textHash);
}

/**
 * A file's block after new vectors were made: the rows of `texts` that have
 * a vector, old or new, in the texts' order. A card that is gone or whose
 * words changed loses its old vector. Null when no card has one. `made.ids`
 * are the texts' keys (meaningKey).
 */
export function mergeMeaningBlock(
	texts: readonly MeaningText[],
	old: MeaningBlock | null,
	made: { model: string; dim: number; ids: readonly string[]; vectors: Float32Array },
): MeaningBlock | null {
	const { model, dim } = made;
	const fresh = new Map(made.ids.map((id, i) => [id, i]));
	const before = old && old.model === model && old.dim === dim ? new Map(old.rows.map((r, i) => [meaningKey(r), { hash: r.textHash, i }])) : null;
	const rows: MeaningRow[] = [];
	const parts: Float32Array[] = [];
	for (const t of texts) {
		const at = fresh.get(meaningKey(t));
		const was = before?.get(meaningKey(t));
		const vector =
			at !== undefined ? made.vectors.subarray(at * dim, (at + 1) * dim) : was && was.hash === t.textHash && old ? old.vectors.subarray(was.i * dim, (was.i + 1) * dim) : null;
		if (!vector || vector.length !== dim) continue;
		rows.push({ id: t.id, kind: t.kind, t0: t.t0, t1: t.t1, textHash: t.textHash, snippet: t.snippet, ...(t.own ? { own: true as const } : {}) });
		parts.push(vector);
	}
	if (!rows.length) return null;
	const vectors = new Float32Array(rows.length * dim);
	parts.forEach((p, i) => vectors.set(p, i * dim));
	return { model, dim, rows, vectors };
}

/** Every card of a block scored against a search's vector, best first: a card with two vectors once, at the higher score. A vector of another size scores nothing. */
export function scoreMeaning(query: ArrayLike<number>, block: MeaningBlock): MeaningHit[] {
	const { dim, rows, vectors } = block;
	if (query.length !== dim || vectors.length < rows.length * dim) return [];
	const best = new Map<string, MeaningHit>();
	for (let r = 0; r < rows.length; r++) {
		let dot = 0;
		const base = r * dim;
		for (let d = 0; d < dim; d++) dot += query[d] * vectors[base + d];
		if (!Number.isFinite(dot)) continue;
		const held = best.get(rows[r].id);
		if (!held || dot > held.score) {
			const { own: _own, ...row } = rows[r];
			best.set(row.id, { ...row, score: dot });
		}
	}
	const hits = [...best.values()];
	return hits.sort((a, b) => b.score - a.score || a.t0 - b.t0);
}

/**
 * What counts as a match, measured 2026-12-18 on 61 searches with a right
 * card and 24 that nothing answered: at 0.30, 56 of the 61 right cards are
 * kept and 3 of the 24 searches with no answer still find a card (at 0.33:
 * 55 and 1; half the right cards score 0.45 or more, "a red car" 0.24). In a
 * tab, short searches for a right card ("buying a bouquet", "a reporter
 * asking questions") scored 0.30 to 0.31, so the floor is 0.30. A match is
 * at least MEANING_FLOOR, and within MEANING_WITHIN of the best.
 */
export const MEANING_FLOOR = 0.3;
export const MEANING_WITHIN = 0.12;

/** A card's cosine as a 0..1 match score beside the other matchers: 0.3 is a weak match, 0.6 a full one. */
export function meaningMatchScore(cosine: number): number {
	return Math.min(1, Math.max(0.3, (cosine - 0.2) / 0.4));
}

/**
 * Below the floor, for a reader that can judge: a fair paraphrase of a short
 * card ("going to eat with a pal at noon" for a 14-word card about lunch
 * with a friend) scores about 0.24, and so does an unrelated card, so the
 * score cannot tell them apart. A language model reading the card's words
 * can. Offered only to one (the AI Director), only when nothing reached the
 * floor, at most MEANING_POSSIBLE_MAX, and each marked as possible. A search
 * box keeps the floor for everything it found; when a whole search finds
 * nothing, the Sources tab lists the best two of these under one note that
 * says they are only the closest (editor/SourceSearch.tsx).
 */
export const MEANING_POSSIBLE_FLOOR = 0.2;
export const MEANING_POSSIBLE_MAX = 4;
/** A possible match's place beside the other matchers: under every sure one (meaningMatchScore is 0.3 at least). */
export const MEANING_POSSIBLE_SCORE = 0.2;
/** What a possible match's line starts with, so whoever reads it knows to check it. */
export const MEANING_POSSIBLE_PREFIX = "Possible match (weak: check it fits what was asked): ";

/** A possible match's line, marked once. */
export function possibleMeaningSnippet(snippet: string): string {
	return snippet.startsWith(MEANING_POSSIBLE_PREFIX) ? snippet : `${MEANING_POSSIBLE_PREFIX}${snippet}`;
}

/**
 * The hits worth showing from scored cards (of one file or many), best first, at most `limit`.
 * `possible`: when none reaches the floor, the best few of 0.20 and over, each marked `possible`.
 */
export function pickMeaningHits<T extends { score: number }>(
	scored: readonly T[],
	opts: { limit?: number; floor?: number; within?: number; possible?: boolean } = {},
): Array<T & { possible?: true }> {
	const sorted = [...scored].sort((a, b) => b.score - a.score);
	const best = sorted[0]?.score;
	if (best === undefined) return [];
	const least = opts.floor ?? MEANING_FLOOR;
	if (opts.possible && best < least) {
		return sorted
			.filter((h) => h.score >= MEANING_POSSIBLE_FLOOR)
			.slice(0, Math.min(MEANING_POSSIBLE_MAX, opts.limit ?? MEANING_POSSIBLE_MAX))
			.map((h) => ({ ...h, possible: true as const }));
	}
	const floor = Math.max(least, best - (opts.within ?? MEANING_WITHIN));
	return sorted.filter((h) => h.score >= floor).slice(0, opts.limit ?? 24);
}

/** A card of an account's file that a browser found in the vectors it keeps (an install with no search store). */
export interface BrowserMeaningHit {
	provider: string;
	fileId: string;
	t0: number;
	t1: number;
	snippet: string;
	/** The cosine the browser measured. */
	score: number;
}

/** Most hits a tab may send to be placed. */
export const BROWSER_MEANING_HITS_MAX = 64;

/** What a tab sent as found, checked: an account's file, times of sense, a cosine, a short line. Anything else is dropped. */
export function readBrowserMeaningHits(raw: unknown): BrowserMeaningHit[] {
	if (!Array.isArray(raw)) return [];
	const out: BrowserMeaningHit[] = [];
	for (const item of raw.slice(0, BROWSER_MEANING_HITS_MAX)) {
		const h = (item ?? {}) as Record<string, unknown>;
		const provider = typeof h.provider === "string" ? h.provider.trim().slice(0, 80) : "";
		const fileId = typeof h.fileId === "string" ? h.fileId.trim().slice(0, 400) : "";
		const t0 = Number(h.t0);
		const t1 = Number(h.t1);
		const score = Number(h.score);
		if (!provider || !fileId || provider === "Local") continue;
		if (!Number.isFinite(t0) || !Number.isFinite(t1) || t0 < 0 || t1 < t0) continue;
		if (!Number.isFinite(score) || score < -1 || score > 1) continue;
		out.push({ provider, fileId, t0, t1, score, snippet: clean(h.snippet, 240) });
	}
	return out;
}

/**
 * The key a browser files an account file's vectors under, beside the files
 * on This computer: the owner name the server gave this account
 * (lib/source/store/records-hooks.ts cardMeaningOwner), then the file's
 * address. Null for a key that is not one of these.
 */
export const ACCOUNT_MEANING_PREFIX = "acct:";
export function accountMeaningKey(owner: string, file: { provider: string; fileId: string }): string {
	return `${ACCOUNT_MEANING_PREFIX}${owner}:${file.provider}:${file.fileId}`;
}
export function readAccountMeaningKey(key: string): { owner: string; provider: string; fileId: string } | null {
	const m = /^acct:([0-9a-f]{8,64}):([^:]{1,80}):(.+)$/s.exec(key);
	return m ? { owner: m[1], provider: m[2], fileId: m[3] } : null;
}
