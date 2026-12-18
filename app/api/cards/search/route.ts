import type { AppRequest } from "@/src/web/http";
import { meaningMatchScore, pickMeaningHits } from "@/lib/cards/meaning";
import { linkRequestUser } from "@/lib/clip/links/request";
import { findOp } from "@/lib/mcp/source-cards";
import { McpToolError } from "@/lib/mcp/types";
import { recentReachableKeys } from "@/lib/media/search/reachable";
import { type MomentHit, reachableKeyOf } from "@/lib/media/search/types";
import { readOwnVector } from "@/lib/source/store/card-vectors-own";
import { sourceCardVectorsOn } from "@/lib/source/store/records-hooks";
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

/**
 * POST /api/cards/search { words, vector, model }
 * The cards across the person's files closest in meaning to a search. The
 * vector is the search's own, made in the person's browser with the model
 * the cards' vectors were made with: this server makes none. `on: false`
 * while meaning search is off; a vector of another model finds nothing.
 */
export async function POST(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
	const words = typeof body.words === "string" ? body.words.trim().slice(0, 400) : "";
	if (!words) return Response.json({ error: "words are required" }, { status: 400 });
	if (!sourceCardVectorsOn()) return Response.json({ on: false, results: [], moments: [] });
	const vector = body.model === EMBED_CARDS_MODEL ? readOwnVector(body.vector) : null;
	if (!vector) return Response.json({ on: true, results: [], moments: [] });
	const supabase = getServiceSupabase();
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
		const picked = pickMeaningHits(scored, { limit: 16 });
		if (!picked.length) return Response.json({ on: true, results: [], moments: [] });
		// Named and placed as the person's Sources tab has them; a file it cannot reach is left out.
		const reach = await recentReachableKeys(supabase, userId);
		const moments: MomentHit[] = [];
		const results = new Map<string, CardMeaningFile>();
		for (const hit of picked) {
			const key = reachableKeyOf(hit.provider, hit.fileId);
			const at = reach.keys.get(key);
			if (!at) continue;
			const name = at.name ?? "";
			moments.push({ provider: hit.provider, fileId: hit.fileId, sourceId: at.sourceId, name, url: at.url ?? null, t0: hit.t0, t1: hit.t1, score: meaningMatchScore(hit.score), matchedOn: ["meaning"], snippet: hit.snippet });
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
					snippet: hit.snippet,
					provider: hit.provider,
					source: hit.provider === "SharedStorage" ? "shared" : "ghl",
					momentCount: 1,
				});
		}
		return Response.json({ on: true, results: [...results.values()], moments });
	} catch (err) {
		if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
		return Response.json({ error: err instanceof Error ? err.message : "Couldn't search the cards" }, { status: 500 });
	}
}
