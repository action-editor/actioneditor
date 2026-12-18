/**
 * lib/mcp/job-results.ts — Large job results off the mcp_jobs row
 * (job-routing redesign T14, routing design §3.4).
 *
 * With JOB_RESULT_OFFLOAD_BYTES above 0, PATCH /api/worker/jobs saves a
 * finished result larger than that many bytes of JSON in
 * public.mcp_job_results
 * and writes a stub on the row instead: the result's small top-level fields,
 * plus
 *   __resultRef      the mcp_job_results row's id (also mcp_jobs.result_ref)
 *   __resultBytes    the whole result's size
 *   __resultOmitted  the top-level keys the stub leaves out
 * so a row read or a scan that selects `result` moves the stub, not the
 * result. Running results (the resume data a claim hands an adopter) and a
 * child row's result (its parent reads it through the jobs route's
 * `children` reply) always stay on the row.
 *
 * readJobResult gives back the whole result for a stub and the value itself,
 * with no read, for anything else, so it is safe whatever the flag says, and
 * results already moved stay readable after the flag goes back to 0. It runs
 * in mcp_job_status (lib/mcp/tools/jobs.ts) and readJobFollowingRetries
 * (lib/mcp/retry-chain.ts: GET /api/mcp/jobs/[jobId] and the offload routes).
 * A reader that selects mcp_jobs.result itself sees the stub until it calls
 * readJobResult too (the relay waits in lib/mcp/relay.ts among them), so the
 * flag stays 0 until those readers do.
 */

import type { getServiceSupabase } from "@/lib/supabase/service";

type ServiceClient = ReturnType<typeof getServiceSupabase>;
type Env = Record<string, string | undefined>;

export const RESULT_REF_KEY = "__resultRef";
export const RESULT_BYTES_KEY = "__resultBytes";
export const RESULT_OMITTED_KEY = "__resultOmitted";
export const RESULTS_TABLE = "mcp_job_results";

/** The smallest JOB_RESULT_OFFLOAD_BYTES honoured: below it a stub saves next to nothing. */
export const MIN_OFFLOAD_BYTES = 1024;
/** A stub keeps top-level fields up to this many bytes of JSON in all... */
export const MAX_STUB_BYTES = 4096;
/** ...and none larger than this one by one. */
export const MAX_STUB_FIELD_BYTES = 1024;
/** The omitted keys a stub lists, at most. */
const MAX_OMITTED_KEYS = 50;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * JOB_RESULT_OFFLOAD_BYTES, read at call time: 0 (the default, or anything
 * that is not a whole number above 0) keeps every result on its row; a value
 * under MIN_OFFLOAD_BYTES counts as MIN_OFFLOAD_BYTES.
 */
export function resultOffloadBytes(env: Env = process.env): number {
	const raw = String(env.JOB_RESULT_OFFLOAD_BYTES ?? "").trim();
	if (!/^\d+$/.test(raw)) return 0;
	const n = Number(raw);
	if (!Number.isSafeInteger(n) || n <= 0) return 0;
	return Math.max(MIN_OFFLOAD_BYTES, n);
}

/** A value's size as JSON text in UTF-8; 0 for undefined or what JSON cannot hold. */
export function resultBytes(result: unknown): number {
	if (result === undefined) return 0;
	try {
		const text = JSON.stringify(result);
		return typeof text === "string" ? Buffer.byteLength(text, "utf8") : 0;
	} catch {
		return 0;
	}
}

/** The mcp_job_results id a stub names, or null when the value is not a stub. */
export function resultRefOf(result: unknown): string | null {
	if (!isRecord(result)) return null;
	const ref = result[RESULT_REF_KEY];
	return typeof ref === "string" && UUID.test(ref) ? ref : null;
}

/**
 * Whether a write's result may leave the row at all: a terminal write (done
 * or error) carrying one, on a row that is not another job's child.
 */
export function finishedResultMayMove(input: {
	status: unknown;
	result: unknown;
	args?: unknown;
}): boolean {
	if (input.status !== "done" && input.status !== "error") return false;
	if (input.result === undefined || input.result === null) return false;
	const parent = isRecord(input.args) ? input.args.__parentJobId : null;
	return !(typeof parent === "string" && parent);
}

/** Whether a result of this size moves to mcp_job_results under this threshold. */
export function shouldOffloadResult(result: unknown, maxBytes: number, bytes: number = resultBytes(result)): boolean {
	if (!(maxBytes > 0) || result === undefined || result === null) return false;
	// Already a stub: it stays as it is.
	if (resultRefOf(result)) return false;
	return bytes > maxBytes;
}

