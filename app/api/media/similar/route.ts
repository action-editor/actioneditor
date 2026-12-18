import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { McpToolError } from "@/lib/mcp/types";
import { findSimilar } from "@/lib/media/search/similar";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/media/similar?provider=&fileId=[&sourceId=][&tSec=][&visual=1]
 *
 * The other files, and the moments in them, that are like one file, or like
 * one moment of it when `tSec` (seconds on its clock) is given: the same
 * people, the same objects and tagged entities, captions in the same words,
 * and with `visual=1` the nearest sentence-window vectors (no job; the file's
 * own vectors are stored). lib/media/search/similar does the work over the
 * caller's reachable set, so a match in a file they cannot open never comes
 * back.
 *
 * Same auth as /api/media/search: the signed session cookie. A file the
 * caller cannot reach is a 404, never a 403, so an id's existence is not
 * confirmed.
 *
 * Response shape: MediaSearchOutput { results, moments, truncated?, moreMatches?, visual? }
 */
export async function GET(request: AppRequest) {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const params = request.nextUrl.searchParams;
	const provider = (params.get("provider") || "").trim();
	const fileId = (params.get("fileId") || "").trim();
	if (!provider || !fileId) {
		return Response.json(
			{ error: "provider and fileId are required" },
			{ status: 400 },
		);
	}
	const sourceId = (params.get("sourceId") || "").trim();
	const tRaw = (params.get("tSec") || "").trim();
	const tSec = tRaw ? Number(tRaw) : Number.NaN;
	const visual = params.get("visual") === "1" || params.get("visual") === "true";

	try {
		const out = await findSimilar(getServiceSupabase(), userId, {
			provider,
			fileId,
			sourceId: sourceId || undefined,
			tSec: Number.isFinite(tSec) ? tSec : null,
			visual,
		});
		return Response.json(out);
	} catch (err) {
		// The lookup's own refusals (404 for a file out of reach) pass through;
		// anything else is ours, and its message stays in the log.
		if (err instanceof McpToolError && err.status < 500) {
			return Response.json({ error: err.message }, { status: err.status });
		}
		console.warn("[media-similar] failed:", err);
		return Response.json(
			{ error: "Could not look for similar files" },
			{ status: 500 },
		);
	}
}
