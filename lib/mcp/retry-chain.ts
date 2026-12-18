import { readJobResult, resultRefOf } from "@/lib/mcp/job-results";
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
