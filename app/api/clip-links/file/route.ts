import type { AppRequest } from "@/src/web/http";
import { linkRequestUser, scopeFromParams } from "@/lib/clip/links/request";
import { fileLinksInScope } from "@/lib/clip/links/store";
import { McpToolError } from "@/lib/mcp/types";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/clip-links/file?provider=&fileId=&scope=account|pipeline
 * Every saved link of one file whose other end is in the scope. What a
 * planner follows when it joins moments: the answer a question leads to, the
 * proof of a claim, the moments that say the same thing.
 */
export async function GET(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const params = request.nextUrl.searchParams;
	const provider = (params.get("provider") ?? "").trim();
	const fileId = (params.get("fileId") ?? "").trim();
	if (!provider || !fileId) return Response.json({ error: "provider and fileId are required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		await assertFileReachable(supabase, userId, { provider, fileId, sourceId: params.get("sourceId")?.trim() || undefined });
		const picked = scopeFromParams((name) => params.get(name));
		if ("error" in picked) return Response.json({ error: picked.error }, { status: 400 });
		const links = await fileLinksInScope(supabase, userId, { provider, fileId }, picked.scope);
		return Response.json({ scope: picked.asked, links });
	} catch (err) {
		if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
		return Response.json({ error: err instanceof Error ? err.message : "Couldn't read the links" }, { status: 500 });
	}
}
