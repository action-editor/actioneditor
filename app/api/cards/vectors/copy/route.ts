import type { AppRequest } from "@/src/web/http";
import { confirmVectorCopy, listVectorCopies, offerVectorCopy, vectorCopyPlace, vectorCopyRead } from "@/lib/cards/vector-copies";
import { linkRequestUser } from "@/lib/clip/links/request";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { McpToolError } from "@/lib/mcp/types";
import { getServiceSupabase } from "@/lib/supabase/service";
import { EMBED_CARDS_MODEL } from "@/lib/text-embed/cards-job";

export const maxDuration = 60;

function fail(err: unknown, fallback: string): Response {
	if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
	return Response.json({ error: err instanceof Error ? err.message : fallback }, { status: 500 });
}

/**
 * GET /api/cards/vectors/copy
 * Where this person's copies of browser-kept card vectors go (`place`: the
 * folder's label, null when they chose none) and the files that have one.
 *
 * GET /api/cards/vectors/copy?provider=&fileId=
 * Where the tab reads one file's copy from (lib/cards/vector-copies.ts):
 * `read: { url, through }`, the provider's own short-lived address, or this
 * site's streamed one when the provider gives a browser none (`through`).
 * `read: null` when there is no copy. A file they can no longer open answers
 * 404. The copy itself is never in this answer.
 */
export async function GET(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const q = request.nextUrl.searchParams;
	const provider = (q.get("provider") ?? "").trim();
	const fileId = (q.get("fileId") ?? "").trim();
	const supabase = getServiceSupabase();
	try {
		if (!provider && !fileId) {
			const [place, copies] = await Promise.all([vectorCopyPlace(supabase, userId), listVectorCopies(supabase, userId, EMBED_CARDS_MODEL)]);
			return Response.json({ place, copies });
		}
		if (!provider || !fileId) return Response.json({ error: "provider and fileId are required" }, { status: 400 });
		await assertFileReachable(supabase, userId, { provider, fileId, sourceId: q.get("sourceId") ?? undefined });
		return Response.json({ read: await vectorCopyRead(supabase, userId, { provider, fileId }, EMBED_CARDS_MODEL) }, { headers: { "Cache-Control": "no-store" } });
	} catch (err) {
		return fail(err, "Couldn't read the copy");
	}
}

/**
 * POST /api/cards/vectors/copy { provider, fileId, action: "offer" }
 * An address in the folder the person chose in their own storage, for the tab
 * to send one file's vectors to itself (lib/storage/direct-upload.ts), with a
 * `ticket`. `offered: false` with a reason when there is no folder.
 *
 * POST /api/cards/vectors/copy { provider, fileId, action: "confirm", ticket, cards }
 * After the tab's upload: the provider is asked whether the file is there,
 * and where it is gets noted. `kept: false` with a reason otherwise.
 *
 * No vector is in either request: they go from the tab to the person's storage.
 */
export async function POST(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
	const provider = typeof body.provider === "string" ? body.provider.trim() : "";
	const fileId = typeof body.fileId === "string" ? body.fileId.trim() : "";
	if (!provider || !fileId) return Response.json({ error: "provider and fileId are required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		await assertFileReachable(supabase, userId, { provider, fileId, sourceId: typeof body.sourceId === "string" ? body.sourceId : undefined });
		if (body.action === "offer") return Response.json(await offerVectorCopy(supabase, userId, { provider, fileId }), { headers: { "Cache-Control": "no-store" } });
		if (body.action === "confirm") return Response.json(await confirmVectorCopy(supabase, userId, { provider, fileId }, { ticket: body.ticket, model: EMBED_CARDS_MODEL, cards: body.cards }));
		return Response.json({ error: "action must be offer or confirm" }, { status: 400 });
	} catch (err) {
		return fail(err, "Couldn't save the copy");
	}
}
