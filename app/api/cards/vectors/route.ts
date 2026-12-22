import type { AppRequest } from "@/src/web/http";
import { linkRequestUser } from "@/lib/clip/links/request";
import { McpToolError } from "@/lib/mcp/types";
import { searchAddressOf } from "@/lib/cards/search-address";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { cardMeaningOwner, ownCardsToEmbed, saveOwnCardVectors } from "@/lib/source/store/card-vectors-own";
import { cardMeaningPlaceFor } from "@/lib/store-billing/install";
import { cardMeaningPlace } from "@/lib/source/store/records-hooks";
import { EMBED_CARDS_MODEL } from "@/lib/text-embed/cards-job";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 60;

function fail(err: unknown, fallback: string): Response {
	if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
	if (err instanceof RangeError) return Response.json({ error: err.message }, { status: 400 });
	return Response.json({ error: err instanceof Error ? err.message : fallback }, { status: 500 });
}

const OFF = { on: false, model: null, texts: [], cards: 0, waiting: 0 };

/**
 * GET /api/cards/vectors?provider=&fileId=
 * The cards of a file that have no meaning vector yet, with the text each
 * is made from, a batch at a time. The person's own machine makes the
 * vectors; this server makes none. `on: false` while meaning search is off.
 * On an install with no search store the answer is `keep: "browser"`: the
 * tab reads the cards itself (GET /api/cards), makes the vectors and keeps
 * them in its own storage under `owner`; nothing comes back here.
 *
 * The work is done at the address the person's searches read the file under
 * (lib/cards/search-address.ts), which may be the file's other address:
 * `address` says which, and `inSearch` whether their searches list the file
 * at all (false: the cards would be saved where no search of theirs looks).
 */
export async function GET(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const q = request.nextUrl.searchParams;
	const provider = (q.get("provider") ?? "").trim();
	const fileId = (q.get("fileId") ?? "").trim();
	if (!provider || !fileId) return Response.json({ error: "provider and fileId are required" }, { status: 400 });
	// A person whose search storage is used up keeps their vectors in the browser, as on a site with no store.
	const place = await cardMeaningPlaceFor(userId, "write", cardMeaningPlace());
	if (place === "off") return Response.json(OFF);
	const supabase = getServiceSupabase();
	try {
		await assertFileReachable(supabase, userId, { provider, fileId, sourceId: q.get("sourceId") ?? undefined });
		const at = await searchAddressOf(supabase, userId, { provider, fileId });
		const where = { address: { provider: at.provider, fileId: at.fileId }, inSearch: at.inSearch };
		if (place === "browser") return Response.json({ on: true, keep: "browser", owner: cardMeaningOwner(userId), model: EMBED_CARDS_MODEL, texts: [], cards: 0, waiting: 0, ...where });
		return Response.json({ on: true, ...(await ownCardsToEmbed(supabase, { provider: at.provider, fileId: at.fileId })), ...where });
	} catch (err) {
		return fail(err, "Couldn't read the cards");
	}
}

/**
 * POST /api/cards/vectors { provider, fileId, model, vectors: [{ id, textHash, vector }] }
 * The vectors a tab made for those cards. Each is checked and kept only for
 * a card the store still holds with the same words.
 */
export async function POST(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
	const provider = typeof body.provider === "string" ? body.provider.trim() : "";
	const fileId = typeof body.fileId === "string" ? body.fileId.trim() : "";
	if (!provider || !fileId) return Response.json({ error: "provider and fileId are required" }, { status: 400 });
	// A person whose search storage is used up keeps their vectors in the browser, as on a site with no store.
	const place = await cardMeaningPlaceFor(userId, "write", cardMeaningPlace());
	if (place === "off") return Response.json({ error: "Meaning search is not on here." }, { status: 409 });
	if (place === "browser") return Response.json({ error: "This site keeps no search store: the vectors stay in your browser. Reload the page and try again." }, { status: 409 });
	const supabase = getServiceSupabase();
	try {
		await assertFileReachable(supabase, userId, { provider, fileId, sourceId: typeof body.sourceId === "string" ? body.sourceId : undefined });
		// The same address the cards were read at (GET): where the person's searches read the file.
		const at = await searchAddressOf(supabase, userId, { provider, fileId });
		const saved = await saveOwnCardVectors(supabase, { provider: at.provider, fileId: at.fileId }, { model: body.model, vectors: body.vectors });
		return Response.json({ ...saved, address: { provider: at.provider, fileId: at.fileId }, inSearch: at.inSearch });
	} catch (err) {
		return fail(err, "Couldn't save the vectors");
	}
}
