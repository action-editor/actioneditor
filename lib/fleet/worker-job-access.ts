/**
 * Whether a worker machine may act on one job row: write its status or
 * result, read what an earlier run saved for it, or step it on the language
 * box. Server only, pure, not in the runtime pack.
 *
 * Handing work out already runs through machine-owner.ts (pending, scheduler,
 * claim-v2). This is the same rule where a machine acts on a job by its id,
 * so a token cannot reach another user's job by naming it:
 *
 * - A user-owned machine (own GPU, desktop app, RunPod, Space, Modal) only
 *   touches its owner's jobs, and only one it holds or that nobody holds yet
 *   (one it may claim).
 * - An operator box dedicated to one user touches that user's jobs, a job
 *   pinned to it (`__instanceId`), and a job it already holds (it may have
 *   been dedicated while the job ran).
 * - A shared fleet box, or the operator's shared token naming no machine,
 *   touches any job, as before; the holder checks in each route still apply.
 */

import { isUserOwnedMachine, machineMayServeUser, type OwnerMachine, workflowHereFor } from "./machine-owner";
import { workflowJobAllowed } from "./workflow-stamp";

export interface WorkerJobRow {
	user_id?: unknown;
	args?: unknown;
	instance_id?: unknown;
}

/**
 * `ok`: go on. `refused`: not this machine's to touch. `held-elsewhere`: a
 * user-owned machine naming its owner's job that another machine holds now
 * (the route answers it as a lost job).
 */
export type WorkerJobAccess = "ok" | "refused" | "held-elsewhere";

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function pinOf(args: unknown): string {
	if (!args || typeof args !== "object" || Array.isArray(args)) return "";
	return text((args as Record<string, unknown>).__instanceId);
}

export function workerJobAccess(
	caller: { instanceId: string | null; machine: OwnerMachine | null },
	job: WorkerJobRow,
): WorkerJobAccess {
	const machine = caller.machine;
	// The operator's shared token without a machine named: as before.
	if (!machine) return "ok";
	const self = text(machine.instanceId);
	const heldBy = text(job.instance_id);
	const pinnedHere = Boolean(self) && (pinOf(job.args) === self || heldBy === self);
	const user = text(job.user_id) || null;
	// A HighLevel workflow's job: its scope's machine only (lib/fleet/workflow-stamp.ts).
	if (!workflowJobAllowed(machine, job.args, user)) return "refused";
	if (!machineMayServeUser(machine, user, { pinnedHere, workflowHere: workflowHereFor(machine, job.args, user) })) return "refused";
	if (isUserOwnedMachine(machine) && heldBy && heldBy !== self) return "held-elsewhere";
	return "ok";
}
