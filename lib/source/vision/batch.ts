/**
 * Per-file vision jobs (VISION_PER_FILE_JOBS). A press on several files queues
 * one mcp_jobs row per file per pass (lib/source/vision/enqueue.ts), and every
 * row of a pass carries the same `__batchId` ("<tool>:<uuid>", one uuid per
 * press, shared by its passes) and `__batchSize` (how many files the pass
 * had). What a pass did once for all its files, the character rematch and the
 * pipeline link (lib/source/vision/persist.ts finishVisionBatch), waits for
 * the batch's last row. Rows are found by `args->>__batchId`, the expression
 * idx_mcp_jobs_batch indexes.
 *
 * Light on purpose: lib/mcp/tools/jobs.ts imports it for mcp_job_list.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

/** Statuses in which a row still holds its file. */
const LIVE_STATUSES = ["pending", "running", "paused"] as const;

/** The PostgREST filter idx_mcp_jobs_batch serves. */
const BATCH_FILTER = "args->>__batchId";

/** Rows per page when reading a batch's files. */
const PAGE = 1000;
const MAX_PAGES = 50;

/** Distinct batches mcp_job_list reads progress for in one call. */
const PROGRESS_LOOKUPS = 8;

/** The order an entry lists its passes in. */
const PASS_ORDER = ["source_index_vision", "source_index_segments", "source_index_moments", "source_index_speakers"];

type FlagEnv = Record<string, string | undefined>;

function flagOn(raw: string | undefined): boolean {
	const value = String(raw ?? "").trim().toLowerCase();
	return value === "1" || value === "true";
}

/**
 * Per-file rows: VISION_PER_FILE_JOBS=1, and only beside JOB_EXPIRY_V2=1. Under
 * the old rule a pending row unclaimed for an hour is failed and queued again,
 * and a file waiting its turn behind its siblings would be, over and over.
 */
export function visionPerFileJobsEnabled(env: FlagEnv = process.env): boolean {
	if (!flagOn(env.VISION_PER_FILE_JOBS)) return false;
	if (flagOn(env.JOB_EXPIRY_V2)) return true;
	console.warn("[source-vision] VISION_PER_FILE_JOBS is on without JOB_EXPIRY_V2; queuing one job per pass");
	return false;
}

export type VisionBatch = { id: string; size: number };

/** The batch a job's args name, or null for a job made the old way. */
export function visionBatchOf(args: unknown): VisionBatch | null {
	const a = args as { __batchId?: unknown; __batchSize?: unknown } | null | undefined;
	const id = typeof a?.__batchId === "string" ? a.__batchId.trim() : "";
	if (!id) return null;
	const size = Number(a?.__batchSize);
	return { id, size: Number.isFinite(size) && size > 0 ? Math.floor(size) : 0 };
}

/** One pass's batch id within a press. */
export function visionBatchId(tool: string, press: string): string {
	return `${tool}:${press}`;
}

/** The press a batch belongs to: the uuid after the pass's tool. */
export function visionBatchPress(batchId: string): string {
	const at = batchId.indexOf(":");
	return at >= 0 ? batchId.slice(at + 1) : batchId;
}

async function countBatchRows(
	supabase: SupabaseClient,
	batchId: string,
	statuses: readonly string[],
): Promise<number | null> {
	const { count, error } = await supabase
		.from("mcp_jobs")
		.select("id", { count: "exact", head: true })
		.eq(BATCH_FILTER, batchId)
		.in("status", [...statuses]);
	if (error) return null;
	return typeof count === "number" ? count : 0;
}

/**
 * Every row of the job's batch has ended (done or error), the job's own row
 * included: both job routes write a job's end before its side effects run, so
 * of two siblings ending together at least one reads none left. A job with no
 * batch is its own batch of one, so true; false while a sibling is live or
 * when the count could not be read.
 */
export async function isLastInBatch(supabase: SupabaseClient, args: unknown): Promise<boolean> {
	const batch = visionBatchOf(args);
	if (!batch) return true;
	return (await countBatchRows(supabase, batch.id, LIVE_STATUSES)) === 0;
}

export type BatchProgress = {
	batchId: string;
	/** Files the pass was queued for (more when a retry joined). */
	size: number;
	done: number;
	live: number;
	/** Files whose row ended in error with no retry left in the batch. */
	failed: number;
};

/** How far the job's batch has got ("12 of 43 done"), or null with no batch or no answer. */
export async function batchProgress(supabase: SupabaseClient, args: unknown): Promise<BatchProgress | null> {
	const batch = visionBatchOf(args);
	if (!batch) return null;
	const [done, live] = await Promise.all([
		countBatchRows(supabase, batch.id, ["done"]),
		countBatchRows(supabase, batch.id, LIVE_STATUSES),
	]);
	if (done === null || live === null) return null;
	const size = Math.max(batch.size, done + live);
	return { batchId: batch.id, size, done, live, failed: Math.max(0, size - done - live) };
}

