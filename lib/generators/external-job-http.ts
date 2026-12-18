/**
 * What the job and webhook routes for a generation on a person's own AI account
 * do, apart from reading the session cookie and the URL
 * (lib/generators/external-job.ts holds the job itself).
 *
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	EXTERNAL_STATUS_SETTLE_MS,
	type ExternalJobDeps,
	hasRunningExternalJobs,
	isExternalJob,
	listRunningExternalJobs,
	nextExternalCheckMs,
	type RunningExternalJob,
	settleExternalJob,
	settleExternalJobByToken,
	sweepExternalJobs,
} from "@/lib/generators/external-job";
import type { ImportedProviderFile } from "@/lib/generators/import";
import { getServiceSupabase } from "@/lib/supabase/service";

const NO_STORE = { "Cache-Control": "no-store" };

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: NO_STORE });
}

export interface ExternalJobRouteDeps {
	supabase?: SupabaseClient;
	job?: ExternalJobDeps;
}

/** What `GET /api/providers/jobs/<jobId>` answers. */
export interface ExternalJobStatusBody {
	status: "running" | "done" | "error";
	/** 0 to 100. */
	progress?: number;
	/** What is happening, in a sentence ("Waiting in HeyGen's queue"). */
	message?: string;
	files?: ImportedProviderFile[];
	error?: string;
}

interface StatusRow {
	id: string;
	user_id: string;
	args: unknown;
	status: string;
	progress: unknown;
	result: unknown;
	error: string | null;
}

async function readStatusRow(supabase: SupabaseClient, jobId: string): Promise<StatusRow | null> {
	const { data, error } = await supabase.from("mcp_jobs").select("id, user_id, args, status, progress, result, error").eq("id", jobId).maybeSingle();
	if (error) throw new Error(error.message);
	return (data as StatusRow | null) ?? null;
}

function filesOf(result: unknown): ImportedProviderFile[] {
	const files = (result as { files?: unknown } | null)?.files;
	if (!Array.isArray(files)) return [];
	return files.filter((f): f is ImportedProviderFile => Boolean(f) && typeof f === "object" && typeof (f as { url?: unknown }).url === "string");
}

/** A job id is a uuid; anything else is not looked up. */
const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/providers/jobs/<jobId> → { status, progress?, message?, files?, error? }.
 * The owner's read asks the vendor where a running job stands (at most every ten seconds), so
 * the file shows as soon as it is made. Someone else's job, and a job that is not one of
 * these, is 404.
 */
export async function handleExternalJobStatus(userId: string | null, jobId: string, deps: ExternalJobRouteDeps = {}): Promise<Response> {
	if (!userId) return json({ error: "Unauthorized" }, 401);
	if (!JOB_ID.test(jobId ?? "")) return json({ error: "Not found", code: "not_found" }, 404);
	const supabase = deps.supabase ?? getServiceSupabase();
	try {
		let row = await readStatusRow(supabase, jobId);
		if (!row || row.user_id !== userId || !isExternalJob(row)) return json({ error: "Not found", code: "not_found" }, 404);
		if (row.status === "running") {
			const outcome = await settleExternalJob(supabase, jobId, { minIntervalMs: EXTERNAL_STATUS_SETTLE_MS, deps: deps.job });
			if (outcome !== "not_external") row = (await readStatusRow(supabase, jobId)) ?? row;
		}
		const progress = (row.progress ?? null) as { progress?: unknown; message?: unknown } | null;
		const body: ExternalJobStatusBody = { status: row.status === "done" ? "done" : row.status === "error" ? "error" : "running" };
		if (body.status === "done") {
			body.progress = 100;
			body.files = filesOf(row.result);
		} else if (body.status === "error") {
			body.error = row.error || "This did not finish.";
		} else {
			if (typeof progress?.progress === "number" && Number.isFinite(progress.progress)) body.progress = progress.progress;
			if (typeof progress?.message === "string" && progress.message) body.message = progress.message;
		}
		return json(body);
	} catch (err) {
		console.error("[providers] job read failed:", err instanceof Error ? err.message : err);
		return json({ error: "Could not read this job. Try again." }, 500);
	}
}

/**
 * A vendor's callback. The token in the address names one job, and all a delivery can do is
 * make the server ask the vendor where that job stands: the body is never read, and nothing
 * here throws, so the route answers 200 whatever was sent.
 */
export async function settleFromWebhook(token: string, deps: ExternalJobRouteDeps = {}): Promise<void> {
	try {
		await settleExternalJobByToken(deps.supabase ?? getServiceSupabase(), token, { deps: deps.job });
	} catch (err) {
		console.error("[providers] webhook settle failed:", err instanceof Error ? err.message : err);
	}
}

/** What `POST /api/providers/jobs/mine` answers. */
export interface MyExternalJobsBody {
	/** The person's jobs still running on their own AI account after this call. */
	running: Array<Pick<RunningExternalJob, "id" | "provider" | "tool">>;
	/** How many jobs this call finished or ended. */
	settled: number;
	/** When to ask again; null when nothing is running, which ends the page's polling. */
	nextCheckMs: number | null;
}

/** A call asks the vendor about at most this many jobs, and stops starting new ones after this long. */
const MINE_LIMIT = 3;
const MINE_BUDGET_MS = 20_000;

/**
 * POST /api/providers/jobs/mine: the signed-in person's open page asks about their own jobs on
 * their own AI accounts. Each job that is due (10 s, 30 s, then a minute apart by its age) is
 * asked about at its vendor with its owner's key, at most three a call; the answer lists what
 * is still running and when to ask again. Pages poll this only while a job is running, so
 * someone who never uses an AI account never calls it.
 */
export async function handleMyExternalJobs(userId: string | null, deps: ExternalJobRouteDeps = {}): Promise<Response> {
	if (!userId) return json({ error: "Unauthorized" }, 401);
	const supabase = deps.supabase ?? getServiceSupabase();
	try {
		const swept = await sweepExternalJobs(supabase, { userId, limit: MINE_LIMIT, budgetMs: MINE_BUDGET_MS, deps: deps.job });
		const running = await listRunningExternalJobs(supabase, userId, { deps: deps.job });
		const now = (deps.job?.now ?? Date.now)();
		const body: MyExternalJobsBody = {
			running: running.map(({ id, provider, tool }) => ({ id, provider, tool })),
			settled: swept.completed + swept.failed,
			nextCheckMs: nextExternalCheckMs(running, now),
		};
		return json(body);
	} catch (err) {
		console.error("[providers] my jobs failed:", err instanceof Error ? err.message : err);
		return json({ error: "Could not check your jobs. Try again." }, 500);
	}
}

/**
 * For the signed-in layout: whether this person has a job running on their own AI account, so
 * their page starts watching it. One lookup on the partial index of running external rows; any
 * failure is "no" (the page then watches only jobs it starts itself).
 */
export async function pageHasRunningExternalJobs(userId: string, deps: ExternalJobRouteDeps = {}): Promise<boolean> {
	try {
		return await hasRunningExternalJobs(deps.supabase ?? getServiceSupabase(), userId, deps.job);
	} catch (err) {
		console.warn("[providers] running-jobs lookup failed:", err instanceof Error ? err.message : err);
		return false;
	}
}
