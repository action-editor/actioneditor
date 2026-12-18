import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { RunningJobError } from "@/lib/mcp/running-job";
import { socialMetaJobAction } from "@/lib/social/social-job-data";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/social-meta/job { jobId, action: "start" | "save", meta? }
 *
 * The reads and the save of a social-copy job that a browser machine runs (a
 * person's tab, or one of our machines' pages): "start" answers what to ask the
 * model, from the clip's queue row and its pipeline; "save" keeps the page's
 * answer in the clip's copy layers. The model is asked on the page; this route
 * never asks one. lib/mcp/running-job.ts checks the job.
 */
export async function POST(request: AppRequest) {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object") return Response.json({ error: "Nothing was sent." }, { status: 400 });
	try {
		return Response.json(await socialMetaJobAction(getServiceSupabase(), userId, body), { headers: { "Cache-Control": "no-store" } });
	} catch (err) {
		if (err instanceof RunningJobError) return Response.json({ error: err.message }, { status: err.status });
		const message = err instanceof Error ? err.message : "";
		if (message === "Queue item not found") return Response.json({ error: message }, { status: 404 });
		console.error("[social-meta/job] failed:", message || "unknown error");
		return Response.json({ error: "Couldn't read or save for this job." }, { status: 500 });
	}
}