/** The stub's budget for a threshold: a quarter of it, at most MAX_STUB_BYTES. */
export function stubBudget(maxBytes: number): number {
	return Math.max(0, Math.min(MAX_STUB_BYTES, Math.floor(maxBytes / 4)));
}

/**
 * What the row keeps for a moved result: its top-level fields in order while
 * each is at most MAX_STUB_FIELD_BYTES and all fit in `budget` (so `ok`,
 * `url`, `mediaId`, `summary` and the like stay readable on the row), the
 * ref, the size, and the keys left out. A result that is not an object keeps
 * only the ref and the size.
 */
export function resultStub(
	result: unknown,
	ref: string,
	bytes: number,
	budget: number = MAX_STUB_BYTES,
): Record<string, unknown> {
	const stub: Record<string, unknown> = {};
	const omitted: string[] = [];
	if (isRecord(result)) {
		let used = 0;
		for (const [key, value] of Object.entries(result)) {
			if (value === undefined) continue;
			if (key === RESULT_REF_KEY || key === RESULT_BYTES_KEY || key === RESULT_OMITTED_KEY) continue;
			const valueBytes = resultBytes(value);
			// The field as it sits in the object: "key":value, plus a comma.
			const size = valueBytes + Buffer.byteLength(key, "utf8") + 4;
			if (valueBytes <= MAX_STUB_FIELD_BYTES && used + size <= budget) {
				stub[key] = value;
				used += size;
			} else {
				omitted.push(key);
			}
		}
	}
	stub[RESULT_REF_KEY] = ref;
	stub[RESULT_BYTES_KEY] = bytes;
	if (omitted.length) stub[RESULT_OMITTED_KEY] = omitted.slice(0, MAX_OMITTED_KEYS);
	return stub;
}

/** What a finishing write puts on the row. `ref` is set only when the result moved. */
export interface StoredResult {
	result: unknown;
	ref: string | null;
	bytes: number;
}

/**
 * Save a finished result in mcp_job_results when it is over `maxBytes`, and
 * hand back the stub for the row. Anything else, and any failure to save,
 * hands back the result itself: the row then carries it as before.
 */
export async function storeJobResult(
	supabase: ServiceClient,
	opts: { jobId: string; result: unknown; maxBytes: number },
): Promise<StoredResult> {
	const bytes = resultBytes(opts.result);
	if (!shouldOffloadResult(opts.result, opts.maxBytes, bytes)) {
		return { result: opts.result, ref: null, bytes };
	}
	try {
		const { data, error } = await supabase
			.from(RESULTS_TABLE)
			.insert({ job_id: opts.jobId, result: opts.result, bytes })
			.select("id")
			.single();
		const id = isRecord(data) ? data.id : null;
		if (error || typeof id !== "string" || !UUID.test(id)) {
			console.warn("[job-results] result kept on the row", opts.jobId, error?.message ?? "no id back");
			return { result: opts.result, ref: null, bytes };
		}
		return { result: resultStub(opts.result, id, bytes, stubBudget(opts.maxBytes)), ref: id, bytes };
	} catch (e) {
		console.warn("[job-results] result kept on the row", opts.jobId, e instanceof Error ? e.message : String(e));
		return { result: opts.result, ref: null, bytes };
	}
}

/** Drop the row a write saved when that write did not land (best effort). */
export async function discardJobResult(supabase: ServiceClient, ref: string | null | undefined): Promise<void> {
	if (!ref) return;
	try {
		await supabase.from(RESULTS_TABLE).delete().eq("id", ref);
	} catch {
		// A stray row is never read: no stub names it.
	}
}

/**
 * A job's result as its finishing write sent it: the stored one for a stub
 * (read only together with the job's own id, so a stub can never name another
 * job's result), the value itself otherwise. A stub whose row cannot be read
 * comes back as the stub.
 */
export async function readJobResult(supabase: ServiceClient, jobId: string, result: unknown): Promise<unknown> {
	const ref = resultRefOf(result);
	if (!ref) return result;
	try {
		const { data, error } = await supabase
			.from(RESULTS_TABLE)
			.select("result")
			.eq("id", ref)
			.eq("job_id", jobId)
			.maybeSingle();
		if (error) {
			console.warn("[job-results] stored result not read", jobId, error.message);
			return result;
		}
		if (!isRecord(data) || !("result" in data)) {
			console.warn("[job-results] stored result missing", jobId, ref);
			return result;
		}
		return data.result;
	} catch (e) {
		console.warn("[job-results] stored result not read", jobId, e instanceof Error ? e.message : String(e));
		return result;
	}
}
