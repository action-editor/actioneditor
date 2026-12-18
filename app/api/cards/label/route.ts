import type { AppRequest } from "@/src/web/http";
import { acceptCardLabels, type PostedCardLabel, type PostedCardLink } from "@/lib/cards/store";
import { linkRequestUser } from "@/lib/clip/links/request";
import { McpToolError } from "@/lib/mcp/types";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 60;

/**
 * POST /api/cards/label { provider, fileId, labels, links }
 * What a browser tab's model read off a file's speech cards. Kept only for
 * cards the file has, and links only between two of them.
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
		const out = await acceptCardLabels(
			supabase,
			{ provider, fileId },
			(Array.isArray(body.labels) ? body.labels : []) as PostedCardLabel[],
			(Array.isArray(body.links) ? body.links : []) as PostedCardLink[],
		);
		return Response.json(out);
	} catch (err) {
		if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
		return Response.json({ error: err instanceof Error ? err.message : "Couldn't save the labels" }, { status: 500 });
	}
}
