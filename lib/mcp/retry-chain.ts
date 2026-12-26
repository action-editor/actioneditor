import { studioJobCanRunAgain } from "@/lib/fleet/own-machine-studio";
import { hasExternalStamp } from "@/lib/generators/external-marker";
import { isPinnedToRealm } from "@/lib/mcp/editor-session";
import { CONTAINER_MAX_RETRIES } from "@/lib/mcp/fallback-policy";
import { readJobResult, resultRefOf } from "@/lib/mcp/job-results";
import { isRetryableBrowserError } from "@/lib/mcp/retryable";
import type { getServiceSupabase } from "@/lib/supabase/service";

type ServiceClient = ReturnType<typeof getServiceSupabase>;

/** A retry of a retry is rare; this bounds a malformed loop. */
const MAX_HOPS = 6;

/** The retry an errored row points at, if any. */
export function retryJobIdOf(row: {
	status?: unknown;
	args?: unknown;
}): string | null {
	if (row.status !== "error") return null;
	const id = (row.args as { __retryJobId?: unknown } | null)?.__retryJobId;
	return typeof id === "string" && id.trim() ? id : null;
}

/** A failed job as the queue reads it. */
export interface FailedJobRow {
	tool?: unknown;
	status?: unknown;
	args?: unknown;
	error?: unknown;
	attempts?: unknown;
}

/** Whether the queue may run a failed job once more, under a new id (app/api/worker/pending/route.ts). */
export function mayRunAgain(row: FailedJobRow): boolean {
	if (row.status !== "error" || Number(row.attempts ?? 0) >= CONTAINER_MAX_RETRIES) return false;
	const tool = String(row.tool ?? "");
	const args = (row.args ?? {}) as Record<string, unknown>;
	if (tool === "look_plan_ideas" || args.__retried === true) return false;
	// An edit of a project lives in the page that holds it: another page has nothing to edit.
	if (isPinnedToRealm(args) && !studioJobCanRunAgain(tool, args)) return false;
	// A job on a person's own AI account (lib/generators/external-job.ts) is never a box's to retry.
	if (hasExternalStamp(args)) return false;
	return isRetryableBrowserError(typeof row.error === "string" ? row.error : null);
}

/** A machine asks for work at least once a minute (workers/ai-image-video/src/drain-policy.mjs). */
const RUNS_AGAIN_WITHIN_MS = 3 * 60_000;
/** Between the queue taking a failed job and the new job's id being on it. */
const NEW_ID_WITHIN_MS = 30_000;

/**
 * True for the moments in which a failed job is about to be run once more: a machine ran it, which
 * asks for work again shortly. Its poller waits for the new job instead of calling the work failed.
 * A failure in a person's own tab is final here: whether any machine is there to take it is not known.
 */
export function runsAgainSoon(row: FailedJobRow & { instance_id?: unknown; updated_at?: unknown }, now = Date.now()): boolean {
	if (!row.instance_id || retryJobIdOf(row)) return false;
	const { __retried, ...args } = (row.args ?? {}) as Record<string, unknown>;
	if (!mayRunAgain({ ...row, args })) return false;
	const since = now - Date.parse(String(row.updated_at ?? ""));
	return since < (__retried === true ? NEW_ID_WITHIN_MS : RUNS_AGAIN_WITHIN_MS);
}

/**
 * Read a job the way a poller should see it: when it errored and was retried
 * under a new id, follow `__retryJobId` to the job that is doing the work.
 * Returns the row and the id actually reported, so a client can switch to it.
 * A result moved to mcp_job_results (JOB_RESULT_OFFLOAD_BYTES,
 * lib/mcp/job-results.ts) comes back whole; any other row comes back as read.
 *
 * `columns` must not name `args`; it is always selected.
 */
export async function readJobFollowingRetries<T extends Record<string, unknown>>(
	supabase: ServiceClient,
	jobId: string,
	userId: string,
	columns: string,
): Promise<{ jobId: string; row: (T & { args?: unknown }) | null; error?: string }> {
	const found = await followRetries<T>(supabase, jobId, userId, columns);
	const stub = (found.row as Record<string, unknown> | null)?.result;
	if (!found.row || !resultRefOf(stub)) return found;
	// found.jobId is always the returned row's own id.
	return { ...found, row: { ...found.row, result: await readJobResult(supabase, found.jobId, stub) } };
}

async function followRetries<T extends Record<string, unknown>>(
	supabase: ServiceClient,
	jobId: string,
	userId: string,
	columns: string,
): Promise<{ jobId: string; row: (T & { args?: unknown }) | null; error?: string }> {
	let id = jobId;
	let foundId = jobId;
	let last: (T & { args?: unknown }) | null = null;
	for (let hop = 0; hop < MAX_HOPS; hop++) {
		const { data, error } = await supabase
			.from("mcp_jobs")
			.select(`${columns}, args`)
			.eq("id", id)
			.eq("user_id", userId)
			.maybeSingle();
		if (error) return { jobId: foundId, row: last, error: error.message };
		// A retry row that is gone leaves the last row we did find as the answer.
		if (!data) return { jobId: foundId, row: last };
		last = data as unknown as T & { args?: unknown };
		foundId = id;
		const next = retryJobIdOf(last);
		if (!next || next === id) return { jobId: id, row: last };
		id = next;
	}
	return { jobId: foundId, row: last };
}
