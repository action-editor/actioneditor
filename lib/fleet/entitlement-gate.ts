/**
 * Keep unpaid work off our fleet. `/api/worker/pending` runs every candidate
 * job through {@link gateFleetJobs} before the scheduler sees it, so a box is
 * never handed a job (or a Chrome page for a user) the owner's plan does not
 * cover. That one choke point covers every enqueue site, including ones that
 * insert into `mcp_jobs` directly.
 *
 * A job is allowed when:
 * - the box is the owner's own (their own GPU machine or Dedicated AI Machine),
 * - it is our own work borrowing the account (trend polling), or
 * - the job's owner, or the owner of the pipeline or project it runs in, has the feature, or
 * - a Free account spends one of its trial credits on it (enforced only)
 *   from {@link fleetFeatureForJob}.
 *
 * In shadow mode (`ENTITLEMENTS_ENFORCE=0`) nothing is dropped: each job
 * that would be is logged once, so the mapping can be checked against real
 * traffic first. Enforced, a denied job the user's own tab can run stays
 * pending for it; one only a machine can run fails with an upgrade error.
 *
 * Before any of that, the site's own switch (lib/site/settings.ts): a lane
 * the operator turned off never goes to a shared box, enforced or not. The
 * person's own box still takes it, and their tab when it can run it.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { entitlementsEnforced, hasFeatureFor } from "@/lib/plan/entitlements-read";
import { isSidecarTool, shouldStampComfyJob } from "@/lib/fleet/features";
import { fleetFeatureForJob, isPlatformJob, trialCreditsForJob } from "@/lib/job/requirements";
import { syncDomainOnJobEnd } from "@/lib/mcp/job-domain-sync";
import type { Feature } from "@/lib/plan/grants";
import { chargesKeyedOnContent } from "@/lib/fleet/trial-credit-ref";
import { cloudCreditsUsable, trialCoversJob } from "@/lib/plan/trial-credits";
import { FEATURE_COPY } from "@/lib/plan/upgrade-offers";
import { splitOwnKeyJobs } from "@/lib/llm/own-keys/job-gate";
import { hasWorkflowKeyArg } from "@/lib/llm/own-keys/job-tools";
import { isWorkflowMachineId, workflowJobAllowed } from "./workflow-stamp";
import { machineOwnedOrShared } from "./machine-owner";
import { laneForTool } from "@/lib/mcp/job-lanes";
import { backendServesLane } from "@/lib/site/settings";

interface GateJob {
	id?: string;
	userId: string;
	tool: string;
	args: Record<string, unknown>;
}

/** The entitlement read, swappable in tests. */
type CoverageCheck = typeof hasFeatureFor;
/** Spend trial credits on a refused job, swappable in tests. */
type TrialCheck = typeof trialCoversJob;

/** The credit spend the gate uses: a transcription's credit follows the file's content. */
const spendTrial: TrialCheck = (job) => trialCoversJob(job, { keyCharges: chargesKeyedOnContent });

/** Whether the owner has credits that may pay for the job. It spends none; what cannot be read counts as yes, and the machine's ask finds out. */
const creditsLeft: TrialCheck = async (job) =>
	!!job.id && trialCreditsForJob(job.tool, job.args, job.id) !== null && (await cloudCreditsUsable(job.userId).catch(() => true));

/** Jobs a trial credit already covers: boxes poll every few seconds. */
const TRIAL_TTL_MS = 60 * 60_000;
const trialCovered = new Map<string, number>();

async function coveredByTrial(job: GateJob, trial: TrialCheck): Promise<boolean> {
	if (!job.id) return false;
	const at = trialCovered.get(job.id);
	if (at && Date.now() - at < TRIAL_TTL_MS) return true;
	if (!(await trial(job))) return false;
	// Nothing is paid yet.
	if (trial === creditsLeft) return true;
	if (trialCovered.size > 5_000) trialCovered.clear();
	trialCovered.set(job.id, Date.now());
	return true;
}

interface GateMachine {
	instanceId: string;
	dedicatedUserId?: string | null;
	provider?: string | null;
	sharedWith?: readonly string[];
}

export interface FleetDenial {
	jobId: string | null;
	userId: string;
	tool: string;
	feature: Feature;
}

/** The person's own compute, or a Space shared with them: never our cost. */
export function boxBelongsToUser(machine: GateMachine, userId: string): boolean {
	return machineOwnedOrShared(machine, userId);
}

function idArg(args: Record<string, unknown>, key: string): string | null {
	const id = typeof args[key] === "string" ? (args[key] as string).trim() : "";
	return id || null;
}

/** One log line per job, not one per box per poll. */
const LOG_TTL_MS = 30 * 60_000;
const logged = new Map<string, number>();

function logOnce(denial: FleetDenial, instanceId: string): void {
	const key = denial.jobId ?? `${denial.userId}:${denial.tool}`;
	const now = Date.now();
	const at = logged.get(key);
	if (at && now - at < LOG_TTL_MS) return;
	if (logged.size > 5_000) logged.clear();
	logged.set(key, now);
	console.info(
		entitlementsEnforced() ? "[entitlements] denied fleet job" : "[entitlements] would deny fleet job",
		{ ...denial, instanceId },
	);
}

