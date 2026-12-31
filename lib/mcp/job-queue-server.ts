import type { SupabaseClient } from "@supabase/supabase-js";
import {
	argString,
	dependentJobIds,
	inferDependsOn,
	isBlockedByDependency,
	jobDependsOn,
	jobQueueItemFromRow,
	sortJobQueue,
	validateReorder,
	waitingOn,
	type JobQueueItem,
} from "./job-queue";
import { workflowTargetsOf } from "@/lib/fleet/machine-owner";
import { SALAD_TRANSCRIBE_TOOLS } from "@/lib/fleet/transcribe-replica";
import { isWorkflowMachineId, WORKFLOW_MACHINE_ARG, WORKFLOW_STAMP_TTL_MS } from "@/lib/fleet/workflow-stamp";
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

type StampedQuery<Q> = { in(column: string, values: readonly string[]): Q; is(column: string, value: null): Q };

/**
 * Narrow a query on mcp_jobs to the jobs the machine `here` ("" for a person's own tab) may be given, as far as
 * HighLevel workflow stamps go (lib/fleet/workflow-stamp.ts): a workflow machine's own, or for a tab and any other
 * machine those with no stamp. Asked for in the query, since a list of work reads a limited number of rows: many
 * waiting jobs it may not take would leave no room for its own.
 */
export function onlyWorkFor<Q extends StampedQuery<Q>>(rows: Q, here: string): Q {
	return isWorkflowMachineId(here)
		? rows.in(`args->${WORKFLOW_MACHINE_ARG}->>instance`, workflowTargetsOf(here))
		: rows.is(`args->>${WORKFLOW_MACHINE_ARG}`, null);
}

/**
 * The person's jobs that wait, run or are paused, a HighLevel workflow's among them. `onMachine` is for a page that
 * runs one of the rows, and leaves out the ones it may not take (onlyWorkFor).
 */
export async function loadLiveJobQueue(
	supabase: SupabaseClient,
	userId: string,
	onMachine?: string,
): Promise<{ items: JobQueueItem[]; rows: QueueRow[] }> {
	const live = supabase
		.from("mcp_jobs")
		.select(
			"id, tool, status, args, progress, queue_position, created_at, updated_at, started_at, claimed_by",
		)
		.eq("user_id", userId)
		.in("status", ["pending", "running", "paused"]);
	const { data, error } = await (onMachine === undefined ? live : onlyWorkFor(live, onMachine)).limit(100);
	if (error) throw new Error(error.message);
	const rows = (data ?? []) as QueueRow[];
	const items = sortJobQueue(rows.map((row) => jobQueueItemFromRow(row)));
	return { items, rows };
}

/** A job that reads a file's transcript: a transcription of that file goes before it (jobDependsOn). */
function readsTranscript(job: Pick<JobQueueItem, "id" | "tool" | "args">): boolean {
	return SALAD_TRANSCRIBE_TOOLS.some((tool) => jobDependsOn(job, { id: `${job.id}'s transcription`, tool, args: job.args }));
}

/** These file ids in lists that each fit into an address: the id of a link, a feed or a web page is its whole address. */
function listsForAddress(ids: string[], most = 3000): string[][] {
	const lists: string[][] = [];
	let room = 0;
	for (const id of ids) {
		const length = encodeURIComponent(id).length + 9;
		if (lists.length === 0 || length > room) {
			lists.push([]);
			room = most;
		}
		lists[lists.length - 1].push(id);
		room -= length;
	}
	return lists;
}

/**
 * Which of these waiting jobs a transcription of their file goes before, by id. A list of work has only the rows its
 * reader may take (onlyWorkFor), and a transcript is waited for whichever machine writes it, so the transcriptions are
 * read here, and only when a job that reads one is waiting. One made longer ago than a workflow's stamp is valid holds
 * nothing back: a step's can no longer be taken by any machine. When they cannot be read, every job that reads a
 * transcript is named, and the next look asks again.
 */
export async function waitingForTranscript(
	supabase: SupabaseClient,
	jobs: (Pick<JobQueueItem, "id" | "tool" | "args"> & { userId: string })[],
	now = Date.now(),
): Promise<Set<string>> {
	const readers = jobs.filter(readsTranscript);
	if (readers.length === 0) return new Set();
	const files = [...new Set(readers.flatMap((j) => argString(j.args, "fileId") ?? []))];
	const parts = await Promise.all(
		listsForAddress(files).map((ids) =>
			supabase
				.from("mcp_jobs")
				.select("id, user_id, tool, args, status, queue_position, created_at")
				.in("user_id", [...new Set(readers.map((j) => j.userId))])
				.in("status", ["pending", "running", "paused"])
				.in("tool", [...SALAD_TRANSCRIBE_TOOLS])
				.in("args->>fileId", ids)
				.gte("created_at", new Date(now - WORKFLOW_STAMP_TTL_MS).toISOString())
				.limit(1000),
		),
	);
	const failed = parts.find((part) => part.error);
	if (failed) {
		console.warn("[mcp] transcriptions not read; what reads one waits for the next look:", failed.error?.message);
		return new Set(readers.map((j) => j.id));
	}
	const rows = parts.flatMap((part) => part.data ?? []) as (QueueRow & { user_id: string })[];
	const waits = (job: (typeof readers)[number]) =>
		isBlockedByDependency(
			jobQueueItemFromRow({ id: job.id, tool: job.tool, status: "pending", args: job.args, queue_position: null, created_at: "" }),
			rows.filter((row) => row.user_id === job.userId).map((row) => jobQueueItemFromRow(row)),
		);
	return new Set(readers.filter(waits).map((j) => j.id));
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
