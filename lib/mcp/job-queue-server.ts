import type { SupabaseClient } from "@supabase/supabase-js";
import {
	dependentJobIds,
	inferDependsOn,
	jobQueueItemFromRow,
	sortJobQueue,
	validateReorder,
	waitingOn,
	type JobQueueItem,
} from "./job-queue";
import { isJobStage } from "@/lib/mcp/job-progress";
import { checkInRunner, claimedByMachine, jobStaleAfterMs, MACHINE_CHECKIN_MS } from "@/lib/mcp/job-staleness";

/**
 * A running job's check-ins, for "Last check-in 8 s ago": who checks in, how
 * often they should (null: no fixed beat, a page or an older desktop app),
 * and after how long without one the job is called stalled.
 */
export function checkInFor(row: Pick<QueueRow, "status" | "tool" | "args" | "progress" | "claimed_by">): {
	runner: "machine" | "desktop" | "browser";
	everyMs: number | null;
	staleAfterMs: number;
} | null {
	if (row.status !== "running") return null;
	const runner = checkInRunner(row.claimed_by);
	if (!runner) return null;
	return {
		runner,
		everyMs: claimedByMachine(row.claimed_by, row.progress) ? MACHINE_CHECKIN_MS : null,
		staleAfterMs: jobStaleAfterMs(row.tool, row.args, row.progress, row.claimed_by ?? null),
	};
}
import { queueMachineWait } from "@/lib/fleet/lane-liveness";

export type QueueRow = {
	id: string;
	tool: string;
	status: string;
	args: Record<string, unknown> | null;
	progress: unknown;
	queue_position: number | null;
	created_at: string;
	updated_at: string;
	started_at: string | null;
	claimed_by?: string | null;
};

export async function loadLiveJobQueue(
	supabase: SupabaseClient,
	userId: string,
): Promise<{ items: JobQueueItem[]; rows: QueueRow[] }> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select(
			"id, tool, status, args, progress, queue_position, created_at, updated_at, started_at, claimed_by",
		)
		.eq("user_id", userId)
		.in("status", ["pending", "running", "paused"])
		.limit(100);
	if (error) throw new Error(error.message);
	const rows = (data ?? []) as QueueRow[];
	const items = sortJobQueue(rows.map((row) => jobQueueItemFromRow(row)));
	return { items, rows };
}

export function decorateQueueJob(item: JobQueueItem, siblings: JobQueueItem[], row: QueueRow) {
	const progress =
		row.progress && typeof row.progress === "object" && !Array.isArray(row.progress)
			? (row.progress as Record<string, unknown>)
			: null;
	const wait = waitingOn(item, siblings);
	// JOB_EXPIRY_V2: with no job ahead of it, the kind of machine it waits for.
	const machine = wait ? null : queueMachineWait(item, siblings);
	const pct =
		typeof progress?.progress === "number" && Number.isFinite(progress.progress)
			? progress.progress
			: null;
	return {
		jobId: item.id,
		tool: item.tool,
		status: item.status,
		queuePosition: item.queuePosition,
		dependsOnJobId: inferDependsOn(item, siblings),
		dependentJobIds: dependentJobIds(item, siblings),
		waitingOnJobId: wait?.jobId ?? null,
		waitingOnLabel: wait?.label ?? machine ?? null,
		progress: pct,
		message: typeof progress?.message === "string" ? progress.message : null,
		phase: typeof progress?.phase === "string" ? progress.phase : null,
		stage: isJobStage(progress?.stage) ? progress.stage : null,
		source: typeof progress?.source === "string" ? progress.source : null,
		value:
			typeof progress?.value === "number" && Number.isFinite(progress.value)
				? progress.value
				: null,
		max:
			typeof progress?.max === "number" && Number.isFinite(progress.max)
				? progress.max
				: null,
		chunksDone:
			typeof progress?.chunksDone === "number" && Number.isFinite(progress.chunksDone)
				? progress.chunksDone
				: null,
		chunksTotal:
			typeof progress?.chunksTotal === "number" && Number.isFinite(progress.chunksTotal)
				? progress.chunksTotal
				: null,
		createdAt: row.created_at,
		startedAt: row.started_at,
		updatedAt: row.updated_at,
		checkIn: checkInFor(row),
	};
}

export async function reorderOwnedJobs(
	supabase: SupabaseClient,
	opts: { userId: string; orderedIds: string[] },
): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
	const { items } = await loadLiveJobQueue(supabase, opts.userId);
	const check = validateReorder(opts.orderedIds, items);
	if (!check.ok) return { ok: false, error: check.error, status: 409 };
	const now = new Date().toISOString();
	for (let i = 0; i < opts.orderedIds.length; i++) {
		const id = opts.orderedIds[i];
		if (!id) continue;
		const { error } = await supabase
			.from("mcp_jobs")
			.update({ queue_position: i, updated_at: now })
			.eq("id", id)
			.eq("user_id", opts.userId)
			.in("status", ["pending", "paused"]);
		if (error) return { ok: false, error: error.message, status: 500 };
	}
	return { ok: true };
}
