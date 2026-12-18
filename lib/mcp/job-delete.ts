import type { SupabaseClient } from "@supabase/supabase-js";
import { cancelOwnedMcpJob } from "@/lib/mcp/job-cancel";
import {
	cascadeDeleteIds,
	isLiveJobStatus,
	jobQueueItemFromRow,
	type JobQueueItem,
} from "@/lib/mcp/job-queue";

type LiveRow = {
	id: string;
	tool: string;
	status: string;
	args: Record<string, unknown> | null;
	queue_position: number | null;
	created_at: string;
};

async function loadLiveQueue(
	supabase: SupabaseClient,
	userId: string,
): Promise<JobQueueItem[]> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select("id, tool, status, args, queue_position, created_at")
		.eq("user_id", userId)
		.in("status", ["pending", "running", "paused"]);
	if (error) throw new Error(error.message);
	return (data ?? []).map((row) =>
		jobQueueItemFromRow(row as LiveRow),
	);
}

export async function deleteOwnedMcpJobs(
	supabase: SupabaseClient,
	opts: { userId: string; jobId: string; cascade: boolean },
): Promise<{ ok: true; jobIds: string[]; count: number } | null> {
	const siblings = await loadLiveQueue(supabase, opts.userId);
	const target = siblings.find((j) => j.id === opts.jobId);
	if (!target || !isLiveJobStatus(target.status)) return null;
	const ids = opts.cascade
		? cascadeDeleteIds(target, siblings)
		: [target.id];
	const jobIds: string[] = [];
	for (const jobId of ids) {
		const res = await cancelOwnedMcpJob(supabase, {
			userId: opts.userId,
			jobId,
		});
		if (res) jobIds.push(res.jobId);
	}
	if (jobIds.length === 0) return null;
	return { ok: true, jobIds, count: jobIds.length };
}
