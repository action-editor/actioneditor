import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { McpToolError } from "@/lib/mcp/types";
import { loadTextRegions } from "@/lib/source/vision/text-regions";
import { getServiceSupabase } from "@/lib/supabase/service";

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function optSec(raw: string | null): number | undefined {
	if (raw == null || raw === "") return undefined;
	const n = Number(raw);
	return Number.isFinite(n) ? n : undefined;
}

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const params = request.nextUrl.searchParams;
	const provider = (params.get("provider") ?? "").trim();
	const fileId = (params.get("fileId") ?? "").trim();
	if (!provider || !fileId) {
		return Response.json({ error: "provider and fileId are required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	// The index is the file's, whoever made it: read it only for a file the
	// caller may read. 404, not 403, so a guessed id confirms nothing.
	try {
		await assertFileReachable(supabase, userId, {
			provider,
			fileId,
			sourceId: params.get("sourceId")?.trim() || undefined,
		});
	} catch (err) {
		if (err instanceof McpToolError) {
			return Response.json({ error: err.message }, { status: err.status });
		}
		throw err;
	}
	const out = await loadTextRegions(supabase, {
		userId,
		provider,
		fileId,
		fromSec: optSec(params.get("from")),
		toSec: optSec(params.get("to")),
		query: params.get("q") ?? undefined,
	});
	return Response.json(out);
}