export type BatchTurn = "run" | "wait" | "taken";

function record(v: unknown): Record<string, unknown> {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * Whether this job runs its batch's last step. "wait": a sibling is still
 * live and will. Of the jobs that end with none left, one gets "run" and the
 * others "taken": each writes `batchFinish` into the progress of the batch's
 * first row only where it is not yet this mark, and only one such write
 * lands. The mark is the batch's row count and newest row, so a retry that
 * joins the batch later runs the step again. A read or write that fails says
 * "run": a second run rewrites the same rows, a missed one leaves the batch
 * unlinked.
 */
export async function claimBatchFinish(supabase: SupabaseClient, args: unknown): Promise<BatchTurn> {
	const batch = visionBatchOf(args);
	if (!batch) return "run";
	const live = await countBatchRows(supabase, batch.id, LIVE_STATUSES);
	if (live === null) {
		console.warn(`[source-vision] batch ${batch.id}: live siblings unread; running its last step`);
		return "run";
	}
	if (live > 0) return "wait";
	const head = await supabase
		.from("mcp_jobs")
		.select("id, progress", { count: "exact" })
		.eq(BATCH_FILTER, batch.id)
		.order("created_at", { ascending: true })
		.order("id", { ascending: true })
		.limit(1);
	const newest = await supabase
		.from("mcp_jobs")
		.select("id")
		.eq(BATCH_FILTER, batch.id)
		.order("created_at", { ascending: false })
		.order("id", { ascending: false })
		.limit(1);
	const first = (head.data ?? [])[0] as { id?: unknown; progress?: unknown } | undefined;
	const last = (newest.data ?? [])[0] as { id?: unknown } | undefined;
	if (head.error || newest.error || typeof first?.id !== "string" || typeof last?.id !== "string") return "run";
	const mark = `n${head.count ?? 0}_${last.id}`;
	const progress = record(first.progress);
	if (progress.batchFinish === mark) return "taken";
	const claimed = await supabase
		.from("mcp_jobs")
		.update({ progress: { ...progress, batchFinish: mark } })
		.eq("id", first.id)
		.or(`progress->>batchFinish.is.null,progress->>batchFinish.neq."${mark}"`)
		.select("id")
		.maybeSingle();
	if (claimed.error || claimed.data) return "run";
	const { data: again, error } = await supabase.from("mcp_jobs").select("progress").eq("id", first.id).maybeSingle();
	if (error) return "run";
	return record((again as { progress?: unknown } | null)?.progress).batchFinish === mark ? "taken" : "run";
}

/** `{ provider, fileId }` (and name) of each file a job's args name. */
export function batchArgsFiles(args: unknown): Array<{ provider: string; fileId: string; name?: string }> {
	const files = (args as { files?: unknown } | null)?.files;
	if (!Array.isArray(files)) return [];
	return files.flatMap((f) => {
		const ref = f as { provider?: unknown; fileId?: unknown; name?: unknown } | null;
		if (typeof ref?.provider !== "string" || typeof ref?.fileId !== "string") return [];
		return [{ provider: ref.provider, fileId: ref.fileId, ...(typeof ref.name === "string" && ref.name ? { name: ref.name } : {}) }];
	});
}

/** The files of a batch's rows that ended done, each once. */
export async function batchDoneJobFiles(
	supabase: SupabaseClient,
	batchId: string,
): Promise<Array<{ provider: string; fileId: string }>> {
	const out = new Map<string, { provider: string; fileId: string }>();
	let after: string | null = null;
	for (let page = 0; page < MAX_PAGES; page++) {
		let query = supabase
			.from("mcp_jobs")
			.select("id, args")
			.eq(BATCH_FILTER, batchId)
			.eq("status", "done")
			.order("id", { ascending: true })
			.limit(PAGE);
		if (after) query = query.gt("id", after);
		const { data, error } = await query;
		if (error) throw new Error(error.message);
		const rows = (data ?? []) as Array<{ id?: unknown; args?: unknown }>;
		for (const row of rows) {
			for (const f of batchArgsFiles(row.args)) {
				out.set(`${f.provider}::${f.fileId}`, { provider: f.provider, fileId: f.fileId });
			}
		}
		if (rows.length < PAGE) break;
		after = String(rows[rows.length - 1]?.id ?? "");
		if (!after) break;
	}
	return [...out.values()];
}

/** An mcp_job_list entry. */
export type ListedJob = Record<string, unknown> & {
	jobId: string;
	tool: string;
	status: string;
	createdAt: string;
	updatedAt: string;
};

/** Busiest first: an entry takes the first of these any of its passes holds. */
const STATUS_RANK = ["running", "pending", "paused", "error", "done"];

function passRank(tool: string): number {
	const at = PASS_ORDER.indexOf(tool);
	return at >= 0 ? at : PASS_ORDER.length;
}

type BatchMember = { job: ListedJob; batchId: string };
type EntryFile = { provider: string; fileId: string; name?: string };

function groupEntry(members: BatchMember[], file: EntryFile): ListedJob {
	const sorted = [...members].sort(
		(a, b) =>
			passRank(a.job.tool) - passRank(b.job.tool) || String(a.job.createdAt).localeCompare(String(b.job.createdAt)),
	);
	// The pass to watch: the first one still at work, else one that failed, else the last.
	const watch =
		STATUS_RANK.slice(0, 4)
			.map((status) => sorted.find((m) => m.job.status === status))
			.find((m): m is BatchMember => Boolean(m)) ?? sorted[sorted.length - 1];
	const status = STATUS_RANK.find((s) => sorted.some((m) => m.job.status === s)) ?? watch.job.status;
	const errored = sorted.find((m) => m.job.status === "error");
	const created = sorted.map((m) => String(m.job.createdAt)).sort();
	const updated = sorted.map((m) => String(m.job.updatedAt)).sort();
	return {
		...watch.job,
		status,
		error: errored ? ((errored.job.error as string | null | undefined) ?? null) : null,
		createdAt: created[0] ?? watch.job.createdAt,
		updatedAt: updated[updated.length - 1] ?? watch.job.updatedAt,
		file,
		passes: sorted.map(({ job, batchId }) => {
			const { dependsOnJobId: _depends, dependentJobIds: _dependents, ...pass } = job;
			return { ...pass, batch: { id: batchId } };
		}),
	};
}

/**
 * mcp_job_list: the rows of a per-file press read as one entry per file, that
 * file's passes together in pass order (`passes`), standing where the file's
 * newest row stood. The entry's jobId, tool and progress are the pass to watch
 * (the first one still at work, else a failed one, else the last); its status
 * is the busiest of its passes. Every other job is left as it was. `rows` are
 * the listed rows (for their args), in the same order as `jobs`.
 */
export function groupVisionBatchJobs(jobs: ListedJob[], rows: Array<{ args?: unknown }>): ListedJob[] {
	const groups = new Map<string, { file: EntryFile; members: BatchMember[] }>();
	const order: Array<ListedJob | string> = [];
	jobs.forEach((job, i) => {
		const args = rows[i]?.args;
		const batch = visionBatchOf(args);
		const files = batchArgsFiles(args);
		if (!batch || files.length !== 1) {
			order.push(job);
			return;
		}
		const file = files[0];
		const key = `${visionBatchPress(batch.id)}|${file.provider}::${file.fileId}`;
		const group = groups.get(key);
		if (group) {
			group.members.push({ job, batchId: batch.id });
			if (!group.file.name && file.name) group.file = file;
			return;
		}
		groups.set(key, { file, members: [{ job, batchId: batch.id }] });
		order.push(key);
	});
	if (!groups.size) return jobs;
	return order.flatMap((item) => {
		if (typeof item !== "string") return [item];
		const group = groups.get(item);
		return group ? [groupEntry(group.members, group.file)] : [];
	});
}

/**
 * mcp_job_list's grouping plus each pass's batch progress (`batch: { id,
 * done, of }`, "12 of 43 done") for the first few batches listed. A list
 * without per-file rows comes back as it was, with no further query.
 */
export async function groupVisionBatchList(
	supabase: SupabaseClient,
	rows: Array<{ args?: unknown }>,
	jobs: ListedJob[],
): Promise<ListedJob[]> {
	const grouped = groupVisionBatchJobs(jobs, rows);
	if (grouped === jobs) return jobs;
	const sizes = new Map<string, number>();
	for (const row of rows) {
		const batch = visionBatchOf(row.args);
		if (batch && !sizes.has(batch.id)) sizes.set(batch.id, batch.size);
	}
	const progress = new Map<string, BatchProgress>();
	await Promise.all(
		[...sizes.entries()].slice(0, PROGRESS_LOOKUPS).map(async ([id, size]) => {
			try {
				const p = await batchProgress(supabase, { __batchId: id, __batchSize: size });
				if (p) progress.set(id, p);
			} catch {
				// Progress is extra; the entry stands without it.
			}
		}),
	);
	for (const entry of grouped) {
		if (!Array.isArray(entry.passes)) continue;
		for (const pass of entry.passes as Array<{ batch?: Record<string, unknown> }>) {
			const id = typeof pass.batch?.id === "string" ? pass.batch.id : "";
			const p = progress.get(id);
			if (p) pass.batch = { id, done: p.done, of: p.size };
		}
	}
	return grouped;
}
