/**
 * Whose work a machine may see. Server only, pure (no I/O), not in the runtime pack.
 *
 * Two kinds of worker rows carry `dedicated_user_id`:
 *
 * - A user-owned machine: the person's own AWS GPU machine or desktop app
 *   (provider `own_gpu`, ids `gpu-aws-…` / `gpu-desktop-…`, lib/fleet/own-gpu.ts)
 *   or their own RunPod pod, Hugging Face Space or Modal app (providers
 *   `runpod` / `hf_space` / `modal`, lib/fleet/own-cloud.ts). The person holds
 *   the machine's control token, so anything handed to it is handed to them.
 *   It receives only items whose user is its owner, pins included. A
 *   user-owned row with no owner receives nothing. One exception: a Hugging
 *   Face Space its owner shared also takes the jobs held for it (pinned) of a
 *   person who accepted that (`sharedWith`, lib/fleet/shared-space.ts).
 * - An operator box dedicated to one user (worker_dedicate, lib/fleet/dedicated-assign.ts).
 *   The operator holds its token. It receives its owner's items, plus a job
 *   the operator pinned to that very box (a fleet test, `__instanceId`), as
 *   the scheduler has always allowed.
 *
 * A row with neither is a shared fleet box and may serve anyone.
 *
 * A HighLevel workflow machine (id `wf-…`, lib/fleet/workflow-stamp.ts) is an
 * agency's or a location's own Space. It has no owner: it receives only items
 * of a job a workflow queued for it, proved by the job's signed stamp
 * (`workflowHere`), and a job so stamped is never handed to any other machine.
 *
 * Every place that hands a machine work or credentials (jobs, editor sessions
 * and their authorize URLs, orphan adoption, upload URLs) runs through
 * {@link machineMayServeUser}. The heartbeat uses {@link heartbeatIdentityColumns}
 * so a user-owned machine cannot change what it is.
 */

import { familyFromTag, type ImageFamily } from "./image-family";
import { isOwnCloudProvider } from "./own-cloud-hosts";
import { isOwnGpuInstanceId, OWN_GPU_IMAGE_TAG, OWN_GPU_PROVIDER } from "./own-gpu";
import { isWorkflowMachineId, isWorkflowPoolId, machineInWorkflowTarget, workflowJobAllowed, workflowMachineOf } from "./workflow-stamp";

export interface OwnerMachine {
	instanceId: string;
	provider?: string | null;
	dedicatedUserId?: string | null;
	/** A Space only: the people it is shared with now (lib/fleet/shared-space.ts withSpaceBorrowers). */
	sharedWith?: readonly string[];
}

/** The person holds this machine's token: their AWS GPU, desktop app, RunPod pod, Space or Modal app. */
export function isUserOwnedMachine(machine: Pick<OwnerMachine, "instanceId" | "provider">): boolean {
	return (
		machine.provider === OWN_GPU_PROVIDER ||
		isOwnCloudProvider(machine.provider) ||
		isOwnGpuInstanceId(machine.instanceId ?? "")
	);
}

function ownerOf(machine: OwnerMachine): string | null {
	const id = typeof machine.dedicatedUserId === "string" ? machine.dedicatedUserId.trim() : "";
	return id || null;
}

/** A Space its owner shared with this person, who chose to use it. */
export function machineSharedWith(machine: Pick<OwnerMachine, "provider" | "sharedWith">, userId: string | null | undefined): boolean {
	return machine.provider === "hf_space" && !!userId && machine.sharedWith?.includes(userId) === true;
}

/** The person's own machine, or a Space shared with them: what runs there costs this site nothing. */
export function machineOwnedOrShared(machine: Pick<OwnerMachine, "provider" | "dedicatedUserId" | "sharedWith">, userId: string | null | undefined): boolean {
	return !!machine.dedicatedUserId && (machine.dedicatedUserId === userId || machineSharedWith(machine, userId));
}

/**
 * Whether this machine may be handed an item (job, editor session, authorize
 * or upload URL) of `userId`. `pinnedHere`: the item names this machine
 * itself (`__instanceId`); only an operator box and a shared Space honour that.
 */
export function machineMayServeUser(
	machine: OwnerMachine,
	userId: string | null | undefined,
	opts: { pinnedHere?: boolean; workflowHere?: boolean } = {},
): boolean {
	if (isWorkflowMachineId(machine.instanceId)) return opts.workflowHere === true;
	const owner = ownerOf(machine);
	const user = typeof userId === "string" ? userId.trim() : "";
	if (isUserOwnedMachine(machine)) {
		return owner != null && (user === owner || (opts.pinnedHere === true && machineSharedWith(machine, user)));
	}
	if (!owner) return true;
	return user === owner || opts.pinnedHere === true;
}

/** True when this machine serves one user only (user-owned or dedicated), or a workflow machine. */
export function machineServesOwnerOnly(machine: OwnerMachine): boolean {
	return isWorkflowMachineId(machine.instanceId) || isUserOwnedMachine(machine) || ownerOf(machine) != null;
}

/** A job a workflow queued for this very machine, by its verified stamp. */
export function workflowHereFor(machine: Pick<OwnerMachine, "instanceId">, args: unknown, userId: string | null | undefined): boolean {
	return isWorkflowMachineId(machine.instanceId) && machineInWorkflowTarget(machine.instanceId, workflowMachineOf(args, userId));
}

