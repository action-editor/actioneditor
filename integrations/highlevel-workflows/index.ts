/**
 * HighLevel workflow triggers and actions.
 * Server only. Core reaches it here: the job upkeep runs the sweep, the
 * resumes and the charges for paid runs on traffic (lib/fleet/upkeep.ts), the
 * queue reports what somebody approved or rejected, and the app's HighLevel webhook
 * forgets an uninstalled location.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isHouseMachineId, isWorkflowPoolId } from "@/lib/fleet/workflow-stamp";
import { aiServiceFailed } from "./backend-store";
import { approvalEvent, type DecidedRow, rejectionEvent, type WorkflowEvent } from "./logic";
import { resumeAnsweredRuns, resumeFinishedRuns } from "./resume";
import type { WaySale } from "./sale";
import type { Sold, SoldText } from "./sold-translation";
import { sweepWorkflowSpaceJobs, wakeWorkflowSpace } from "./space";
import { fireEventNow, sweepWorkflowTriggers } from "./sweep";

export { completeWithWorkflowKey, workflowKeyLabel, workflowKeyModel } from "./backend-store";
export { isWorkflowLinkCode, linkWorkflowSpace, noMachineText, workflowSpaceAddress, workflowSpaceToken } from "./space";
export { linkPoolReplica } from "./pool";
export { forgetLocation, sharedLocationAllowed } from "./store";
export { WORKFLOW_SAVE_BUCKET, workflowSaveBucket, workflowSaveCredentials } from "./save";
export { type RemoteKeys, linkKeyToWorkflow, unlinkLostKeys, type WorkflowKeysView, workflowKeysForPage } from "./keys";
export { settlePaidRuns } from "./settle";
export { LANGUAGE_CHOICES } from "./catalog";
export { PAID_LIMITS } from "./paid";
export type { DecidedRow } from "./logic";
export type { NotSold, RunSale, WaySale } from "./sale";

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
 * A text translated by this site, for a run sold in another way than HighLevel's workflows (lib/site/paid-ways.ts,
 * ./actions.ts). It counts for nobody when each language that is missing is missing because an AI's service did not
 * work. Loaded on the call, like the one above.
 */
export async function translateOnHouse(supabase: SupabaseClient, run: SoldText): Promise<Sold> {
	const actions = await import("./actions");
	/** For each language that gave no text. */
	const down: boolean[] = [];
	const done = await actions.translateOnHouse(supabase, run, (ref, input, target, source) =>
		actions.translateWithKey(supabase, ref, input, target, source).catch((e: unknown) => {
			down.push(aiServiceFailed(e));
			throw e;
		}),
	);
	return "refusal" in done && down.length > 0 && down.every(Boolean) ? { ...done, countsFor: "nobody" } : done;
}

