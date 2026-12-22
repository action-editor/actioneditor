/**
 * A search of the account's cards by what they mean, from this browser. One
 * path for the Sources search box and the AI Director.
 *
 * The search's vector is made here, and only with a model that is already
 * on this computer: a search never asks to download one. Where the cards'
 * vectors are depends on the install:
 *   - with a search store, the vector goes to POST /api/cards/search and
 *     the server ranks the cards it keeps;
 *   - with none (`keep: "browser"`), the vectors are in this browser
 *     (./account-card-meaning.ts): they are ranked here, and the server is
 *     asked only to name and place the cards found.
 * Which it is comes back with the first answer and is remembered for the
 * page. Empty on any failure: the words still match.
 */

import type { MomentHit } from "@/lib/media/search/types";

export interface AccountMeaningFound {
	/** Files, in the shape /api/media/search lists one (app/api/cards/search/route.ts CardMeaningFile). */
	results: Array<Record<string, unknown>>;
	moments: MomentHit[];
}

const NONE: AccountMeaningFound = { results: [], moments: [] };

/** The owner name this account's vectors are filed under here, once the server has said this install keeps them in the browser. */
let browserOwner: string | null = null;

function packVector(vector: readonly number[]): string {
	const bytes = new Uint8Array(new Float32Array(vector).buffer);
	let packed = "";
	for (const b of bytes) packed += String.fromCharCode(b);
	return btoa(packed);
}

async function ask(body: Record<string, unknown>, signal?: AbortSignal): Promise<(AccountMeaningFound & { owner: string | null }) | null> {
	const res = await fetch("/api/cards/search", {
		method: "POST",
		credentials: "same-origin",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		signal,
	});
	if (!res.ok) return null;
	const got = (await res.json()) as { results?: unknown; moments?: unknown; keep?: unknown; owner?: unknown };
	return {
		results: Array.isArray(got.results) ? (got.results as Array<Record<string, unknown>>) : [],
		moments: Array.isArray(got.moments) ? (got.moments as MomentHit[]) : [],
		owner: got.keep === "browser" && typeof got.owner === "string" && got.owner ? got.owner : null,
	};
}

/** What narrows a search, as it narrows media_search: one pipeline's files, or these files. */
export interface MeaningWithin {
	pipelineId?: string | null;
	fileIds?: readonly string[];
}

const withinBody = (within: MeaningWithin) => ({
	...(within.pipelineId ? { pipelineId: within.pipelineId } : {}),
	...(within.fileIds?.length ? { fileIds: [...within.fileIds] } : {}),
});

async function fromThisBrowser(owner: string, words: string, vector: readonly number[], signal: AbortSignal | undefined, possible: boolean, within: MeaningWithin): Promise<AccountMeaningFound> {
	const { searchAccountMeaningHere } = await import("./account-card-meaning");
	const hits = await searchAccountMeaningHere(owner, vector, { possible });
	if (!hits.length || signal?.aborted) return NONE;
	const placed = await ask({ words, hits, ...(possible ? { possible: true } : {}), ...withinBody(within) }, signal);
	return placed ? { results: placed.results, moments: placed.moments } : NONE;
}

/**
 * `possible`: for a caller that reads what it is given (the AI Director). When no card reaches the
 * floor, the best few under it come back, each marked as a possible match (lib/cards/meaning.ts).
 * `pipelineId` or `fileIds` keep the answer to that pipeline's files or to those files (the server names
 * and places what was found, and leaves out the rest).
 */
export async function searchAccountCardsByMeaning(words: string, signal?: AbortSignal, opts: { possible?: boolean } & MeaningWithin = {}): Promise<AccountMeaningFound> {
	const possible = opts.possible === true;
	const within: MeaningWithin = { pipelineId: opts.pipelineId, fileIds: opts.fileIds };
	try {
		if (!words.trim()) return NONE;
		const { embedMeaningQueryQuietly } = await import("./browser-text-embed/cards");
		const got = await embedMeaningQueryQuietly(words, { signal });
		if (!got.ok || signal?.aborted) return NONE;
		if (browserOwner) return await fromThisBrowser(browserOwner, words, got.vector, signal, possible, within);
		const answer = await ask({ words, model: got.model, vector: packVector(got.vector), ...(possible ? { possible: true } : {}), ...withinBody(within) }, signal);
		if (!answer) return NONE;
		if (!answer.owner) return { results: answer.results, moments: answer.moments };
		browserOwner = answer.owner;
		return await fromThisBrowser(answer.owner, words, got.vector, signal, possible, within);
	} catch {
		return NONE;
	}
}
