import type { AppRequest } from "@/src/web/http";
import { applyFileSeamAnswers, fileSeams } from "@/lib/cards/store";
import type { SeamAnswer } from "@/lib/cards/refine";
import { linkRequestUser } from "@/lib/clip/links/request";
import { McpToolError } from "@/lib/mcp/types";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 60;

function fail(err: unknown, fallback: string): Response {
	if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
	return Response.json({ error: err instanceof Error ? err.message : fallback }, { status: 500 });
}

/**
 * GET /api/cards/seams?provider=&fileId=
 * The cuts between a file's speech cards that a model should look at, each
 * with the sentences on both sides. Empty once they have been checked.
 */
export async function GET(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const q = request.nextUrl.searchParams;
	const provider = (q.get("provider") ?? "").trim();
	const fileId = (q.get("fileId") ?? "").trim();
	if (!provider || !fileId) return Response.json({ error: "provider and fileId are required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		await assertFileReachable(supabase, userId, { provider, fileId, sourceId: q.get("sourceId") ?? undefined });
		return Response.json(await fileSeams(supabase, userId, { provider, fileId }));
	} catch (err) {
		return fail(err, "Couldn't read the cuts");
	}
}

/**
 * POST /api/cards/seams { provider, fileId, answers: [{ seam, start }] }
 * What a tab's model said about those cuts. The server cuts the same seams
 * again and applies the numbers, so nothing but a cut's place can change.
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
		return Response.json(await applyFileSeamAnswers(supabase, userId, { provider, fileId }, (Array.isArray(body.answers) ? body.answers : []) as SeamAnswer[]));
	} catch (err) {
		return fail(err, "Couldn't save the cuts");
	}
}
