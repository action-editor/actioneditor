/**
 * Resuming workflows that paused on a long action, once its job has ended.
 * Server only; runs on traffic with the trigger sweep.
 *
 * The body is the one the developer portal shows under Pause execution → Show
 * API details: `success`, a message, `executionResponse` (the step's answer,
 * which the action's custom variables read) and the call's own `extras` with
 * `branchId` added (HighLevel's id of the branch to take).
 *
 * How a job ended is read where a paid run's charge reads it (job-outcome.ts), so a contact that goes on
 * as failed is never charged for. One whose job ended with nothing useful goes on as done, uncharged.
 * What its workflow run costs itself is written down here as soon as its job has ended well (run-fee.ts), whether or not
 * HighLevel then takes the contact: the step is done, however long it took.
 *
 * A step that can take long but had its answer at once (refused, failed, or with nothing to wait for) is
 * held by HighLevel all the same: such a contact is sent on a few seconds after that answer.
 */

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isWorkflowKeyLimitNote } from "@/lib/llm/own-keys/job-tools";
import { cancelOwnedMcpJob } from "@/lib/mcp/job-cancel";
import { isMcpJobCancelled } from "@/lib/mcp/job-cancelled";
import { getServiceSupabase } from "@/lib/supabase/service";
import { type PostAs, type PostOutcome, postToHighLevel, resumeUrl } from "./fire";
import { type JobOutcome, jobOutcomes } from "./job-outcome";
import { type ActionAnswer, ANSWERED_WAIT_MS, actionOutput, answer, branchOfRun, highLevelBranchId, RUN_STATUS } from "./logic";
import { unpaidReason } from "./paid-run";
import { readCharge } from "./paid-store";
import { chargeWorkflowRun } from "./run-fee";
import { RUN_LIMIT_MS, stopPaidRun } from "./settle";
import { loadLocationAccounts } from "./store";

/** Paused steps read at once. */
const PAGE = 100;
/**
 * No step is sent on once the upkeep it is part of has run for this long; the next one goes on where this
 * one stopped. The host ends upkeep after 30 seconds, and a contact whose call it cut off would stay where
 * it is: its row says already that it went on.
 */
const PASS_MS = 18_000;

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
	/** `charge`: the run's row in paid_runs when it is a paid one. `sentHere`: another site sent the call here. */
	result: { data?: Record<string, unknown>; fields?: Record<string, unknown>; charge?: string; sentHere?: true } | null;
	created_at: string;
	updated_at: string;
	attempts: number | null;
}

/** The last step a pass that ran out of time looked at. */
let stoppedAt: string | null = null;

/** Resume the paused steps whose jobs ended. `began`: when the upkeep it is part of did. Returns how many it resumed. */
export async function resumeFinishedRuns(supabase: SupabaseClient, now = Date.now(), post: Post = postToHighLevel, began = Date.now()): Promise<number> {
	const url = resumeUrl();
	if (!url) return 0;
	let resumed = 0;
	for (let after = stoppedAt; ; ) {
		let q = supabase
			.from("ghl_workflow_runs")
			.select("id, key, location_id, job_id, extras, result, created_at, updated_at, attempts")
			.eq("kind", "action")
			.eq("status", "paused")
			.not("job_id", "is", null);
		if (after) q = q.gt("id", after);
		const { data } = await q.order("id", { ascending: true }).limit(PAGE);
		const runs = (data ?? []) as PausedRun[];
		// A step HighLevel did not take waits before it is sent again.
		const due = runs.filter((r) => !r.attempts || now - Date.parse(r.updated_at) >= r.attempts * RESUME_WAIT_MS);
		const jobs = await jobOutcomes(
			supabase,
			due.map((r) => r.job_id),
			now,
		);
		const ended = due.filter((r) => jobs.get(r.job_id)?.state !== "waiting" || now - Date.parse(r.created_at) > RUN_LIMIT_MS);
		const locations = ended.length ? await loadLocationAccounts(supabase, [...new Set(ended.map((r) => r.location_id))]) : null;
		for (const run of ended) {
			if (Date.now() - began > PASS_MS) return resumed;
			stoppedAt = run.id;
			const location = locations?.get(run.location_id);
			const job = jobs.get(run.job_id) as JobOutcome;
			try {
				const step = await stepAnswer(supabase, run, job, now);
				if (!step) continue;
				// Before the contact goes on: nobody looks at the row again once HighLevel has taken it. A contact that is sent
				// on once more later finds it written down.
				if (job.state === "done" && location && !run.result?.sentHere) {
					await chargeWorkflowRun(supabase, { action: run.key, data: run.result?.data ?? {}, extras: run.extras ?? {}, location }, job.result);
				}
				if (await resumeRun(supabase, url, run, step, location?.locationRowId ?? null, post)) resumed += 1;
			} catch (e) {
				console.warn("[highlevel-workflows] step", run.id, "not sent on:", e instanceof Error ? e.message : e);
			}
		}
		if (runs.length < PAGE || Date.now() - began > PASS_MS) {
			stoppedAt = runs.length < PAGE ? null : runs[runs.length - 1].id;
			return resumed;
		}
		after = runs[runs.length - 1].id;
	}
}

