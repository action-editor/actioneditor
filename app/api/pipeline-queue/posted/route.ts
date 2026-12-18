import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { resolvePipelineQueueActor, PipelineAccessError } from "@/lib/pipeline/access";

/**
 * GET /api/pipeline-queue/posted?pipelineId=...
 * (the caller's own clips, or the owner's for a pipeline shared with them; an
 * `experienceId` a stale client still sends is ignored)
 *
 * Returns past/posted clips (status 'posted', or 'scheduled' with a past
 * scheduled_for since GHL fires scheduled posts natively), with their
 * post-engagement metrics, for Publish → Past posts. With a pipelineId it is that pipeline's whole history; without one, a
 * rolling 60-day window. Capped, most-recent first.
 */

const WINDOW_DAYS = 60;
const MAX_ITEMS = 100;

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { searchParams } = request.nextUrl;
	const pipelineId = searchParams.get("pipelineId");

	const supabase = getServiceSupabase();

	let effectiveUserId = userId;
	if (pipelineId) {
		try {
			const actor = await resolvePipelineQueueActor(supabase, pipelineId, userId, "viewer");
			effectiveUserId = actor.effectiveUserId;
		} catch (e) {
			if (e instanceof PipelineAccessError) {
				return Response.json({ error: e.message }, { status: e.status });
			}
			throw e;
		}
	}

	const nowIso = new Date().toISOString();
	const windowStart = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();

	let query = supabase
		.from("pipeline_queue")
		.select("*")
		.eq("user_id", effectiveUserId)
		.or(`status.eq.posted,and(status.eq.scheduled,scheduled_for.lt.${nowIso})`)
		.order("scheduled_for", { ascending: false, nullsFirst: false })
		.order("updated_at", { ascending: false })
		.limit(MAX_ITEMS);
	// One pipeline's posts are few enough to show them all; across every
	// pipeline only the recent ones.
	query = pipelineId ? query.eq("pipeline_id", pipelineId) : query.gte("updated_at", windowStart);

	const { data: rows, error } = await query;
	if (error) return Response.json({ error: error.message }, { status: 500 });

	return Response.json({ items: rows ?? [] });
}
