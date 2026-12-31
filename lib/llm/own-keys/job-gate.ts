/**
 * Whose queued language jobs the account's own AI key answers.
 *
 * Two readers: the fleet gate (lib/fleet/entitlement-gate.ts), so a job a key
 * answers is offered with no plan or credit check, and the relay and offload routes, which
 * ask before they queue. The account is always the job's own `user_id`: never
 * a pipeline owner, a team or `storage_pool_owner_id`.
 *
 * Server only. Nothing here opens a key: it reads which use has a provider
 * and whether that provider's key is stored and not refused.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { canSeal } from "@/lib/credentials/seal";
import { hasWorkflowMachineArg } from "@/lib/fleet/workflow-stamp";
import { getServiceSupabase } from "@/lib/supabase/service";
import { ownKeyChoicesFor } from "./index";
import { hasWorkflowKeyArg, ownKeyUseForTool } from "./job-tools";
import type { OwnKeyUse } from "./uses";

/** Boxes poll every few seconds: one read per account and use serves them all for this long. */
const GATE_TTL_MS = 15_000;
const seen = new Map<string, { at: number; answers: boolean }>();

/** Tests: forget what the gate remembered. */
export function forgetOwnKeyGate(): void {
	seen.clear();
}

/** Whether this account's key answers this queued tool right now. Read fresh, no memory. */
export async function ownKeyAnswersTool(db: SupabaseClient, userId: string, tool: string): Promise<boolean> {
	const use = ownKeyUseForTool(tool);
	if (!use || !userId || !canSeal()) return false;
	return (await ownKeyChoicesFor(db, [userId], use)).has(userId);
}

type GateJob = { userId: string; tool: string; args: Record<string, unknown> };

/**
 * The fleet gate's read of own keys: the jobs a box may be offered at all, and
 * which of them a key answers. A HighLevel workflow's key job is offered for
 * clip ideas and social copy only when it also names a workflow machine
 * (`__workflowMachine`: its scope's own or, for a paid run, this site's; the
 * fleet gate then lets only that machine take it), and is always keyed: that
 * machine's page gets the workflow key's one-job pass, and fails the job
 * without one (W2). One with no machine stamp is offered to nobody. One with a
 * machine stamp and no key is offered and never keyed: that machine's own model
 * writes it (lib/fleet/own-machine-language.ts), not the key of the person whose
 * account the job is in. A job a
 * person's key answers is offered like any other: the box runs it in the
 * person's page and sends each prompt through a one-job pass, so it is
 * neither refused nor charged: no plan is checked and no credit is spent. A
 * read that fails marks no person's job keyed, as before keys existed.
 */
export async function splitOwnKeyJobs<T extends GateJob>(jobs: T[], db?: SupabaseClient): Promise<{ offered: T[]; keyed: Set<T> }> {
	// A HighLevel workflow's job is offered only for a kind of work its key answers on a page
	// (clip ideas, social copy), and only with a stamp for a workflow machine, which the fleet
	// gate checks next (workflowJobAllowed): with none, no machine is offered it. It is keyed
	// whatever its stamp says: the page is handed the workflow key's pass, or none, and without
	// one the page fails the job (W2). No model on a machine answers it.
	const workflow = (job: T) => hasWorkflowKeyArg(job.args);
	const offered = jobs.filter((job) => !workflow(job) || (ownKeyUseForTool(job.tool) !== null && hasWorkflowMachineArg(job.args)));
	const workflowJobs = offered.filter(workflow);
	const keyed = offered.filter((job) => !workflow(job) && !hasWorkflowMachineArg(job.args) && ownKeyUseForTool(job.tool) !== null);
	if (keyed.length === 0 || !canSeal()) return { offered, keyed: new Set(workflowJobs) };
	const now = Date.now();
	const ask = new Map<OwnKeyUse, Set<string>>();
	for (const job of keyed) {
		const use = ownKeyUseForTool(job.tool) as OwnKeyUse;
		const known = seen.get(`${use}:${job.userId}`);
		if (known && now - known.at < GATE_TTL_MS) continue;
		if (!ask.has(use)) ask.set(use, new Set());
		ask.get(use)?.add(job.userId);
	}
	try {
		const client = ask.size > 0 ? (db ?? getServiceSupabase()) : null;
		for (const [use, users] of ask) {
			const answers = await ownKeyChoicesFor(client as SupabaseClient, [...users], use);
			if (seen.size > 5_000) seen.clear();
			for (const userId of users) seen.set(`${use}:${userId}`, { at: now, answers: answers.has(userId) });
		}
	} catch (err) {
		console.warn("[own-keys] job gate read failed; these jobs are checked as usual", err instanceof Error ? err.message : "unknown error");
		return { offered, keyed: new Set(workflowJobs) };
	}
	return {
		offered,
		keyed: new Set([
			...workflowJobs,
			...keyed.filter((job) => seen.get(`${ownKeyUseForTool(job.tool) as OwnKeyUse}:${job.userId}`)?.answers === true),
		]),
	};
}