const TOO_LATE = "The job did not finish within a day.";

/** What a paused step answers now that its job ended, or was waited for long enough. Null: not yet. */
async function stepAnswer(supabase: SupabaseClient, run: PausedRun, job: JobOutcome, now: number): Promise<ActionAnswer | null> {
	const fields = run.result?.fields ?? {};
	const charge = run.result?.charge;
	if (job.state === "unread") return null;
	if (job.state === "done") return answer("done", { ...fields, ...actionOutput(run.key, job.result, run.result?.data ?? {}), jobId: run.job_id });
	const late = now - Date.parse(run.created_at) > RUN_LIMIT_MS;
	let why = job.state === "gone" ? "The job is gone." : job.state === "waiting" ? TOO_LATE : job.error;
	if (charge) {
		// A paid run goes on as failed only once nothing can be charged for it any more.
		if (!(await stopPaidRun(supabase, charge, why, now))) return null;
		// Stopped by us (settle.ts): its own row says why.
		if (isMcpJobCancelled(why)) why = (await readCharge(supabase, charge))?.error || why;
		why = unpaidReason(why);
	} else if (job.state === "waiting") {
		// Nobody waits for it any more, and as long as it waits its machines are kept for it. Not cancelled: it has just ended.
		if (!(await cancelOwnedMcpJob(supabase, { userId: job.userId, jobId: job.jobId }))) return null;
	} else if (late && isMcpJobCancelled(why)) {
		// Ended here on an earlier pass, whose answer HighLevel did not take.
		why = TOO_LATE;
	}
	// The AI key the step ran on was rate limited: Limit reached, as the same failure in a direct step.
	return answer(job.state === "failed" && isWorkflowKeyLimitNote(job.error) ? "limit_reached" : "failed", { ...fields, jobId: run.job_id }, why);
}

/** How long a write is waited with before it is sent again, when the database gave no answer. */
const WRITE_AGAIN_MS = [200, 500, 1_000, 2_000];

/** Asks until the database has answered, a few times at most. */
async function untilAnswered<T>(ask: () => PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
	for (let n = 0; ; n++) {
		const { data, error } = await ask();
		if (!error) return data;
		if (n === WRITE_AGAIN_MS.length) throw new Error(error.message);
		await new Promise((done) => setTimeout(done, WRITE_AGAIN_MS[n]));
	}
}

/**
 * Whether this pass is the one that sends the step on. Its row is written as ended first, so that a second server sends
 * nothing. That write may be done although its answer was lost, and then nobody would ever tell HighLevel: no pass looks at
 * a row that has ended. So it carries a mark of its own, by which the row says whose it is.
 */
async function claimRun(supabase: SupabaseClient, run: PausedRun, step: ActionAnswer): Promise<boolean> {
	const mark = randomUUID();
	const ended = { status: RUN_STATUS[step.branchId], error: step.ok ? null : step.reason, updated_at: new Date().toISOString(), result: { ...(run.result ?? {}), resuming: mark } };
	const written = await untilAnswered(() => supabase.from("ghl_workflow_runs").update(ended).eq("id", run.id).eq("status", "paused").select("id"));
	if (written?.length) return true;
	const row = await untilAnswered(() => supabase.from("ghl_workflow_runs").select("result").eq("id", run.id).maybeSingle());
	return (row?.result as { resuming?: string } | null)?.resuming === mark;
}

