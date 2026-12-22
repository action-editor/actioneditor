import type { AppRequest } from "@/src/web/http";
import { type BrowserMeaningHit, MEANING_POSSIBLE_SCORE, meaningMatchScore, pickMeaningHits, possibleMeaningSnippet, readBrowserMeaningHits } from "@/lib/cards/meaning";
import { linkRequestUser } from "@/lib/clip/links/request";
import { findOp } from "@/lib/mcp/source-cards";
import { McpToolError } from "@/lib/mcp/types";
import { recentReachableKeys } from "@/lib/media/search/reachable";
import { type MomentHit, reachableKeyOf } from "@/lib/media/search/types";
import { cardMeaningOwner, readOwnVector } from "@/lib/source/store/card-vectors-own";
import { cardMeaningPlaceFor } from "@/lib/store-billing/install";
import { cardMeaningPlace } from "@/lib/source/store/records-hooks";
import { getServiceSupabase } from "@/lib/supabase/service";
import { EMBED_CARDS_MODEL } from "@/lib/text-embed/cards-job";

export const maxDuration = 30;

/** A file found only by a card's meaning, in the shape /api/media/search lists a file (the Sources search box reads both). */
export interface CardMeaningFile {
	accountId: string;
	accountName: string;
	fileId: string;
	name: string;
	url?: string | null;
	contentType?: string;
	matchedOn: "moment";
	snippet: string;
	provider: string;
	source: string;
	momentCount: number;
}

/** Hits named and placed as the person's Sources tab has their files; a file it cannot reach is left out. */
function placeHits(picked: ReadonlyArray<BrowserMeaningHit & { possible?: true }>, reach: Awaited<ReturnType<typeof recentReachableKeys>>): { results: CardMeaningFile[]; moments: MomentHit[] } {
	const moments: MomentHit[] = [];
	const results = new Map<string, CardMeaningFile>();
	for (const hit of picked) {
		const key = reachableKeyOf(hit.provider, hit.fileId);
		const at = reach.keys.get(key);
		if (!at) continue;
		const name = at.name ?? "";
		const snippet = hit.possible ? possibleMeaningSnippet(hit.snippet) : hit.snippet;
		moments.push({
			provider: hit.provider,
			fileId: hit.fileId,
			sourceId: at.sourceId,
			name,
			url: at.url ?? null,
			t0: hit.t0,
			t1: hit.t1,
			score: hit.possible ? MEANING_POSSIBLE_SCORE : meaningMatchScore(hit.score),
			matchedOn: ["meaning"],
			snippet,
			...(hit.possible ? { possible: true } : {}),
		});
		const row = results.get(key);
		if (row) row.momentCount += 1;
		else
			results.set(key, {
				accountId: at.sourceId,
				accountName: hit.provider === "SharedStorage" ? "My Files" : hit.provider,
				fileId: hit.fileId,
				name,
				url: at.url ?? null,
				...(at.contentType ? { contentType: at.contentType } : {}),
				matchedOn: "moment",
				snippet,
				provider: hit.provider,
				source: hit.provider === "SharedStorage" ? "shared" : "ghl",
				momentCount: 1,
			});
	}
	return { results: [...results.values()], moments };
}

/**
 * POST /api/cards/search { words, vector, model, pipelineId?, fileIds? }
 * The cards across the person's files closest in meaning to a search. The
 * vector is the search's own, made in the person's browser with the model
 * the cards' vectors were made with: this server makes none. `on: false`
 * while meaning search is off; a vector of another model finds nothing.
 *
 * On an install with no search store (`keep: "browser"`) the cards' vectors
 * are in the person's browser, and so is the search: the tab sends what it
 * found as `hits` [{ provider, fileId, t0, t1, score, snippet }] and this
 * names and places them as the person's Sources tab has the files, leaving
 * out any file they can no longer reach. The score is the tab's own.
 *
 * `possible: true` (the AI Director, which reads what it is given): when no
 * card reaches the floor, the best few under it come back marked as possible
 * matches (lib/cards/meaning.ts). The search box never asks for them.
 */
export async function POST(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
	const words = typeof body.words === "string" ? body.words.trim().slice(0, 400) : "";
	if (!words) return Response.json({ error: "words are required" }, { status: 400 });
	const possible = body.possible === true;
	// `pipelineId` (viewer access) keeps only that pipeline's files and `fileIds` only those files, as they do for media_search.
	const pipelineId = typeof body.pipelineId === "string" ? body.pipelineId.trim() : "";
	const fileIds = Array.isArray(body.fileIds) ? body.fileIds.filter((id): id is string => typeof id === "string" && id !== "").slice(0, 200) : [];
	const within = { ...(pipelineId ? { pipelineId } : {}), ...(fileIds.length ? { fileIds } : {}) };
	// A person whose search storage is used up keeps their vectors in the browser, as on a site with no store.
	const place = await cardMeaningPlaceFor(userId, "read", cardMeaningPlace());
	if (place === "off") return Response.json({ on: false, results: [], moments: [] });
	const supabase = getServiceSupabase();
	if (place === "browser") {
		const keep = { on: true, keep: "browser", owner: cardMeaningOwner(userId) };
		const picked = pickMeaningHits(readBrowserMeaningHits(body.hits), { limit: 16, possible });
		if (!picked.length) return Response.json({ ...keep, results: [], moments: [] });
		try {
			return Response.json({ ...keep, ...placeHits(picked, await recentReachableKeys(supabase, userId, within)) });
		} catch (err) {
			return Response.json({ error: err instanceof Error ? err.message : "Couldn't search the cards" }, { status: 500 });
		}
	}
	const vector = body.model === EMBED_CARDS_MODEL ? readOwnVector(body.vector) : null;
	if (!vector) return Response.json({ on: true, results: [], moments: [] });
	try {
		const found = await findOp(supabase, userId, { words, count: 24 }, { embed: async () => ({ ok: true, model: EMBED_CARDS_MODEL, vector: Array.from(vector), cached: false }) });
		const files = new Map(found.files.map((f) => [f.ref, f]));
		const scored: Array<{ provider: string; fileId: string; t0: number; t1: number; snippet: string; score: number }> = [];
		for (const card of found.cards) {
			// findCards says why each card is in the answer; only the ones meaning found are returned here (words are the search box's own).
			const score = Number(/\bmeaning (\d(?:\.\d+)?)/.exec(card.why)?.[1]);
			const file = files.get(card.file);
			if (!file || !Number.isFinite(score)) continue;
			scored.push({ provider: file.provider, fileId: file.fileId, t0: card.at[0], t1: card.at[1], snippet: card.text.slice(0, 240), score });
		}
		const picked = pickMeaningHits(scored, { limit: 16, possible });
		if (!picked.length) return Response.json({ on: true, results: [], moments: [] });
		return Response.json({ on: true, ...placeHits(picked, await recentReachableKeys(supabase, userId, within)) });
	} catch (err) {
		if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
		return Response.json({ error: err instanceof Error ? err.message : "Couldn't search the cards" }, { status: 500 });
	}
}