/**
 * Whether the job's owner may run it on a shared fleet box. A coverage read
 * that fails counts as allowed: an outage must not stop paying users' jobs.
 * A trial read that fails for an owner already known not to be covered holds
 * the job instead (`held`): it is neither handed on nor failed, and the next
 * poll asks again.
 */
export async function fleetJobAllowed(
	job: GateJob,
	machine: GateMachine,
	covered: CoverageCheck = hasFeatureFor,
	trial: TrialCheck = spendTrial,
): Promise<{ allowed: true; viaTrial?: true } | { allowed: false; feature: Feature; held?: true }> {
	if (boxBelongsToUser(machine, job.userId) || isPlatformJob(job.tool, job.args)) return { allowed: true };
	const feature = fleetFeatureForJob(job.tool, job.args);
	try {
		if (await covered(job.userId, feature, {
				pipelineId: idArg(job.args, "pipelineId"),
			})) {
			return { allowed: true };
		}
	} catch (err) {
		console.warn("[entitlements] fleet gate read failed; allowing", job.userId, err);
		return { allowed: true };
	}
	// A Free account's monthly credits, spent only once gates enforce.
	if (!entitlementsEnforced()) return { allowed: false, feature };
	try {
		if (await coveredByTrial(job, trial)) return { allowed: true, viaTrial: true };
	} catch (err) {
		console.warn("[entitlements] fleet gate trial read failed; holding the job", job.userId, err);
		return { allowed: false, feature, held: true };
	}
	return { allowed: false, feature };
}

/**
 * Split the candidates into jobs this box may be handed and jobs the owner's
 * plan does not cover. Shadow mode hands every job on and only logs.
 */
export async function splitFleetJobs<T extends GateJob>(
	jobs: T[],
	machine: GateMachine,
	covered: CoverageCheck = hasFeatureFor,
	trial: TrialCheck = spendTrial,
	/**
	 * The job's owner has their own GPU machine up that takes it (ownMachineTakes).
	 * Another box then leaves it alone: not handed on, not refused, no credit
	 * spent, so a Free account's machine runs it uncharged.
	 */
	ownerMachineTakes: (job: T) => boolean = () => false,
	/**
	 * Which jobs a box may be offered, and which of them the owner's own AI key
	 * answers (lib/llm/own-keys/job-gate.ts). A keyed job is handed on with no
	 * plan check and no credit: the box's page answers it through a one-job pass.
	 */
	ownKeyJobs: (jobs: T[]) => Promise<{ offered: T[]; keyed: Set<T> }> = splitOwnKeyJobs,
): Promise<{
	allowed: T[];
	refused: Array<{ job: T; feature: Feature; backendOff?: true }>;
	/** Allowed only because a free trial credit covers them; they queue behind paid work. */
	trialJobIds: Set<string>;
	/** Allowed jobs the owner's own AI key answers (not a HighLevel workflow's key). */
	ownKeyed: Set<T>;
}> {
	const trialJobIds = new Set<string>();
	const split = await ownKeyJobs(jobs);
	const ownKeyed = new Set([...split.keyed].filter((job) => !hasWorkflowKeyArg(job.args)));
	jobs = split.offered;
	// A HighLevel workflow's job goes to the machine its stamp names only: its scope's own, or this
	// site's for a run HighLevel's wallet pays for. No plan check, no credit, no trial (lib/fleet/workflow-stamp.ts).
	jobs = jobs.filter((job) => workflowJobAllowed(machine, job.args, job.userId));
	if (isWorkflowMachineId(machine.instanceId)) return { allowed: jobs, refused: [], trialJobIds, ownKeyed };
	jobs = jobs.filter((job) => boxBelongsToUser(machine, job.userId) || !ownerMachineTakes(job));
	const refused: Array<{ job: T; feature: Feature; backendOff?: true }> = [];
	// The site's backend does not serve this lane: no shared box takes it.
	jobs = jobs.filter((job) => {
		if (boxBelongsToUser(machine, job.userId) || isPlatformJob(job.tool, job.args)) return true;
		const lane = laneForTool(job.tool, job.args);
		if (!lane || backendServesLane(lane)) return true;
		refused.push({ job, feature: fleetFeatureForJob(job.tool, job.args), backendOff: true });
		return false;
	});
	if (jobs.length === 0) return { allowed: jobs, refused, trialJobIds, ownKeyed };
	const verdicts = await Promise.all(
		jobs.map((job) => (split.keyed.has(job) ? { allowed: true as const } : fleetJobAllowed(job, machine, covered, trial))),
	);
	const enforced = entitlementsEnforced();
	const allowed: T[] = [];
	jobs.forEach((job, i) => {
		const verdict = verdicts[i];
		if (!verdict || verdict.allowed) {
			if (verdict && "viaTrial" in verdict && job.id) trialJobIds.add(job.id);
			allowed.push(job);
			return;
		}
		// Not known to be covered and its credits unreadable: wait, unfailed.
		if (verdict.held) return;
		if (machine !== SHARED_MACHINE) {
			logOnce({ jobId: job.id ?? null, userId: job.userId, tool: job.tool, feature: verdict.feature }, machine.instanceId);
		}
		if (enforced) refused.push({ job, feature: verdict.feature });
		else allowed.push(job);
	});
	return { allowed, refused, trialJobIds, ownKeyed };
}

