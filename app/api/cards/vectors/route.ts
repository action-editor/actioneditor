import type { AppRequest } from "@/src/web/http";
import { linkRequestUser } from "@/lib/clip/links/request";
import { McpToolError } from "@/lib/mcp/types";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { ownCardsToEmbed, saveOwnCardVectors } from "@/lib/source/store/card-vectors-own";
import { sourceCardVectorsOn } from "@/lib/source/store/records-hooks";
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
 */
export async function GET(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const q = request.nextUrl.searchParams;
	const provider = (q.get("provider") ?? "").trim();
	const fileId = (q.get("fileId") ?? "").trim();
	if (!provider || !fileId) return Response.json({ error: "provider and fileId are required" }, { status: 400 });
	if (!sourceCardVectorsOn()) return Response.json(OFF);
	const supabase = getServiceSupabase();
	try {
		await assertFileReachable(supabase, userId, { provider, fileId, sourceId: q.get("sourceId") ?? undefined });
		return Response.json({ on: true, ...(await ownCardsToEmbed(supabase, { provider, fileId })) });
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
	if (!sourceCardVectorsOn()) return Response.json({ error: "Meaning search is not on here." }, { status: 409 });
	const supabase = getServiceSupabase();
	try {
		await assertFileReachable(supabase, userId, { provider, fileId, sourceId: typeof body.sourceId === "string" ? body.sourceId : undefined });
		return Response.json(await saveOwnCardVectors(supabase, { provider, fileId }, { model: body.model, vectors: body.vectors }));
	} catch (err) {
		return fail(err, "Couldn't save the vectors");
	}
}
