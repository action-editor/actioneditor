/**
 * lib/text-embed/own-query.ts — a search's words as a meaning vector, made
 * on one of the person's own machines.
 *
 * The server holds no model, and our boxes make no vectors. When an agent's
 * card search has words, the server asks a tab of the person's that is open
 * right now, through the card job with one text of kind "query" (the job a
 * tab already runs: packages/actioneditor-editor/services/browser-text-embed/cards.ts),
 * which only a tab is ever shown (lib/mcp/relay.ts). It waits a few seconds and no
 * longer: with no tab open, or no answer in time, the search answers by
 * words and says so. A search never waits for a machine to come up.
 *
 * Answers are kept by model and words (the same words give the same vector
 * whoever asks), so a search asked again costs no second ask. Server only.
 */

import { EMBED_CARDS_MODEL, EMBED_CARDS_TOOL, MEANING_SEARCH_UNAVAILABLE, readEmbedCardsResult } from "./cards-job";

/** Answers kept, oldest out first. */
export const MEANING_QUERY_CACHE_MAX = 500;
/** A longer query is answered but not kept. */
export const MEANING_QUERY_CACHE_MAX_CHARS = 2_000;

export type MeaningQueryVector =
	| { ok: true; model: string; vector: number[]; cached: boolean }
	| { ok: false; unavailable: true; message: string; reason: string };

/** Answers by model and text, at most `max` (about 6 KB each), the least recently used out first. */
export class MeaningQueryCache {
	private readonly entries = new Map<string, readonly number[]>();
	constructor(readonly max: number = MEANING_QUERY_CACHE_MAX) {}

	static key(model: string, query: string): string {
		return `${model}\n${query}`;
	}

	get size(): number {
		return this.entries.size;
	}

	get(key: string): number[] | null {
		const hit = this.entries.get(key);
		if (!hit) return null;
		this.entries.delete(key);
		this.entries.set(key, hit);
		// A copy: a caller that changes its vector changes nothing kept.
		return [...hit];
	}

	set(key: string, vector: readonly number[]): void {
		if (this.max <= 0) return;
		this.entries.delete(key);
		this.entries.set(key, [...vector]);
		while (this.entries.size > this.max) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}
}

/** How long an agent's search waits for the person's tab to answer. A tab asks for work every few seconds. */
export const OWN_QUERY_WAIT_MS = 8_000;

export interface OwnQueryDeps {
	/** Whether a tab of the person's is open and can run the job. */
	tabLive?: (userId: string) => Promise<boolean>;
	/** Run the job on the person's tab and return its result, or throw. */
	dispatch?: (userId: string, args: Record<string, unknown>) => Promise<unknown>;
	cache?: MeaningQueryCache;
}

const shared = new MeaningQueryCache();
const unavailable = (reason: string): MeaningQueryVector => ({ ok: false, unavailable: true, message: MEANING_SEARCH_UNAVAILABLE, reason });

/** A search's words as a vector from the person's own open tab, or why there is none. Never throws. */
export async function embedMeaningQueryOnOwnMachine(userId: string, rawQuery: string, deps: OwnQueryDeps = {}): Promise<MeaningQueryVector> {
	const query = typeof rawQuery === "string" ? rawQuery : "";
	if (!userId || !query.trim()) return unavailable("no words to search");
	const cache = deps.cache ?? shared;
	const key = MeaningQueryCache.key(EMBED_CARDS_MODEL, query);
	const cacheable = query.length <= MEANING_QUERY_CACHE_MAX_CHARS;
	if (cacheable) {
		const hit = cache.get(key);
		if (hit) return { ok: true, model: EMBED_CARDS_MODEL, vector: hit, cached: true };
	}
	try {
		const tabLive = deps.tabLive ?? (async (id: string) => (await import("@/lib/mcp/relay")).userTabCanRun(id, EMBED_CARDS_TOOL));
		if (!(await tabLive(userId))) return unavailable("none of your browsers is open");
		const dispatch =
			deps.dispatch ??
			(async (id: string, args: Record<string, unknown>) =>
				(await import("@/lib/mcp/relay")).dispatchBrowserJob({ userId: id, tool: EMBED_CARDS_TOOL, args, idleTimeoutMs: OWN_QUERY_WAIT_MS, hardCapMs: OWN_QUERY_WAIT_MS }));
		const result = await dispatch(userId, {
			texts: [{ id: "query", text: query }],
			kind: "query",
			model: EMBED_CARDS_MODEL,
			__tabOnly: true,
			__background: true,
		});
		const vector = readEmbedCardsResult(result)?.vectors.get("query");
		if (!vector) return unavailable("your browser did not answer in time");
		const values = Array.from(vector);
		if (cacheable) cache.set(key, values);
		return { ok: true, model: EMBED_CARDS_MODEL, vector: values, cached: false };
	} catch (err) {
		return unavailable(err instanceof Error ? err.message : String(err));
	}
}