/** What a job's stamp names when this workflow machine may take it: the machine, or the pool it is in (`<pool>-<suffix>`). */
export function workflowTargetsOf(instanceId: string): string[] {
	const pool = instanceId.replace(/-[^-]+$/, "");
	return isWorkflowPoolId(pool) ? [instanceId, pool] : [instanceId];
}

/**
 * Whether the machine `other` may take jobs the machine `instanceId` is offered, going by workflow
 * stamps alone. A workflow machine's jobs: only that machine and the rest of its pool. Any other
 * machine's: every machine but the workflow ones.
 */
export function sharesWorkWith(instanceId: string | null | undefined, other: string | null | undefined): boolean {
	if (!instanceId || !isWorkflowMachineId(instanceId)) return !isWorkflowMachineId(other);
	return workflowTargetsOf(instanceId).some((target) => machineInWorkflowTarget(other ?? "", target));
}

function pinOf(args: unknown): string | null {
	const v = (args as Record<string, unknown> | null | undefined)?.__instanceId;
	return typeof v === "string" && v.trim() ? v.trim() : null;
}

/**
 * The items this machine may be handed. `args` (a job's) is read for the pin
 * an operator box honours; items without args count as unpinned.
 */
export function filterForMachine<T extends { userId: string; args?: unknown }>(
	machine: OwnerMachine,
	items: readonly T[],
): T[] {
	const allowed = items.filter((item) => workflowJobAllowed(machine, item.args, item.userId));
	if (!machineServesOwnerOnly(machine)) return allowed;
	return allowed.filter((item) =>
		machineMayServeUser(machine, item.userId, {
			pinnedHere: pinOf(item.args) === machine.instanceId,
			workflowHere: workflowHereFor(machine, item.args, item.userId),
		}),
	);
}

/** Same rule over raw `mcp_jobs` rows (`user_id`, `args`). */
export function filterRowsForMachine<T extends { user_id?: unknown; args?: unknown }>(
	machine: OwnerMachine,
	rows: readonly T[],
): T[] {
	const userOf = (row: T) => (typeof row.user_id === "string" ? row.user_id : null);
	const allowed = rows.filter((row) => workflowJobAllowed(machine, row.args, userOf(row)));
	if (!machineServesOwnerOnly(machine)) return allowed;
	return allowed.filter((row) =>
		machineMayServeUser(machine, userOf(row), {
			pinnedHere: pinOf(row.args) === machine.instanceId,
			workflowHere: workflowHereFor(machine, row.args, userOf(row)),
		}),
	);
}

/** The family a user-owned machine is, fixed when its row is made. */
function fixedFamily(machine: Pick<OwnerMachine, "instanceId" | "provider">): ImageFamily | null {
	// A RunPod pod, Space or Modal app runs the browser-editor image (upsertOwnCloudWorker).
	if (isOwnCloudProvider(machine.provider)) return "browser-editor";
	// An AWS GPU machine or the desktop app: tag `own-gpu`, no family (aws-gpu-link, desktop-gpu-link).
	return null;
}

/**
 * The `image_tag` / `image_family` columns a heartbeat may write.
 *
 * A fleet box reports what it is, as before. A user-owned machine cannot
 * change it: an AWS GPU or desktop row stays tag `own-gpu` with no family,
 * and an own cloud row stays the browser-editor family (a tag from that
 * family is kept as a label, so an image roll still resets capabilities).
 * A row that was changed before this rule is put back.
 *
 * `tag` is what the heartbeat should treat as the reported tag (null: none).
 */
export function heartbeatIdentityColumns(
	existing: { instanceId: string; provider?: string | null; imageTag?: string | null; imageFamily?: string | null },
	reported: { imageTag?: string | null; family?: ImageFamily | null },
): { columns: { image_tag?: string | null; image_family?: ImageFamily | null }; tag: string | null; family: ImageFamily | null } {
	const reportedTag = (reported.imageTag ?? "").trim() || null;
	if (!isUserOwnedMachine(existing)) {
		const columns: { image_tag?: string | null; image_family?: ImageFamily | null } = {};
		if (reportedTag) columns.image_tag = reportedTag;
		if (reported.family) columns.image_family = reported.family;
		return { columns, tag: reportedTag, family: reported.family ?? null };
	}
	const family = fixedFamily(existing);
	const columns: { image_tag?: string | null; image_family?: ImageFamily | null } = {};
	if ((existing.imageFamily ?? null) !== family) columns.image_family = family;
	if (family == null) {
		// AWS GPU / desktop: always the own-gpu tag.
		if ((existing.imageTag ?? null) !== OWN_GPU_IMAGE_TAG) columns.image_tag = OWN_GPU_IMAGE_TAG;
		return { columns, tag: null, family: null };
	}
	const tag = reportedTag && familyFromTag(reportedTag) === family ? reportedTag : null;
	if (tag) {
		columns.image_tag = tag;
	} else if (existing.imageTag && familyFromTag(existing.imageTag) !== family) {
		// A tag from another family (transcribe, vision) on a user's machine: drop it.
		columns.image_tag = null;
	}
	return { columns, tag, family };
}
