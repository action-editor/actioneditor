/**
 * Resuming workflows that paused on a long action, once its job has ended.
 * Server only; runs on traffic with the trigger sweep.
 *
 * The body is the one the developer portal shows under Pause execution → Show
 * API details: `success`, a message, `executionResponse` (the step's answer,
 * which the action's custom variables read) and the call's own `extras` with
 * `branchId` added (HighLevel's id of the branch to take).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isWorkflowKeyLimitNote } from "@/lib/llm/own-keys/job-tools";
import { postToHighLevel, resumeUrl } from "./fire";
import { type ActionAnswer, actionOutput, answer, highLevelBranchId } from "./logic";
import { loadLocationAccounts } from "./store";

/** A paused step whose job never ends is resumed on its Failed branch after this long. */
const PAUSE_LIMIT_MS = 24 * 60 * 60_000;

interface PausedRun {
	id: string;
	key: string;
	location_id: string;
	job_id: string;
	extras: Record<string, unknown> | null;
	result: { data?: Record<string, unknown>; fields?: Record<string, unknown> } | null;
	created_at: string;
}

/** Resume the paused steps whose jobs ended. Returns how many it resumed. */
export async function resumeFinishedRuns(supabase: SupabaseClient, now = Date.now()): Promise<number> {
	const url = resumeUrl();
	if (!url) return 0;
	const { data } = await supabase
		.from("ghl_workflow_runs")
		.select("id, key, location_id, job_id, extras, result, created_at")
		.eq("kind", "action")
		.eq("status", "paused")
		.not("job_id", "is", null)
		.order("updated_at", { ascending: true })
		.limit(50);
	const runs = (data ?? []) as PausedRun[];
	if (runs.length === 0) return 0;
	const { data: jobs } = await supabase
		.from("mcp_jobs")
		.select("id, status, result, error")
		.in(
			"id",
			runs.map((r) => r.job_id),
		);
	const byId = new Map(((jobs ?? []) as Array<{ id: string; status: string; result: unknown; error: string | null }>).map((j) => [j.id, j]));
	const locations = await loadLocationAccounts(
		supabase,
		runs.map((r) => r.location_id),
	);
	let resumed = 0;
	for (const run of runs) {
		const job = byId.get(run.job_id);
		const expired = now - Date.parse(run.created_at) > PAUSE_LIMIT_MS;
		const ended = !job || job.status === "done" || job.status === "error";
		if (!ended && !expired) continue;
		const data = run.result?.data ?? {};
		const step =
			job?.status === "done"
				? answer("done", { ...(run.result?.fields ?? {}), ...actionOutput(run.key, job.result, data), jobId: run.job_id })
				: answer(
						// The scope's own AI key was rate limited: Limit reached, as the same failure in a direct step.
						job && ended && isWorkflowKeyLimitNote(job.error) ? "limit_reached" : "failed",
						{ ...(run.result?.fields ?? {}), jobId: run.job_id },
						!job ? "The job is gone." : expired && !ended ? "The job did not finish within a day." : (job.error ?? "The job failed."),
					);
		// Claim the row first, so a second server resumes nothing.
		const { data: claimed } = await supabase
			.from("ghl_workflow_runs")
			.update({ status: step.ok ? "done" : step.branchId === "limit_reached" ? "limit" : "failed", error: step.ok ? null : step.reason, updated_at: new Date().toISOString() })
			.eq("id", run.id)
			.eq("status", "paused")
			.select("id");
		if (!claimed || claimed.length === 0) continue;
		const outcome = await postToHighLevel(url, resumeBody(step, run.extras ?? {}, data), locations.get(run.location_id)?.locationRowId ?? null);
		if (!outcome.ok) {
			await supabase.from("ghl_workflow_runs").update({ error: `Resume failed: ${outcome.error}` }).eq("id", run.id);
		} else {
			resumed += 1;
		}
	}
	return resumed;
}

/**
 * The resume call's body. With branches (the call listed them), the contact
 * follows the branch even when the job failed, so the call is a success that
 * names the Failed branch; without branches a failure is reported as one.
 */
export function resumeBody(step: ActionAnswer, extras: Record<string, unknown>, data: unknown): Record<string, unknown> {
	const branchId = highLevelBranchId(step.branchId, data);
	const branched = Array.isArray((data as { branches?: unknown } | null)?.branches);
	const success = step.ok || branched;
	return {
		success,
		...(success ? { successMessage: step.ok ? "Done" : step.reason || "Failed" } : { errorMessage: step.reason || "Failed" }),
		executionResponse: { ...step, branchId },
		extras: { ...extras, branchId },
	};
}
