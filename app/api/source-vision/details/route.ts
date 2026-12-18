import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { assertFileReachable } from "@/lib/media/search/reachable";
import { McpToolError } from "@/lib/mcp/types";
import { loadVisionOverview, loadVisionWindow } from "@/lib/source/vision/details";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 60;

/** Most seconds one window may ask for: the client pages in two-minute steps. */
const MAX_WINDOW_SEC = 900;

/**
 * GET /api/source-vision/details?provider=…&fileId=…[&sourceId=…][&from=…&to=…]
 *
 * What the vision index saved for one file, for the source previewer. Without
 * from and to: the overview (status, lanes, captions, labels, text). With them:
 * every row in that window, boxes included.
 *
 * 200 { overview } or { rows }; 400 without provider and fileId, or a bad
 * window; 401 signed out; 404 when the caller may not read the file, so a
 * guessed id confirms nothing.
 */
export async function GET(request: AppRequest) {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const params = request.nextUrl.searchParams;
	const provider = (params.get("provider") ?? "").trim();
	const fileId = (params.get("fileId") ?? "").trim();
	if (!provider || !fileId) {
		return Response.json({ error: "provider and fileId are required" }, { status: 400 });
	}
	const rawFrom = params.get("from");
	const rawTo = params.get("to");
	const wantsWindow = rawFrom != null || rawTo != null;
	const fromSec = Number(rawFrom);
	const toSec = Number(rawTo);
	if (
		wantsWindow &&
		(rawFrom == null ||
			rawTo == null ||
			!Number.isFinite(fromSec) ||
			!Number.isFinite(toSec) ||
			toSec < fromSec ||
			toSec - fromSec > MAX_WINDOW_SEC)
	) {
		return Response.json({ error: `from and to must be a window of at most ${MAX_WINDOW_SEC} seconds` }, { status: 400 });
	}
	const supabase = getServiceSupabase();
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
	const ref = { provider, fileId };
	try {
		if (wantsWindow) {
			const rows = await loadVisionWindow(supabase, userId, ref, { fromSec, toSec });
			return Response.json({ ok: true, rows });
		}
		const overview = await loadVisionOverview(supabase, userId, ref);
		return Response.json({ ok: true, overview });
	} catch (e) {
		console.warn("[source-vision/details] read failed", e);
		return Response.json({ ok: false, error: "details read failed" }, { status: 500 });
	}
}
