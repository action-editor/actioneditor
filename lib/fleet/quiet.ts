/**
 * When an idle machine may stop asking for work, and which jobs keep it asking.
 * Pure (no I/O). lib/fleet/quiet-wake.ts reads, writes and calls by these rules.
 *
 * A machine with nothing to do says so when it asks (`quiet=1`, `up=<seconds since it
 * started>`). The answer may carry `quietMs`: the machine then sends nothing for that long,
 * unless the site calls it (POST /control/wake) or something on it changes. Its row keeps the
 * end of that time (`quiet_until`), and until then it counts as up. A machine that does not
 * say `quiet=1` is answered as if none of this existed.
 */

import { isQwen38TextTool, isSidecarTool } from "@/lib/fleet/features";
import { filterRowsForMachine, isUserOwnedMachine, machineOwnedOrShared, type OwnerMachine } from "@/lib/fleet/machine-owner";
import { type PendingScan, pendingScansForMachine, rowInScans } from "@/lib/fleet/pending-scan";
import { softPinReleased } from "@/lib/fleet/retry-pin";
import { isSaladTranscribeTool } from "@/lib/fleet/transcribe-replica";
import type { MachineView } from "@/lib/fleet/types";
import { isWorkflowMachineId } from "@/lib/fleet/workflow-stamp";
import { isPinnedToDevice, isPinnedToRealm, pinnedToOtherBox } from "@/lib/mcp/editor-session";
import { BOX_GRACE_MS, runnerKindForMachine, runnerKindsFor, TAB_OFFER_GRACE_MS } from "@/lib/mcp/job-lanes";

/** How long an idle machine that the site can call is quiet. */
export const QUIET_MS = 5 * 60_000;

/** How long one that the site cannot call is quiet: a job waits there for its next ask. */
export const QUIET_UNREACHED_MS = 60_000;

/** The shortest time granted, however soon something is due by the clock. */
export const QUIET_LEAST_MS = 15_000;

/** What these rules read of a machine. A MachineView fits. */
export type QuietMachine = OwnerMachine & Pick<MachineView, "provider" | "imageTag" | "imageFamily" | "llmTier">;

/** What these rules read of an `mcp_jobs` row. */
export interface JobRow {
	id?: unknown;
	user_id?: unknown;
	tool?: unknown;
	args?: unknown;
	created_at?: unknown;
	/** The person's own AI key answers it (quiet-wake.ts withOwnKeys). */
	ownKeyAnswers?: unknown;
	/** No machine but the person's own is given it (quiet-wake.ts withPlans). */
	ownMachinesOnly?: unknown;
}

function timeOf(v: unknown): number {
	return v ? Date.parse(String(v)) || 0 : 0;
}

/** When a machine was last heard of (epoch ms, 0 for never): its last report, or now while it is quiet because it was told to be. */
export function lastHeardAt(row: { last_seen_at?: unknown; quiet_until?: unknown }, now: number): number {
	const seen = timeOf(row.last_seen_at);
	const until = timeOf(row.quiet_until);
	return until > seen ? Math.max(seen, Math.min(now, until)) : seen;
}

/**
 * Whether a call of the site has reached this machine since it started: before that, its address may
 * have been another computer's. The address of a SaladCloud group is answered by any machine of the
 * group, so it shows nothing about one of them.
 */
export function reachedSinceStart(machine: Pick<MachineView, "provider" | "reachedAt">, upMs: number, now: number): boolean {
	return machine.provider !== "salad" && machine.reachedAt != null && machine.reachedAt >= now - upMs;
}

/** How long to grant. `nextDueAt`: when the next work is due that only traffic starts, or null. */
export function quietMsFor(opts: { reached: boolean; nextDueAt: number | null; now: number }): number {
	const most = opts.reached ? QUIET_MS : QUIET_UNREACHED_MS;
	return opts.nextDueAt === null ? most : Math.max(QUIET_LEAST_MS, Math.min(most, opts.nextDueAt - opts.now));
}

