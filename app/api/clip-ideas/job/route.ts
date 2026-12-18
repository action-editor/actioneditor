import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { ClipIdeasJobError, clipIdeasJobAction } from "@/lib/clip/ideas-job-data";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/clip-ideas/job { jobId, action, ... }
 *
 * The reads and saves of a clip-ideas run that a browser machine (a person's
 * tab, or one of our machines' pages) runs: "start" (the file, the pipeline's
 * settings, the vision signals), "timeline" (a scene timeline's frames),
 * "save-frames" and "save" (the ideas). The page asks its own model; no prompt
 * is built here. lib/clip/ideas-job-data.ts checks the job and keeps every
 * call to its own file.
 */
export async function POST(request: AppRequest) {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object") return Response.json({ error: "Nothing was sent." }, { status: 400 });
	try {
		return Response.json(await clipIdeasJobAction(getServiceSupabase(), userId, body), { headers: { "Cache-Control": "no-store" } });
	} catch (err) {
		if (err instanceof ClipIdeasJobError) return Response.json({ error: err.message }, { status: err.status });
		console.error("[clip-ideas/job] failed:", err instanceof Error ? err.message : "unknown error");
		return Response.json({ error: "Couldn't read or save for this job." }, { status: 500 });
	}
}