/** A machine that is nobody's own. */
const SHARED_MACHINE: GateMachine = { instanceId: "" };

/**
 * Of these jobs, the ones that a machine which is not their person's own has to ask for: it is given them, or its ask
 * ends them, because the plan does not cover them and only a machine can run them. The others wait for the person's
 * tab or their own machine. Nothing is spent here and no job is failed. It decides whether a machine is called, and
 * whether it may be quiet (./job-offer.ts, ./quiet-wake.ts).
 */
export async function jobsForSharedMachines<T extends GateJob>(jobs: T[], ownerMachineTakes?: (job: T) => boolean): Promise<Set<T>> {
	const { allowed, refused } = await splitFleetJobs(jobs, SHARED_MACHINE, hasFeatureFor, creditsLeft, ownerMachineTakes);
	return new Set([...allowed, ...refused.map(({ job }) => job).filter((job) => !tabCanRun(job.tool, job.args))]);
}

/** Of these jobs, the ones that no plan, credit or key of their person covers on a machine that is not their own. Nothing is spent. */
export async function uncoveredJobs<T extends GateJob>(jobs: T[], ownerMachineTakes?: (job: T) => boolean): Promise<Array<{ job: T; feature: Feature; backendOff?: true }>> {
	return (await splitFleetJobs(jobs, SHARED_MACHINE, hasFeatureFor, creditsLeft, ownerMachineTakes)).refused;
}

/** The jobs this box may be handed. */
export async function gateFleetJobs<T extends GateJob>(
	jobs: T[],
	machine: GateMachine,
	covered: CoverageCheck = hasFeatureFor,
	trial: TrialCheck = spendTrial,
): Promise<T[]> {
	return (await splitFleetJobs(jobs, machine, covered, trial)).allowed;
}

/**
 * Whether the user's own tab could still run this job. Comfy, sidecar (vision,
 * QC, room bakes, SVG) and worker-only jobs only ever run on a machine.
 */
export function tabCanRun(tool: string, args: Record<string, unknown>): boolean {
	if (args.__workerOnly === true || args.__comfyJob === true) return false;
	// A vision job the relay offered to the tab (lib/mcp/index-route.ts,
	// lib/mcp/understand-route.ts) runs there whatever the plan.
	if (args.__browserIndex === true) return true;
	if (shouldStampComfyJob(tool, args) || isSidecarTool(tool, args)) return false;
	return true;
}

/** The error of a job the site's backend does not run and the person's tab cannot. */
export const BACKEND_OFF_ERROR =
	"backend_off: This site does not run this kind of work on its own machines. Run it on your own computer or machines, or on another site (Settings → Where work runs).";

export function refusedJobError(feature: Feature): string {
	return `upgrade_required:${feature}: ${FEATURE_COPY[feature].title} needs a paid plan, and this job can't run in your browser tab. Upgrade to run it.`;
}

/**
 * Fail refused jobs nothing else could run, instead of leaving them queued
 * until they time out. A job the user's tab can run stays pending for it.
 */
export async function failRefusedJobs(
	supabase: SupabaseClient,
	refused: Array<{ job: GateJob; feature: Feature; backendOff?: true }>,
): Promise<number> {
	let failed = 0;
	for (const { job, feature, backendOff } of refused) {
		if (!job.id || tabCanRun(job.tool, job.args)) continue;
		const error = backendOff ? BACKEND_OFF_ERROR : refusedJobError(feature);
		const { data } = await supabase
			.from("mcp_jobs")
			.update({ status: "error", error, updated_at: new Date().toISOString() })
			.eq("id", job.id)
			.eq("status", "pending")
			.select("id")
			.maybeSingle();
		if (!data) continue;
		failed++;
		await syncDomainOnJobEnd(
			supabase,
			{ id: job.id, tool: job.tool, user_id: job.userId, args: job.args },
			{ status: "error", error },
		);
	}
	return failed;
}

/** Users whose editor sessions may open on this box: cloud editing is `cloud_compute`. */
export async function gateFleetUsers<T extends { userId: string; pipelineId?: string | null }>(
	rows: T[],
	machine: GateMachine,
	covered: CoverageCheck = hasFeatureFor,
): Promise<T[]> {
	if (rows.length === 0) return rows;
	const enforced = entitlementsEnforced();
	const out: T[] = [];
	for (const row of rows) {
		if (boxBelongsToUser(machine, row.userId)) {
			out.push(row);
			continue;
		}
		let allowed = true;
		try {
			allowed = await covered(row.userId, "cloud_compute", { pipelineId: row.pipelineId });
		} catch {
			allowed = true;
		}
		if (!allowed) {
			logOnce(
				{ jobId: null, userId: row.userId, tool: "editor_session", feature: "cloud_compute" },
				machine.instanceId,
			);
			if (enforced) continue;
		}
		out.push(row);
	}
	return out;
}
