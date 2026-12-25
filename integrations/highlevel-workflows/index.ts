/**
 * HighLevel workflow triggers and actions.
 * Server only. Core reaches it here: the job upkeep runs the sweep and the
 * resumes on traffic (lib/fleet/upkeep.ts), the queue's delete paths report a
 * rejection, and the app's HighLevel webhook forgets an uninstalled location.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { rejectionEvent } from "./logic";
import { resumeFinishedRuns } from "./resume";
import { sweepWorkflowSpaceJobs } from "./space";
import { fireEventNow, sweepWorkflowTriggers } from "./sweep";

export { completeWithWorkflowKey, workflowKeyLabel, workflowKeyModel } from "./backend-store";
export { isWorkflowLinkCode, linkWorkflowSpace, wakeWorkflowSpace, workflowSpaceToken } from "./space";
export { linkPoolReplica } from "./pool";
export { forgetLocation, sharedLocationAllowed } from "./store";
export { WORKFLOW_SAVE_BUCKET, workflowSaveBucket, workflowSaveCredentials } from "./save";
export { type RemoteKeys, linkKeyToWorkflow, type WorkflowKeysView, workflowKeysForPage } from "./keys";

/**
 * One translation through a scope's own AI key (./actions.ts), for the `translate` tool when a
 * workflow's saved call carries the scope's stamp. Loaded on the call: the actions reach the
 * whole tool list, which this file's other callers do not need.
 */
export async function translateWithKey(
	supabase: SupabaseClient,
	ref: { scope: "company" | "location"; id: string; provider: "anthropic" | "openai" | "gemini" },
	input: string,
	target: string,
	source: string,
): Promise<string> {
	const actions = await import("./actions");
	return actions.translateWithKey(supabase, ref, input, target, source);
}

/**
 * The app was uninstalled for a location, or for a whole agency (`company`): forget the
 * location's triggers, and close what the scope ran in its own accounts for its workflows (Clore
 * rentals, SaladCloud groups, its Hugging Face Space) before its connections are forgotten
 * (./uninstall.ts). Never throws; what a provider did not confirm closed is kept for upkeep.
 */
export async function forgetWorkflowInstall(
	supabase: SupabaseClient,
	scope: { scope: "company" | "location"; id: string },
): Promise<{ kept: string[] }> {
	try {
		const { forgetWorkflowScope } = await import("./uninstall");
		return await forgetWorkflowScope(supabase, scope);
	} catch (e) {
		console.warn("[highlevel-workflows] uninstall cleanup failed:", e instanceof Error ? e.message : e);
		return { kept: [] };
	}
}

/** One upkeep pass: fire new events, then resume steps whose jobs ended. */
export async function runWorkflowUpkeep(supabase: SupabaseClient): Promise<void> {
	// Off (no secret): HighLevel cannot reach us, so there is nothing to fire or resume.
	if (!process.env.GHL_WORKFLOW_ACTION_SECRET) return;
	await sweepWorkflowTriggers(supabase);
	// Wake scope Spaces with waiting workflow jobs; fail the jobs whose Space never came up.
	await sweepWorkflowSpaceJobs(supabase).catch(() => undefined);
	// Keep each scope's Clore and SaladCloud pool at its size, within its cap (stage 4).
	const { runWorkflowPools } = await import("./pool");
	await runWorkflowPools(supabase).catch(() => undefined);
	await resumeFinishedRuns(supabase);
}

/**
 * A queue row is about to be deleted (Reject, or queue_reject / queue_delete).
 * Fires "Video approved or rejected" with decision rejected when it was still
 * waiting. Never throws: deleting goes on whatever happens here.
 */
export async function noteQueueItemRemoved(
	supabase: SupabaseClient,
	row: { id: string; user_id: string; status: string; clip_title: string | null; pipeline_id: string | null },
	/** The account that rejected it (its email goes in the event). */
	decidedByUserId: string,
): Promise<void> {
	if (!process.env.GHL_WORKFLOW_ACTION_SECRET) return;
	try {
		const { data } = await supabase.from("users").select("email").eq("id", decidedByUserId).maybeSingle();
		const decidedBy = (data as { email?: string | null } | null)?.email ?? "";
		const event = rejectionEvent(row, decidedBy, new Date());
		if (event) await fireEventNow(supabase, event);
	} catch (e) {
		console.warn("[highlevel-workflows] rejection fire failed:", e instanceof Error ? e.message : e);
	}
}
