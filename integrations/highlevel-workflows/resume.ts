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
import { type PostAs, type PostOutcome, postToHighLevel, resumeUrl } from "./fire";
import { type ActionAnswer, actionOutput, answer, highLevelBranchId } from "./logic";
import { loadLocationAccounts } from "./store";

/** A paused step whose job never ends is resumed on its Failed branch after this long. */
const PAUSE_LIMIT_MS = 24 * 60 * 60_000;

/** A resume call HighLevel did not take is sent again this many times in all, a little later each time. */
export const RESUME_TRIES = 8;
const RESUME_WAIT_MS = 2 * 60_000;

/** Whether a resume that failed is worth sending again: not a call HighLevel read and refused, nor one it may have taken. */
export function resumeAgain(outcome: PostOutcome): boolean {
	if (outcome.ok || outcome.timedOut) return false;
	return ![400, 404, 409, 410, 422].includes(outcome.status);
}

type Post = typeof postToHighLevel;

/**
 * One resume call. HighLevel's portal shows it with no sign-in and its address asks for one, without
 * saying whose. The location's token was refused ("not authorized for this scope", 2026-12-27), so a
 * refusal of that kind is tried once more as the agency that installed the app.
 */
export async function sendResume(url: string, body: unknown, locationRowId: string | null, post: Post = postToHighLevel): Promise<PostOutcome & { as: PostAs }> {
	const first = await post(url, body, locationRowId);
	if (first.ok || (first.status !== 401 && first.status !== 403)) return { ...first, as: "location" };
	const second = await post(url, body, locationRowId, "agency");
	if (second.ok) return { ...second, as: "agency" };
	return { ...second, status: second.status || first.status, error: `As the location: ${first.error} As the agency: ${second.error}`, as: "agency" };
}

interface PausedRun {
	id: string;
	key: string;
	location_id: string;
	job_id: string;
	extras: Record<string, unknown> | null;
	result: { data?: Record<string, unknown>; fields?: Record<string, unknown> } | null;
	created_at: string;
	updated_at: string;
	attempts: number | null;
}

/** Resume the paused steps whose jobs ended. Returns how many it resumed. */
export async function resumeFinishedRuns(supabase: SupabaseClient, now = Date.now(), post: Post = postToHighLevel): Promise<number> {
	const url = resumeUrl();
	if (!url) return 0;
	const { data } = await supabase
		.from("ghl_workflow_runs")
		.select("id, key, location_id, job_id, extras, result, created_at, updated_at, attempts")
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
		const tries = run.attempts ?? 0;
		if (tries > 0 && now - Date.parse(run.updated_at) < tries * RESUME_WAIT_MS) continue;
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
		const outcome = await sendResume(url, resumeBody(step, run.extras ?? {}, data), locations.get(run.location_id)?.locationRowId ?? null, post);
		if (outcome.ok) {
			resumed += 1;
			await supabase.from("ghl_workflow_runs").update({ attempts: tries + 1, result: { ...(run.result ?? {}), resumedAs: outcome.as } }).eq("id", run.id);
			continue;
		}
		// The contact is still held at the step: back to paused, for a later sweep to send it again.
		const again = resumeAgain(outcome) && tries + 1 < RESUME_TRIES;
		await supabase
			.from("ghl_workflow_runs")
			.update({ error: `Resume failed: ${outcome.error}`, attempts: tries + 1, ...(again ? { status: "paused" } : {}) })
			.eq("id", run.id);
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