/** Whether the runs of a way other than HighLevel's can be sold right now, and for how much (./sale.ts). Loaded on the call: it reaches every payment method. */
export async function waySale(way: string, database: () => SupabaseClient, fresh?: boolean): Promise<WaySale> {
	const sale = await import("./sale");
	return sale.waySale(way, database, fresh);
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

/** When this server last looked after a pool because of a job, and how soon it does so again: the time before saw a job waiting too. */
const lastStart = new Map<string, number>();
const START_EVERY_MS = 10_000;

/**
 * A step's job waits for `target` and no machine of it is up to be called: wakes that Space, or rents or
 * starts a machine of that pool, within its sizes and cap. Upkeep does both too, but only at its next pass.
 * When a rental for one of this site's own accounts is refused, the steps there go on to another (house.ts).
 */
export async function startWorkflowMachine(supabase: SupabaseClient, target: string, now = Date.now()): Promise<void> {
	if (!isWorkflowPoolId(target)) return void (await wakeWorkflowSpace(supabase, target, now));
	if (Math.abs(now - (lastStart.get(target) ?? 0)) < START_EVERY_MS) return;
	lastStart.set(target, now);
	const { runWorkflowPools } = await import("./pool");
	await runWorkflowPools(supabase, now, {}, target);
	if (isHouseMachineId(target)) await (await import("./house")).moveHouseJobs(supabase, now, { target });
}

/** Which of this site's Hugging Face accounts pays for a cloned voice of a paid run (house.ts). Loaded on the call: few steps need it. */
export async function houseCard(supabase: SupabaseClient, space: string, out: readonly string[]): Promise<{ token: string; account: string } | null> {
	return (await import("./house")).houseCard(supabase, space, out);
}

/** One upkeep pass: fire new events, then resume steps whose jobs ended and look after the machines. `began`: when the upkeep it is part of did. */
export async function runWorkflowUpkeep(supabase: SupabaseClient, began = Date.now()): Promise<void> {
	// Off (no secret): HighLevel cannot reach us, so there is nothing to fire or resume.
	if (!process.env.GHL_WORKFLOW_ACTION_SECRET) return;
	// Each part on its own: a contact held at a finished step goes on whatever happened before it here.
	await sweepWorkflowTriggers(supabase).catch((e) => console.warn("[highlevel-workflows] triggers not read:", e instanceof Error ? e.message : e));
	// Side by side: the host ends a pass after 30 seconds, and a contact does not wait for a machine to be rented.
	await Promise.all([
		...[resumeFinishedRuns, resumeAnsweredRuns].map((resume) =>
			resume(supabase, Date.now(), undefined, began).catch((e) => console.warn("[highlevel-workflows] held steps not read:", e instanceof Error ? e.message : e)),
		),
		keepMachines(supabase),
		import("./sold-translation")
			.then((m) => m.clearSoldJobs(supabase))
			.catch((e) => console.warn("[highlevel-workflows] jobs of sold runs not cleared:", e instanceof Error ? e.message : e)),
	]);
}

async function keepMachines(supabase: SupabaseClient): Promise<void> {
	// First: a step of this site's own that goes on to another account needs no machine at the one it leaves.
	await import("./house")
		.then((m) => m.moveHouseJobs(supabase))
		.catch((e) => console.warn("[highlevel-workflows] steps at this site's own machines not looked at:", e instanceof Error ? e.message : e));
	await Promise.all([
		// Wake scope Spaces with waiting workflow jobs; fail the jobs whose Space never came up.
		sweepWorkflowSpaceJobs(supabase).catch((e) => console.warn("[highlevel-workflows] Space upkeep failed:", e instanceof Error ? e.message : e)),
		// Keep each scope's Clore and SaladCloud pool at its size, within its cap (stage 4).
		import("./pool")
			.then((m) => m.runWorkflowPools(supabase))
			.catch((e) => console.warn("[highlevel-workflows] machine upkeep failed:", e instanceof Error ? e.message : e)),
	]);
}

/**
 * Fires "Video approved or rejected". `decidedBy`: the account that decided; its email goes in the event.
 * Never throws: what was decided goes on whatever happens here.
 */
async function noteDecision(supabase: SupabaseClient, decidedBy: string, decided: (email: string) => WorkflowEvent | null): Promise<void> {
	if (!process.env.GHL_WORKFLOW_ACTION_SECRET) return;
	try {
		const { data } = await supabase.from("users").select("email").eq("id", decidedBy).maybeSingle();
		const event = decided((data as { email?: string | null } | null)?.email ?? "");
		if (event) await fireEventNow(supabase, event);
	} catch (e) {
		console.warn("[highlevel-workflows] decision on a video not fired:", e instanceof Error ? e.message : e);
	}
}

/** A queue row is about to be deleted (Reject, or queue_reject / queue_delete): a rejection when it was still waiting. */
export function noteQueueItemRemoved(supabase: SupabaseClient, row: DecidedRow, decidedBy: string): Promise<void> {
	return noteDecision(supabase, decidedBy, (email) => rejectionEvent(row, email, new Date()));
}

/**
 * A person's yes let a video out of review: Approve in the app, or an AI app that passes it on (lib/mcp/approval.ts).
 * `before`: the row as it was. Called once the video has its time, which a workflow this starts may want to change.
 * Auto post lets videos out without asking anybody, so it does not call this.
 */
export function noteQueueItemApproved(supabase: SupabaseClient, before: DecidedRow, decidedBy: string): Promise<void> {
	return noteDecision(supabase, decidedBy, (email) => approvalEvent(before, email, new Date()));
}