/** Send one paused step on. Whether HighLevel took it. */
async function resumeRun(supabase: SupabaseClient, url: string, run: PausedRun, step: ActionAnswer, locationRowId: string | null, post: Post): Promise<boolean> {
	const tries = run.attempts ?? 0;
	if (!(await claimRun(supabase, run, step))) return false;
	const outcome = await sendResume(url, resumeBody(step, run.extras ?? {}, run.result?.data ?? {}), locationRowId, post);
	if (outcome.ok) {
		await supabase.from("ghl_workflow_runs").update({ attempts: tries + 1, result: { ...(run.result ?? {}), resumedAs: outcome.as } }).eq("id", run.id);
		return true;
	}
	// The contact is still held at the step: back to paused, for a later sweep to send it again.
	const again = resumeAgain(outcome) && tries + 1 < RESUME_TRIES;
	const refused = { error: `Resume failed: ${outcome.error}`, attempts: tries + 1, result: run.result, ...(again ? { status: "paused" } : {}) };
	await untilAnswered(() => supabase.from("ghl_workflow_runs").update(refused).eq("id", run.id));
	return false;
}

/** A step that was answered at once, whose contact HighLevel holds. */
type AnsweredRun = Pick<PausedRun, "id" | "location_id" | "extras" | "attempts"> & {
	status: string;
	/** Why, unless it is done. */
	error: string | null;
	result: (NonNullable<PausedRun["result"]> & { resumeError?: string }) | null;
};

/** Send on the contacts of steps that were answered at once. `only`: the row of one of them. Returns how many HighLevel took. */
export async function resumeAnsweredRuns(supabase: SupabaseClient, now = Date.now(), post: Post = postToHighLevel, began = Date.now(), only?: string): Promise<number> {
	const url = resumeUrl();
	if (!url) return 0;
	let q = supabase.from("ghl_workflow_runs").select("id, location_id, status, error, extras, result, attempts").lte("resume_at", new Date(now).toISOString());
	if (only) q = q.eq("id", only);
	const { data } = await q.order("resume_at", { ascending: true }).limit(PAGE);
	const runs = (data ?? []) as AnsweredRun[];
	const locations = runs.length ? await loadLocationAccounts(supabase, [...new Set(runs.map((r) => r.location_id))]) : null;
	let resumed = 0;
	for (const run of runs) {
		if (Date.now() - began > PASS_MS) break;
		try {
			if (await resumeAnswered(supabase, url, run, now, locations?.get(run.location_id)?.locationRowId ?? null, post)) resumed += 1;
		} catch (e) {
			console.warn("[highlevel-workflows] step", run.id, "not sent on:", e instanceof Error ? e.message : e);
		}
	}
	return resumed;
}

async function resumeAnswered(supabase: SupabaseClient, url: string, run: AnsweredRun, now: number, locationRowId: string | null, post: Post): Promise<boolean> {
	const row = () => supabase.from("ghl_workflow_runs");
	const tries = (run.attempts ?? 0) + 1;
	// Written before the call, so that no second server makes it too. Due again later until HighLevel has taken it: also
	// when this server ends in between.
	const later = tries < RESUME_TRIES ? new Date(now + tries * RESUME_WAIT_MS).toISOString() : null;
	const mine = await untilAnswered(() => row().update({ attempts: tries, resume_at: later }).eq("id", run.id).lte("resume_at", new Date(now).toISOString()).select("id"));
	if (!mine?.length) return false;
	const { resumeError: _before, ...result } = run.result ?? {};
	const step = answer(branchOfRun(run.status), result.fields, run.error ?? "");
	const outcome = await sendResume(url, resumeBody(step, run.extras ?? {}, result.data ?? {}), locationRowId, post);
	const said = outcome.ok ? { resumedAs: outcome.as } : { resumeError: outcome.error };
	await untilAnswered(() => row().update({ result: { ...result, ...said }, ...(resumeAgain(outcome) ? {} : { resume_at: null }) }).eq("id", run.id));
	return outcome.ok;
}

/** One of them, by its row, as soon as its time has come. Upkeep does it when this did not. */
export async function resumeSoon(id: string): Promise<void> {
	await new Promise((done) => setTimeout(done, ANSWERED_WAIT_MS + 100));
	await resumeAnsweredRuns(getServiceSupabase(), Date.now(), undefined, undefined, id);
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
