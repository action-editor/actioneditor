/**
 * Word search for the bundle: BM25 over a record's `text` and a frame's
 * `screen`, set as close to the store's full-text defaults as its docs say
 * (https://turbopuffer.com/docs/write, full_text_search; read 2026-11-16):
 * the word_v4 tokenizer (Unicode word boundaries), case-insensitive, no
 * stemming, no stop words removed, tokens of at most 39 characters, k1 1.2,
 * b 0.75, and k3 8 for a word asked twice (https://turbopuffer.com/docs/fts).
 *
 * The docs do not say what the word statistics cover. Measured on the store
 * (scripts/source-store-trial.ts, 2026-11-16): the whole namespace, not what
 * a filter lets through and not one write's rows, and every row that has the
 * attribute counts, an empty one with no words included; a row without it
 * does not. This counts the same way. Scores agree with the store's within
 * a few percent, not exactly. Pure.
 */

import { foldApostrophes } from "@/lib/linking/text";

export const FTS = Object.freeze({ k1: 1.2, b: 0.75, k3: 8, maxTokenLength: 39 });

/** A word: letters, marks and digits, joined across an apostrophe or a dot inside it (don't, 3.5, u.s). */
const WORD = /[\p{L}\p{M}\p{N}]+(?:['.][\p{L}\p{M}\p{N}]+)*/gu;

/** The words of a text as the index keeps them: lower case, in order, repeats kept. */
export function ftsTokens(text: string | null | undefined): string[] {
	if (!text) return [];
	const out: string[] = [];
	for (const match of foldApostrophes(text.toLowerCase()).matchAll(WORD)) {
		if (Array.from(match[0]).length <= FTS.maxTokenLength) out.push(match[0]);
	}
	return out;
}

/** One searchable attribute over many records: postings, lengths, and BM25 scores. */
export class Bm25Index {
	/** word → record id → times the word is in it. */
	private readonly postings = new Map<string, Map<string, number>>();
	private readonly lengths = new Map<string, number>();
	private readonly words = new Map<string, string[]>();
	private total = 0;

	get size(): number {
		return this.lengths.size;
	}

	/**
	 * Index a record's text, replacing what it had. A record without the
	 * attribute (null or undefined) is left out; one with an empty text is a
	 * document of no words, counted in the record count and the mean length,
	 * as the store counts it (measured by scripts/source-store-trial.ts).
	 */
	set(id: string, text: string | null | undefined): void {
		this.remove(id);
		if (text === null || text === undefined) return;
		const tokens = ftsTokens(text);
		const tf = new Map<string, number>();
		for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
		for (const [word, n] of tf) {
			let posting = this.postings.get(word);
			if (!posting) {
				posting = new Map();
				this.postings.set(word, posting);
			}
			posting.set(id, n);
		}
		this.lengths.set(id, tokens.length);
		this.words.set(id, [...tf.keys()]);
		this.total += tokens.length;
	}

	remove(id: string): void {
		const length = this.lengths.get(id);
		if (length === undefined) return;
		for (const word of this.words.get(id) ?? []) {
			const posting = this.postings.get(word);
			posting?.delete(id);
			if (posting && !posting.size) this.postings.delete(word);
		}
		this.lengths.delete(id);
		this.words.delete(id);
		this.total -= length;
	}

	/** BM25 of `query` for every record holding one of its words that `accept` lets through. */
	scores(query: string, accept: (id: string) => boolean = () => true): Map<string, number> {
		const out = new Map<string, number>();
		const n = this.lengths.size;
		if (!n) return out;
		const avg = this.total / n;
		const asked = new Map<string, number>();
		for (const t of ftsTokens(query)) asked.set(t, (asked.get(t) ?? 0) + 1);
		const accepted = new Map<string, boolean>();
		for (const [word, q] of asked) {
			const posting = this.postings.get(word);
			if (!posting) continue;
			const idf = Math.log(1 + (n - posting.size + 0.5) / (posting.size + 0.5));
			const qw = (q * (FTS.k3 + 1)) / (q + FTS.k3);
			for (const [id, tf] of posting) {
				let ok = accepted.get(id);
				if (ok === undefined) {
					ok = accept(id);
					accepted.set(id, ok);
				}
				if (!ok) continue;
				const length = this.lengths.get(id) ?? 0;
				const w = (tf * (FTS.k1 + 1)) / (tf + FTS.k1 * (1 - FTS.b + (FTS.b * length) / avg));
				out.set(id, (out.get(id) ?? 0) + idf * w * qw);
			}
		}
		return out;
	}
}
