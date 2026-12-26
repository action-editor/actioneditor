import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { listSharedPipelines } from "@/lib/pipeline/access";
import { normalizePipelineAgent } from "@/lib/pipeline/agent/settings";
import { pausedWakeKinds, projectUpcomingWakes } from "@/lib/pipeline/agent/upcoming-wakes";
import { listScheduledCalls } from "@/lib/mcp/scheduled-calls-edit";
import { readPostingSchedule } from "@/lib/posting/schedule";

/**
 * GET /api/upcoming?days=7
 *
 * What will run, for the bottom bar's Upcoming list:
 * the caller's scheduled posts and
 * the Auto generation / Auto post wakes projected from their pipelines'
 * settings, through the next `days` days (1–14). A post a few minutes past
 * its time that has not gone out yet is still listed. Pipelines shared with
 * the caller are included; each row carries the caller's `role` there
 * (owner, editor, viewer) so the list offers only what that role may do.
 * `calls` are the caller's Run later tool calls (lib/mcp/scheduled-calls.ts);
 * `waiting` are approved posts with no time yet, in queue order (a paused
 * post carries `social_meta.paused`, lib/pipeline/queue-pause.ts);
 * `pausedAuto` names each pipeline's Auto generation or Auto post that is
 * paused (POST /api/upcoming/pause), whose wakes are therefore not listed.
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

const OVERDUE_GRACE_MS = 15 * 60_000;

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const daysRaw = Number.parseInt(request.nextUrl.searchParams.get("days") || "7", 10);
	const days = Math.min(14, Math.max(1, Number.isFinite(daysRaw) ? daysRaw : 7));
	const now = new Date();
	const until = new Date(now.getTime() + days * 24 * 60 * 60_000);
	const supabase = getServiceSupabase();

	const shared = await listSharedPipelines(supabase, userId).catch(() => []);
	const roleById = new Map<string, "owner" | "editor" | "viewer">();
	for (const p of shared) roleById.set(p.id, p.role === "editor" ? "editor" : "viewer");
	const sharedIds = shared.map((p) => p.id);

	const since = new Date(now.getTime() - OVERDUE_GRACE_MS).toISOString();
	const postsQuery = (scope: { userId?: string; pipelineIds?: string[] }) => {
		let q = supabase
			.from("pipeline_queue")
			.select("*")
			.in("status", ["scheduled", "posting"])
			.gte("scheduled_for", since)
			.lte("scheduled_for", until.toISOString())
			.order("scheduled_for", { ascending: true })
			.limit(200);
		if (scope.userId) q = q.eq("user_id", scope.userId);
		if (scope.pipelineIds) q = q.in("pipeline_id", scope.pipelineIds);
		return q;
	};

	const [ownPostsRes, sharedPostsRes, ownPipelinesRes, sharedPipelinesRes] = await Promise.all([
		postsQuery({ userId }),
		sharedIds.length ? postsQuery({ pipelineIds: sharedIds }) : Promise.resolve({ data: [], error: null }),
		supabase.from("pipeline_configs").select("id, name, generation_settings").eq("user_id", userId),
		sharedIds.length
			? supabase.from("pipeline_configs").select("id, name, generation_settings").in("id", sharedIds)
			: Promise.resolve({ data: [], error: null }),
	]);
	const failed = [ownPostsRes, sharedPostsRes, ownPipelinesRes, sharedPipelinesRes].find((r) => r.error);
	if (failed?.error) return Response.json({ error: failed.error.message }, { status: 500 });
	const pipelineRows = [...(ownPipelinesRes.data ?? []), ...(sharedPipelinesRes.data ?? [])];
	const postRows = new Map<string, Record<string, unknown>>();
	for (const row of [...(ownPostsRes.data ?? []), ...(sharedPostsRes.data ?? [])]) {
		postRows.set(row.id as string, row);
	}

	const pipelineNames = new Map<string, string>();
	const wakes: Array<{
		pipelineId: string;
		pipelineName: string;
		kind: "generate" | "post";
		reason: string;
		at: string;
		skipped: boolean;
		role: "owner" | "editor" | "viewer";
	}> = [];
	const pausedAuto: Array<{
		pipelineId: string;
		pipelineName: string;
		kind: "generate" | "post";
		role: "owner" | "editor" | "viewer";
	}> = [];
	for (const row of pipelineRows) {
		const id = row.id as string;
		const name = (row.name as string | null) || "Pipeline";
		pipelineNames.set(id, name);
		const gen = (row.generation_settings ?? {}) as { agent?: unknown };
		const agent = normalizePipelineAgent(gen.agent);
		for (const w of projectUpcomingWakes(agent, now, days)) {
			wakes.push({ pipelineId: id, pipelineName: name, role: roleById.get(id) ?? "owner", ...w });
		}
		for (const kind of pausedWakeKinds(agent)) {
			pausedAuto.push({ pipelineId: id, pipelineName: name, kind, role: roleById.get(id) ?? "owner" });
		}
	}

	const posts = [...postRows.values()]
		.sort((a, b) => String(a.scheduled_for).localeCompare(String(b.scheduled_for)))
		.map((row) => {
			const pid = (row.pipeline_id as string | null) ?? null;
			const role: "owner" | "editor" | "viewer" =
				row.user_id === userId ? "owner" : ((pid ? roleById.get(pid) : undefined) ?? "viewer");
			return { ...row, pipelineName: pid ? (pipelineNames.get(pid) ?? null) : null, role };
		});

	// Approved posts with no time yet, in queue order (they were "Up Next in
	// Queue" in the Schedule panel). hasPostingTimes says whether "Fit into
	// posting times" can place them (/api/pipeline-queue/reorder).
	const waitingQuery = (scope: { userId?: string; pipelineIds?: string[] }) => {
		let q = supabase
			.from("pipeline_queue")
			.select("*")
			.eq("status", "approved")
			.is("scheduled_for", null)
			.order("queue_position", { ascending: true, nullsFirst: false })
			.order("created_at", { ascending: true })
			.limit(100);
		if (scope.userId) q = q.eq("user_id", scope.userId);
		if (scope.pipelineIds) q = q.in("pipeline_id", scope.pipelineIds);
		return q;
	};
	const [ownWaiting, sharedWaiting] = await Promise.all([
		waitingQuery({ userId }),
		sharedIds.length ? waitingQuery({ pipelineIds: sharedIds }) : Promise.resolve({ data: [], error: null }),
	]);
	const waitingRows = new Map<string, Record<string, unknown>>();
	for (const row of [...(ownWaiting.data ?? []), ...(sharedWaiting.data ?? [])]) waitingRows.set(row.id as string, row);
	const ownerById = new Map<string, string>(shared.map((p) => [p.id, p.owner_id]));
	const timesById = new Map<string, boolean>();
	for (const pid of new Set([...waitingRows.values()].map((r) => r.pipeline_id as string | null).filter((v): v is string => Boolean(v)))) {
		const schedule = await readPostingSchedule(supabase, ownerById.get(pid) ?? userId, pid).catch(() => null);
		timesById.set(pid, Boolean(schedule?.time_slots?.length));
	}
	const waiting = [...waitingRows.values()].map((row) => {
		const pid = (row.pipeline_id as string | null) ?? null;
		const role: "owner" | "editor" | "viewer" =
			row.user_id === userId ? "owner" : ((pid ? roleById.get(pid) : undefined) ?? "viewer");
		return {
			...row,
			pipelineName: pid ? (pipelineNames.get(pid) ?? null) : null,
			role,
			hasPostingTimes: pid ? (timesById.get(pid) ?? false) : false,
		};
	});

	// Run later calls: the caller's own, waiting, plus the last day's results so a failure is seen.
	const calls = await listScheduledCalls(supabase, userId, { until, includeRecent: true }).catch(() => []);

	// A posting time that already holds a post is listed as that post, not again as a free time.
	const filled = new Set(
		posts.map((p) => {
			const row = p as { pipeline_id?: string | null; scheduled_for?: string | null };
			return `${row.pipeline_id}:${Date.parse(row.scheduled_for ?? "")}`;
		}),
	);
	const openWakes = wakes.filter((w) => w.kind !== "post" || !filled.has(`${w.pipelineId}:${Date.parse(w.at)}`));

	return Response.json({ now: now.toISOString(), days, posts, wakes: openWakes, calls, waiting, pausedAuto });
}
