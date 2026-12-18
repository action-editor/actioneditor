import type { AppRequest } from "@/src/web/http";
import { linkRequestUser, scopeFromParams } from "@/lib/clip/links/request";
import { scopeHubs } from "@/lib/clip/links/store";
import { noteId } from "@/lib/clip/links/types";
import { McpToolError } from "@/lib/mcp/types";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/clip-links/hubs?scope=account|pipeline
 * The topics the scope's clip ideas gather around, each with its strongest
 * moments: the ways in to a library of analysed video.
 */
export async function GET(request: AppRequest) {
	const userId = await linkRequestUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const params = request.nextUrl.searchParams;
	const picked = scopeFromParams((name) => params.get(name));
	if ("error" in picked) return Response.json({ error: picked.error }, { status: 400 });
	try {
		const out = await scopeHubs(getServiceSupabase(), userId, picked.scope, {
			max: Math.min(24, Number(params.get("limit")) || 12),
		});
		return Response.json({
			scope: picked.asked,
			files: out.files,
			analysed: out.analysed,
			truncated: out.truncated,
			hubs: out.hubs.map((h) => ({
				topic: h.topic,
				count: h.count,
				files: h.files,
				notes: h.notes.map((n) => ({
					id: noteId(n),
					provider: n.provider,
					fileId: n.fileId,
					t0: n.t0,
					t1: n.t1,
					title: n.title,
					text: n.text?.slice(0, 200),
					fileName: n.fileName,
				})),
			})),
		});
	} catch (err) {
		if (err instanceof McpToolError) return Response.json({ error: err.message }, { status: err.status });
		return Response.json({ error: err instanceof Error ? err.message : "Couldn't read the topics" }, { status: 500 });
	}
}