/**
 * Whether a waiting job may go to a machine yet. A tab of the person's own goes first: it has 15 s for a
 * job it could run, and 45 s for a vision index offered to it (`__browserIndex`), because a tab busy
 * with other work asks late. A job only a machine runs waits for no tab. A CLIP search, or a job on a
 * plan without cloud processing (`__tabOnly`), is the tab's or nobody's.
 */
export function tabsTurnIsOver(row: JobRow, now: number): boolean {
	const created = Date.parse(String(row.created_at ?? ""));
	const args = (row.args ?? {}) as Record<string, unknown>;
	if (args.__tabOnly === true) return false;
	if (args.__browserIndex === true) return !Number.isFinite(created) || created < now - TAB_OFFER_GRACE_MS;
	if (!Number.isFinite(created) || created < now - BOX_GRACE_MS) return true;
	return (
		args.__workerOnly === true ||
		args.__comfyJob === true ||
		args.__sidecarJob === true ||
		isSidecarTool(String(row.tool ?? ""), args)
	);
}

/** The scans of the waiting jobs this machine makes when it asks (lib/fleet/pending-scan.ts). */
export function scansOf(machine: QuietMachine): PendingScan[] {
	const { imageTag, imageFamily, llmTier } = machine;
	return pendingScansForMachine({ imageTag, imageFamily, llmTier }, { userOwned: isUserOwnedMachine(machine), workflow: isWorkflowMachineId(machine.instanceId) });
}

/**
 * Whether the machine may be given this job when it asks: one of its scans brings it, it may be handed
 * that person's work, and machines of its kind run the job. A scan goes by the tool alone and brings
 * jobs for other kinds too (lib/mcp/job-lanes.ts runnerKindsFor). The kind does not matter for a job
 * of an open edit, which is for the page that holds the edit, whatever machine it is on. Nor for a
 * transcript, or for clip ideas and social copy that the person's own AI key answers: a person's own
 * light machine takes all of its owner's (scheduler.ts), and the table names it only for the ones held
 * for it. The two stamps that keep a job from pages are left out: a machine is given it all the same.
 */
export function takesJob(machine: QuietMachine, row: JobRow): boolean {
	if (!rowInScans(scansOf(machine), row) || filterRowsForMachine(machine, [row]).length === 0) return false;
	const args = (row.args ?? {}) as Record<string, unknown>;
	const tool = String(row.tool ?? "");
	const kind = runnerKindForMachine(machine);
	if (kind === null || isPinnedToRealm(args) || isSaladTranscribeTool(tool)) return true;
	if (row.ownKeyAnswers === true && isUserOwnedMachine(machine)) return true;
	return runnerKindsFor(tool, { ...args, __comfyJob: undefined, __sidecarJob: undefined }).includes(kind);
}

/**
 * Whether a job is for the page that has its edit open, in a tab or on a machine. That page was online when the job
 * was written (lib/mcp/relay.ts) and asks by itself, and no machine is given the job. Background work is not held to a page.
 */
export function forAnOpenPage(tool: string, args: Record<string, unknown>): boolean {
	return isPinnedToDevice(args) && (args.__background !== true || isQwen38TextTool(tool));
}

/**
 * Whether a waiting job is one this machine could be given, now or once a tab's time for it is over.
 * It keeps the machine asking, and it is what a quiet machine is called for. Both go by this one
 * rule: with two, a machine could be called for a job, find nothing, and go quiet again each time.
 */
export function waitsFor(machine: QuietMachine, row: JobRow, now: number): boolean {
	const args = (row.args ?? {}) as Record<string, unknown>;
	const tool = String(row.tool ?? "");
	// None of them is ever a machine's (app/api/worker/pending/route.ts).
	if (args.__tabOnly === true || tool === "look_plan_ideas" || forAnOpenPage(tool, args)) return false;
	if (row.ownMachinesOnly === true && !machineOwnedOrShared(machine, String(row.user_id ?? ""))) return false;
	if (pinnedToOtherBox(args, machine.instanceId) && !softPinReleased({ tool, args, createdAt: Date.parse(String(row.created_at ?? "")) }, now)) {
		return false;
	}
	return takesJob(machine, row);
}
