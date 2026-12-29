import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { type ApprovedRow, approvedPosts } from "@/lib/pipeline/approved-list";
import { resolvePipelineQueueActor, PipelineAccessError } from "@/lib/pipeline/access";
import { saidOfVideos } from "@/lib/pages/plan-answers";
import { readPostingSchedule } from "@/lib/posting/schedule";

/**
 * GET /api/pipeline-queue/approved?pipelineId=...
 *
 * A pipeline's posts that are approved and not out yet, for Publish → Approved: those waiting for a
 * time, with one still ahead, being sent, and those an account did not get (lib/pipeline/approved-list.ts),
 * what needs a person first. What went out is GET /api/pipeline-queue/posted.
 *
 * `role`: the caller's in this pipeline (viewers may read; only its owner can post now).
 * `hasPostingTimes`: whether approving a post here gives it a time by itself.
 */

const MAX_ITEMS = 200;

export async function GET(request: AppRequest) {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const pipelineId = request.nextUrl.searchParams.get("pipelineId");
	if (!pipelineId) return Response.json({ error: "pipelineId required" }, { status: 400 });

	const supabase = getServiceSupabase();
	let actor: Awaited<ReturnType<typeof resolvePipelineQueueActor>>;
	try {
		actor = await resolvePipelineQueueActor(supabase, pipelineId, userId, "viewer");
	} catch (e) {
		if (e instanceof PipelineAccessError) return Response.json({ error: e.message }, { status: e.status });
		throw e;
	}

	const now = new Date();
	const [{ data, error }, schedule] = await Promise.all([
		supabase
			.from("pipeline_queue")
			.select("*")
			.eq("user_id", actor.effectiveUserId)
			.eq("pipeline_id", pipelineId)
			// A post its service sent stays "scheduled" for good: only one an account refused is still of interest
			// after its time. A video that was not made is "failed" too, without an answer from any service.
			.or(
				[
					"status.in.(approved,posting)",
					`and(status.eq.scheduled,scheduled_for.gt.${now.toISOString()})`,
					"and(status.eq.scheduled,error.not.is.null)",
					"and(status.eq.failed,post_result.not.is.null)",
				].join(","),
			)
			.order("queue_position", { ascending: true, nullsFirst: false })
			.order("created_at", { ascending: true })
			.limit(MAX_ITEMS),
		readPostingSchedule(supabase, actor.effectiveUserId, pipelineId).catch(() => null),
	]);
	if (error) return Response.json({ error: error.message }, { status: 500 });

	const rows = approvedPosts((data ?? []) as Array<ApprovedRow & { id: string }>, now.getTime()).map(({ row }) => row);
	const said = rows.length > 0 ? await saidOfVideos(supabase, [pipelineId]) : new Map();
	return Response.json({
		items: rows.map((row) => (said.has(row.id) ? { ...row, plan_answer: said.get(row.id) } : row)),
		role: actor.role,
		hasPostingTimes: Boolean(schedule),
	});
}
