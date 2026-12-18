import type { AppRequest } from "@/src/web/http";
import { linkRequestUser, scopeFromParams } from "@/lib/clip/links/request";
import { relatedNotes } from "@/lib/clip/links/store";
import { McpToolError } from "@/lib/mcp/types";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/clip-links/related?provider=&fileId=&t0=&t1=&scope=account|pipeline
 * What relates to one moment, among the files of the scope the signed-in user
 * can reach. `pipelineId` is needed for the pipeline scope.
 */
export async function GET(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const params = request.nextUrl.searchParams;
	const provider = (params.get("provider") ?? "").trim();
	const fileId = (params.get("fileId") ?? "").trim();
	const t0 = Number(params.get("t0"));
	const t1 = Number(params.get("t1"));
	if (!provider || !fileId || !Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) {
		return Response.json({ error: "provider, fileId, t0 and t1 are required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();

	let fileName: string | undefined;
	try {
		const key = await assertFileReachable(supabase, userId, {
			provider,
			fileId,
			sourceId: params.get("sourceId")?.trim() || undefined,
		});
		fileName = key.name;
	} catch (err) {
		if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
		throw err;
	}

	const picked = scopeFromParams((name) => params.get(name));
	if ("error" in picked) return Response.json({ error: picked.error }, { status: 400 });
	const scope = picked.scope;

	try {
		const out = await relatedNotes(
			supabase,
			userId,
			{ provider, fileId, t0, t1, fileName },
			scope,
			{ limit: Number(params.get("limit")) || 12 },
		);
		return Response.json({ scope: picked.asked, ...out });
	} catch (err) {
		if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
		return Response.json({ error: err instanceof Error ? err.message : "Related search failed" }, { status: 500 });
	}
}
