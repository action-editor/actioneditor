import type { AppRequest } from "@/src/web/http";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { getInternalUser } from "@/lib/rss/http";
import { cloudFileExportSection, isCloudExportSection } from "@/lib/source/export/cloud-file";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/media/export?provider=&fileId=&sourceId=&section=&offset=
 *
 * One section of what is saved about a cloud source file, for "Export data"
 * (lib/source/export/cloud-file.ts lists the sections). The browser asks for
 * each and builds the zip. Any file the caller can reach: their own, one
 * shared with them. A file they cannot reach is "not found".
 */

export const maxDuration = 60;

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const q = request.nextUrl.searchParams;
	const provider = (q.get("provider") ?? "").trim();
	const fileId = (q.get("fileId") ?? "").trim();
	const sourceId = (q.get("sourceId") ?? "").trim() || undefined;
	const section = (q.get("section") ?? "").trim();
	if (!provider || !fileId) return Response.json({ error: "provider and fileId are required" }, { status: 400 });
	if (!isCloudExportSection(section)) return Response.json({ error: "Unknown section" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		await assertFileReachable(supabase, userId, { provider, fileId, sourceId });
	} catch {
		return Response.json({ error: "File not found" }, { status: 404 });
	}
	try {
		const answer = await cloudFileExportSection(supabase, userId, { provider, fileId, sourceId }, section, Number(q.get("offset") ?? 0));
		return Response.json(answer, { headers: { "Cache-Control": "private, no-store" } });
	} catch (e) {
		console.error("[media/export]", section, e instanceof Error ? e.message : e);
		return Response.json({ error: "That part of the file's data could not be read." }, { status: 500 });
	}
}
