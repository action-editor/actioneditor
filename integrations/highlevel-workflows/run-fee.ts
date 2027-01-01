/**
 * What the run of a workflow itself costs (lib/site/workflow-price-table.ts runFee): once, however many steps of this
 * site are in it, and whatever they run on, so also on the location's or its agency's own machines and keys, and at an
 * agency that never turned paid runs on. What a step uses of this site has its own price beside it (paid.ts). Server only.
 *
 * It is written down when a step of ours is done, in the call (actions.ts) or once its job has ended (resume.ts), and the
 * database says whether that is a new run (charge_workflow_run). From then on it is a charge like that of a paid step: sent, tried
 * again and given back by settle.ts, and listed in /admin.
 *
 * It never stops a step, and none waits for the wallet because of it: a location whose wallet is empty goes on. That charge
 * is owed then, and no other is written down for the location until it went through, or was let go after a week (settle.ts).
 */

import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { olderDatabase } from "@/lib/site/paid-runs";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { runFee, stepOfAction } from "@/lib/site/workflow-price-table";
import { actionDef } from "./catalog";
import { worthCharging } from "./job-outcome";
import { text, translationWork } from "./logic";
import { insist } from "./paid-run";
import { paidMonth } from "./paid-store";
import type { LocationAccounts } from "./store";

/** A step of ours that is done. */
export interface DoneStep {
	action: string;
	/** What it was filled in with. */
	data: Record<string, unknown>;
	/** What HighLevel sent with the call: the contact, the workflow and, if it gives one, the number of the run. */
	extras: Record<string, unknown>;
	location: Pick<LocationAccounts, "locationId" | "companyId" | "shared">;
}

/**
 * Whether a step that is done counts for its workflow run. One that only tells how things stand does not, nor one that had
 * nothing to do. `result`: what its tool answered, in the call or once its job had ended: one that found nothing does not
 * count either, as with the price of a paid step. A source that was added does, whatever its transcript came to.
 */
export function countsForRun(step: Pick<DoneStep, "action" | "data">, result?: unknown): boolean {
	if (!actionDef(step.action) || actionDef(step.action)?.free) return false;
	if (step.action === "translate" && translationWork(step.data).languages.length === 0) return false;
	return result === undefined || step.action === "add_source" || !stepOfAction(step.action) || worthCharging(step.action, result).ok;
}

/** The steps that are one run: the same contact in the same workflow. The database says for how long. Without a contact or a workflow, those that have none either. */
export function runKeyOf(extras: Record<string, unknown>): string {
	return createHash("sha256").update(JSON.stringify(["run", text(extras.workflowId), text(extras.contactId)])).digest("hex");
}

/**
 * Write down what the run of this step's workflow costs, unless it is written down already. Never throws: the step is
 * done, and its contact goes on whatever becomes of this.
 */
export async function chargeWorkflowRun(supabase: SupabaseClient, step: DoneStep, result?: unknown): Promise<void> {
	const { locationId, companyId, shared } = step.location;
	// HighLevel charges none without an agency, and the shared location's wallet is this site's own.
	if (!companyId || shared) return;
	try {
		if (!countsForRun(step, result)) return;
		await refreshSiteSettings();
		const fee = runFee(siteSettings());
		if (!fee) return;
		const run = {
			p_id: randomUUID(),
			p_company: companyId,
			p_location: locationId,
			p_key: runKeyOf(step.extras),
			p_run: text(step.extras.statusId) || null,
			p_micros: fee.micros,
			p_meter: fee.meterId,
		};
		await insist(async () => {
			const { error } = await supabase.rpc("charge_workflow_run", run);
			// An older database has no such charge, and /admin says so.
			if (error && !olderDatabase(error)) throw new Error(error.message);
		});
	} catch (e) {
		console.warn("[highlevel-workflows] a workflow run's own price not written down:", e instanceof Error ? e.message : e);
	}
}

/** The price of a workflow run, as the HighLevel settings page shows it. */
export interface RunPriceView {
	micros: number;
	/** For the agency's admins: the runs of this calendar month (UTC) at all its locations, and what they come to. Null: for somebody else, or when it could not be read. */
	month: { runs: number; micros: number } | null;
}

/** Null: workflow runs cost nothing themselves here, or not at this location. */
export async function loadRunPrice(supabase: SupabaseClient, { companyId, shared }: DoneStep["location"], admin: boolean): Promise<RunPriceView | null> {
	await refreshSiteSettings();
	const fee = runFee(siteSettings());
	if (!fee || !companyId || shared) return null;
	const month = admin
		? await paidMonth(supabase, companyId).catch((e) => {
				console.warn("[highlevel-workflows] this month's workflow runs not read:", e instanceof Error ? e.message : e);
				return null;
			})
		: null;
	return { micros: fee.micros, month: month && { runs: month.runs, micros: month.runsMicros } };
}
