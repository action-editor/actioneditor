/**
 * lib/fleet/claim-v2.ts — The v2 claim for a machine's own loop
 * (POST /api/worker/claim; routing design §3.3, task T9).
 *
 * A machine asks for work and gets jobs it already holds, with a lease
 * (`epoch`, `leaseMs`), instead of a list it must race the fleet to PATCH.
 * The rows are claimed by the claim_mcp_jobs_v2 RPC (supabase/schema.sql),
 * which applies lanes, pins,
 * grace, the realm rule and the fair order atomically, with FOR UPDATE ...
 * SKIP LOCKED.
 *
 * v2 has no one-render-per-user rule (owner decision 2026-11-08): a user may
 * queue any number of jobs of any kind, and the queue order makes them wait.
 * So the prerequisite checks here use isBlockedByDependency (the jobs this one
 * depends on), not v1's isBlockedByPrerequisite, which adds renderLaneBlocker;
 * and the scheduler check (v1RouteFor) sees the job alone, so its own
 * prerequisite pass has no other render to hold it behind.
 *
 * Today's scheduler has rules the lane columns cannot hold: which graphs
 * this box's weights run (per job and its args), own-machine holds,
 * the transcribe machine's head start, the user's own tab going first,
 * prerequisites, entitlements. So one claim attempt is three steps:
 *   1. peek: the RPC lists candidates in claim order, without locking;
 *   2. judge: each candidate goes through the pending route's own rules, in
 *      its order (the presence hold, prerequisites, the entitlement gate,
 *      then assignForInstance for this box alone); a refused job is failed
 *      by failRefusedJobs as the pending route fails it;
 *   3. claim: the RPC claims the accepted ids in that order, re-checking each
 *      row under its lock.
 * A job this box cannot run is skipped, never claimed and put back, so it
 * does not bounce between boxes that cannot run it. After the claim, a
 * prerequisite that started in between puts the job back with a 30 s hold
 * (release_mcp_job), and the reply carries what the pending route hands the
 * same job (resume, uploadUrl, authorizeUrl, the persisted __comfyJob stamp).
 *
 * Nothing here runs while JOB_CLAIM_V2_FAMILIES leaves the machine out
 * (lib/fleet/claim-v2-flags.ts): the reply is `{ v2: false }` and the runner
 * keeps using /api/worker/pending.
 */

import { mintArtifactUploadUrl, mintAuthorizeUrl } from "@/lib/fleet/authorize";
import {
	claimV2Configured,
	claimV2EnabledFor,
	machineLoopLanes,
} from "@/lib/fleet/claim-v2-flags";
import { ownersHeldToDedicated } from "@/lib/fleet/dedicated";
import { isUserOwnedMachine } from "@/lib/fleet/machine-owner";
import { failRefusedJobs, splitFleetJobs } from "@/lib/fleet/entitlement-gate";
import { ownMachineTakes } from "@/lib/fleet/own-gpu";
import { parseFleetEnv } from "@/lib/fleet/env";
import {
	isQwen38TextTool,
	isSidecarTool,
	shouldStampComfyJob,
	textJobUsesEditorPage,
} from "@/lib/fleet/features";
import { machineFamily } from "@/lib/fleet/image-family";
import { endQuiet, grantQuiet, nothingWaitsFor } from "@/lib/fleet/quiet-wake";
import { loadMachines } from "@/lib/fleet/registry";
import { assignForInstance } from "@/lib/fleet/scheduler";
import { loadTranscribeResume } from "@/lib/fleet/transcribe-persist";
import { withSavedVisionResume } from "@/lib/source/vision/saved-resume";
import { isTranscribeReplica } from "@/lib/fleet/transcribe-replica";
import { type MachineView, type PendingJob, PRESENCE_WINDOW_MS } from "@/lib/fleet/types";
import {
	isSaladVisionTool,
	orphanSaladJobs,
	type RunningJobRow,
	visionResumeFromResult,
} from "@/lib/fleet/vision-replica";
import { workflowJobAllowed } from "@/lib/fleet/workflow-stamp";
import { WORKER_USER_AGENT } from "@/lib/mcp/editor-session";
import { graceMsFor, type Lane, laneLeaseMs, type RunnerKind, runnerKindForMachine } from "@/lib/mcp/job-lanes";
import { isBlockedByDependency, type JobQueueItem, jobQueueItemFromRow } from "@/lib/mcp/job-queue";
import { loadLiveJobQueue } from "@/lib/mcp/job-queue-server";
import { pagesSharingWorkWith } from "@/lib/mcp/page-runner";
import { stampCloneAudioUrls } from "@/lib/mcp/stamp-clone-audio";
import type { Feature } from "@/lib/plan/grants";
import { appOrigin } from "@/lib/site/app-origin";
import type { getServiceSupabase } from "@/lib/supabase/service";

type ServiceClient = ReturnType<typeof getServiceSupabase>;
type Env = Record<string, string | undefined>;
type Args = Record<string, unknown>;

// ─── Limits ─────────────────────────────────────────────────────────────────

/** Jobs one claim call may take. */
export const CLAIM_V2_MAX_LIMIT = 10;
/** The long poll (§3.3 step 4): at most this long, re-asking every 2 s. */
export const CLAIM_V2_MAX_WAIT_MS = 20_000;
/** A Clore box asks only on a tick whose pending reply lists work for it, so its long poll is capped lower. */
export const CLAIM_V2_CLORE_MAX_WAIT_MS = 10_000;
export const CLAIM_V2_WAIT_STEP_MS = 2_000;
/** A prerequisite that started between the judge and the claim holds the job this long. */
export const CLAIM_V2_PREREQUISITE_HOLD_MS = 30_000;
/**
 * The pending route's STALLED_MS: an interactive job waits this long for the
 * user's own tab while that tab is online (app/api/worker/pending/route.ts).
 */
export const CLAIM_V2_PRESENCE_HOLD_MS = 120_000;
/** Peeks per attempt: a box that can run little of what heads its lanes looks past it. */
const PEEK_ROUNDS = 3;
/** Peeks per attempt in all: one that brings only HighLevel workflow jobs of other machines is not one of the three. */
const PEEK_ROUNDS_MAX = 10;
/** Accepted candidates sent to the claim beyond the limit, for rows another runner takes first. */
const SPARE_CANDIDATES = 4;
/** Candidates judged together: the reads (presence, queues, plans) are batched per chunk. */
const JUDGE_CHUNK = 10;

/** The long poll's cap for this machine. */
export function claimWaitCapMs(machine: Pick<MachineView, "imageFamily" | "imageTag">): number {
	return machineFamily(machine) === "ai-image-video" ? CLAIM_V2_CLORE_MAX_WAIT_MS : CLAIM_V2_MAX_WAIT_MS;
}

/** The peek's size for this limit (the RPC's own cap). */
export function claimPeekSize(limit: number): number {
	return Math.min(Math.max(8 * limit, 64), 200);
}

// ─── Shapes ─────────────────────────────────────────────────────────────────

export interface ClaimV2Request {
	instanceId: string;
	/** The kind the runner thinks it is. A mismatch with the registry answers `{ v2: false }`. */
	runnerKind?: string | null;
	/** A subset of the machine's lanes. Lanes it does not serve are ignored. */
	lanes?: readonly string[] | null;
	limit?: number | null;
	waitMs?: number | null;
	/**
	 * The pending route's `textLlm=1`: the loop answers language jobs. Without
	 * it the language lane is not asked, as the pending route gives such a
	 * loop no text job.
	 */
	textLlm?: boolean | null;
	/** The machine is idle, runs nothing and may be told to be quiet (lib/fleet/quiet.ts). */
	quiet?: boolean;
	/** Whole seconds since it started, with `quiet`. */
	up?: number;
	/** Stops the long poll when the caller goes away (the request's signal). */
	signal?: AbortSignal | null;
}

/** One job the caller now holds. */
export interface ClaimedJobV2 {
	jobId: string;
	tool: string;
	args: Args;
	userId: string;
	lane: Lane;
	/** Renew within this (renew_mcp_job_lease), or another runner may adopt it or the sweep may end it. */
	leaseMs: number;
	/** The lease epoch: renew, release and finish name it. */
	epoch: number;
	pipelineId: string | null;
	/** The holder whose lapsed claim this one took over. */
	adoptedFrom?: string;
	/** What the last holder saved (a transcription's chunks, a vision pass's files). Also at args.resume. */
	resume?: unknown;
	uploadUrl?: string | null;
	authorizeUrl?: string | null;
}

export interface ClaimV2Reply {
	v2: boolean;
	jobs: ClaimedJobV2[];
	runnerKind?: RunnerKind;
	lanes?: Lane[];
	/** Nothing waits for this machine: it sends nothing for this long (ms). */
	quietMs?: number;
	/** Why a machine is not on v2, or why this claim failed (the runner polls /pending meanwhile). */
	reason?: string;
}

/** A row claim_mcp_jobs_v2 returns. */
export interface ClaimRpcRow {
	job_id: string;
	user_id: string;
	tool: string;
	args: Args | null;
	lane: string | null;
	priority: number | null;
	prev_status: string;
	created_at: string;
	updated_at: string | null;
	queue_position: number | null;
	adopted: boolean;
	adopted_from: string | null;
	lease_epoch: number;
	lease_until: string | null;
	progress: unknown;
	result: unknown;
}

/** One claim request's counts, for the lane metrics (T17 wires a listener). */
export interface ClaimMetrics {
	instanceId: string;
	runnerKind: RunnerKind;
	family: string | null;
	lanes: Lane[];
	/** Claim attempts: one, or one per long-poll step. */
	calls: number;
	/** Attempts that claimed nothing. */
	empty: number;
	peeks: number;
	/** Candidates judged against the pending route's rules. */
	judged: number;
	claimed: number;
	adopted: number;
	/** Claimed, then put back: a prerequisite started in between. */
	released: number;
	/** Failed by the entitlement gate. */
	refused: number;
	/** Left for the user's own tab (the presence hold). */
	held: number;
	claimedByLane: Partial<Record<Lane, number>>;
	/** Time spent waiting between attempts. */
	waitMs: number;
	/** Time spent in claim_mcp_jobs_v2. */
	dbMs: number;
	/** Set when the request ended on an error. */
	error?: string;
}

export type ClaimMetricsListener = (metrics: ClaimMetrics) => void | Promise<void>;

const metricsListeners = new Set<ClaimMetricsListener>();

/** Hear every claim request's counts (T17: lane metrics). Returns the unsubscribe. */
export function onClaimMetrics(listener: ClaimMetricsListener): () => void {
	metricsListeners.add(listener);
	return () => {
		metricsListeners.delete(listener);
	};
}

async function emitMetrics(metrics: ClaimMetrics, extra?: ClaimMetricsListener): Promise<void> {
	const listeners = extra ? [...metricsListeners, extra] : [...metricsListeners];
	await Promise.allSettled(
		listeners.map(async (listener) => {
			await listener(metrics);
		}),
	);
}

export interface Presence {
	/** Users with any live device session. */
	online: Set<string>;
	/** Users whose worker Chrome (the headless page) is connected. */
	onlineWorker: Set<string>;
}

export interface RefusedJob {
	job: PendingJob;
	feature: Feature;
	/** Refused because the site's backend does not serve the job's lane (lib/site/settings.ts). */
	backendOff?: true;
}

/** What a claim reads and writes, swappable in tests. */
export interface ClaimV2Deps {
	rpc: (fn: string, params: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>;
	loadMachines: () => Promise<MachineView[]>;
	/** The pages of these users that could take work the machine `instanceId` is offered. */
	loadPresence: (userIds: string[], now: number, instanceId: string) => Promise<Presence>;
	/** The user's live jobs (pending, running, paused) as queue items. */
	loadQueue: (userId: string) => Promise<JobQueueItem[]>;
	splitFleetJobs: (
		jobs: PendingJob[],
		machine: MachineView,
		ownerMachineTakes?: (job: PendingJob) => boolean,
	) => Promise<{ allowed: PendingJob[]; refused: RefusedJob[] }>;
	failRefusedJobs: (refused: RefusedJob[]) => Promise<number>;
	loadTranscribeResume: (tool: string, args: Args) => Promise<unknown>;
	/**
	 * A vision pass's args with `resume` widened by what is saved for its files
	 * (lib/source/vision/saved-resume.ts). Optional: without it, only an
	 * adopted row's own result resumes.
	 */
	loadVisionResume?: (tool: string, args: Args, createdAt: string) => Promise<Args>;
	stampCloneAudioUrls: (userId: string, args: Args) => Promise<Args>;
	/** Persist the reply's args (with `__comfyJob: true`) on a row this claim holds, as the pending route does on assignment. */
	persistComfyStamp: (jobId: string, args: Args, owner: string, epoch: number) => Promise<void>;
	mintUploadUrl: (opts: { userId: string; jobId: string; appBaseUrl: string }) => string;
	mintAuthorizeUrl: (opts: {
		userId: string;
		pipelineId?: string | null;
		instanceId?: string | null;
		appBaseUrl: string;
	}) => string | null;
	/** Lets the machine be quiet when nothing waits for it: for how long (ms), else null. Without it no machine is. */
	grantQuiet?: (machine: MachineView, machines: MachineView[], upMs: number) => Promise<number | null>;
	/** This ask was not answered with `quietMs`: what the machine's row says of an earlier one is over. Never throws: the jobs are held by then. */
	endQuiet?: (machine: MachineView) => Promise<void>;
	now: () => number;
	sleep: (ms: number, signal?: AbortSignal | null) => Promise<void>;
	env: Env;
	onMetrics?: ClaimMetricsListener;
	warn?: (message: string, detail?: unknown) => void;
}

// ─── Parsing ────────────────────────────────────────────────────────────────

function intIn(v: unknown, min: number, max: number, fallback: number): number {
	const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(n)));
}

/**
 * The claim body: `{ instanceId?, runnerKind?, lanes?, limit?, waitMs?, textLlm?, quiet?, up? }`.
 * The instance is the query's `instanceId` (what authorizedWorkerRequest
 * checked a per-machine token against); a body that names another is refused.
 */
export function parseClaimV2Body(
	body: unknown,
	queryInstanceId: string | null,
): { request: ClaimV2Request } | { error: string } {
	if (body != null && (typeof body !== "object" || Array.isArray(body))) return { error: "body must be an object" };
	const b = (body ?? {}) as Record<string, unknown>;
	const fromQuery = (queryInstanceId ?? "").trim();
	const fromBody = typeof b.instanceId === "string" ? b.instanceId.trim() : "";
	if (fromQuery && fromBody && fromQuery !== fromBody) return { error: "instanceId in the body is not the query's" };
	const instanceId = fromQuery || fromBody;
	if (!instanceId) return { error: "instanceId required" };
	const lanes = Array.isArray(b.lanes) ? b.lanes.filter((l): l is string => typeof l === "string") : null;
	return {
		request: {
			instanceId,
			runnerKind: typeof b.runnerKind === "string" && b.runnerKind.trim() ? b.runnerKind.trim() : null,
			lanes,
			limit: intIn(b.limit, 1, CLAIM_V2_MAX_LIMIT, 1),
			waitMs: intIn(b.waitMs, 0, CLAIM_V2_MAX_WAIT_MS, 0),
			textLlm: b.textLlm === true || b.textLlm === 1 || b.textLlm === "1",
			...(b.quiet === true && typeof b.up === "number" && b.up >= 0 ? { quiet: true, up: b.up } : {}),
		},
	};
}

// ─── What the RPC is asked ──────────────────────────────────────────────────

export interface LaneGrace {
	/** No stamp. */
	plain: number;
	/** `__workerOnly`, `__comfyJob` or `__sidecarJob`: work only a box runs. */
	box_first: number;
	/** `__browserIndex`: offered to the user's tab first. */
	offered: number;
}

/** Each lane's grace for this kind, by the stamps that change it (the RPC's p_grace). */
export function graceSpecFor(kind: RunnerKind, lanes: readonly Lane[]): Record<string, LaneGrace> {
	const spec: Record<string, LaneGrace> = {};
	for (const lane of lanes) {
		spec[lane] = {
			plain: graceMsFor(kind, lane, {}),
			box_first: graceMsFor(kind, lane, { __workerOnly: true }),
			offered: graceMsFor(kind, lane, { __browserIndex: true }),
		};
	}
	return spec;
}

/**
 * Whose jobs the RPC may offer this machine, as the scheduler's
 * jobsAllowedOnMachine filters them: a dedicated box its owner's (and jobs
 * pinned to it); a shared box not those of an owner held to a dedicated box.
 * A user's own GPU machine only its owner's; a transcribe replica is left to
 * the per-job rules.
 */
export function userFilterFor(
	machine: MachineView,
	machines: MachineView[],
	now: number,
): { userId: string | null; skipUserIds: string[] | null } {
	// A user-owned machine (own GPU, desktop, RunPod, Space, Modal) only ever its
	// owner's, whatever its tag says; with no owner, nobody's (lib/fleet/machine-owner.ts).
	if (isUserOwnedMachine(machine)) return { userId: machine.dedicatedUserId || "", skipUserIds: null };
	if (isTranscribeReplica(machine)) return { userId: null, skipUserIds: null };
	if (machine.dedicatedUserId) return { userId: machine.dedicatedUserId, skipUserIds: null };
	const held = [...ownersHeldToDedicated(machines, now)];
	return { userId: null, skipUserIds: held.length > 0 ? held : null };
}

/** The kinds that adopt a lapsed claim: the replicas that resume what a dead holder saved. */
export function runnerAdopts(kind: RunnerKind): boolean {
	return kind === "salad_transcribe" || kind === "salad_vision";
}

/** The lanes this loop asks for: its own, narrowed to what it asked, without language unless it answers text jobs. */
export function claimLanesFor(
	kind: RunnerKind,
	machine: MachineView,
	asked: readonly string[] | null | undefined,
	textLlm: boolean,
): Lane[] {
	// A held lane (lib/fleet/lane-holds.ts) is not claimed until the owner clears it.
	const held = new Set(machine.heldLanes ?? []);
	const own = machineLoopLanes(kind, machine).filter((lane) => (textLlm || lane !== "language") && !held.has(lane));
	if (!asked || asked.length === 0) return own;
	const wanted = new Set(asked);
	return own.filter((lane) => wanted.has(lane));
}

// ─── Judging a candidate ────────────────────────────────────────────────────

/** Which list the pending route would put the job in: comfyJobs or transcribeJobs. */
type Route = "comfy" | "transcribe";

interface Accepted {
	row: ClaimRpcRow;
	route: Route;
}

interface Ctx {
	deps: ClaimV2Deps;
	machine: MachineView;
	machines: MachineView[];
	kind: RunnerKind;
	lanes: Lane[];
	limit: number;
	textLlm: boolean;
	quantumJobs: number;
	quantumSec: number;
	metrics: ClaimMetrics;
}

function argsOf(row: Pick<ClaimRpcRow, "args">): Args {
	return row.args && typeof row.args === "object" && !Array.isArray(row.args) ? row.args : {};
}

function laneOf(row: Pick<ClaimRpcRow, "lane">): Lane {
	return (row.lane ?? "editor") as Lane;
}

function pendingJobOf(row: ClaimRpcRow): PendingJob {
	return {
		id: row.job_id,
		userId: row.user_id,
		tool: row.tool,
		args: argsOf(row),
		createdAt: new Date(row.created_at).getTime(),
		queuePosition: typeof row.queue_position === "number" ? row.queue_position : null,
		status: row.prev_status,
	};
}

/** The pending route's background split: a language job is never background work. */
function isBackgroundJob(tool: string, args: Args): boolean {
	return !isQwen38TextTool(tool) && args.__background === true;
}

/**
 * The pending route's presence hold: an interactive job (not a sidecar, a
 * Comfy job or a language job) waits STALLED_MS for the user's own tab while
 * one is online (for `__workerOnly`, the worker page); background work waits
 * while the user's worker Chrome is online.
 */
export function heldForUsersTab(job: PendingJob, presence: Presence, now: number): boolean {
	if (job.createdAt < now - CLAIM_V2_PRESENCE_HOLD_MS) return false;
	if (isBackgroundJob(job.tool, job.args)) return presence.onlineWorker.has(job.userId);
	if (isSidecarTool(job.tool, job.args) || shouldStampComfyJob(job.tool, job.args) || isQwen38TextTool(job.tool)) {
		return false;
	}
	return job.args.__workerOnly === true ? presence.onlineWorker.has(job.userId) : presence.online.has(job.userId);
}

/**
 * What today's scheduler would hand this box's loop for this one job, with
 * nobody seated anywhere: "comfy" (the pending reply's comfyJobs: Comfy,
 * sidecar, vision and language work), "transcribe" (transcribeJobs), or null
 * (another machine's, a Chrome page's, or not now).
 */
export function v1RouteFor(
	ctx: Pick<Ctx, "machine" | "machines" | "textLlm" | "quantumJobs" | "quantumSec">,
	job: PendingJob,
	orphan: "transcribe" | "vision" | null,
	now: number,
): Route | null {
	const background = !orphan && isBackgroundJob(job.tool, job.args);
	const assigned = assignForInstance({
		instanceId: ctx.machine.instanceId,
		machine: ctx.machine,
		machines: ctx.machines,
		occupancy: [],
		interactiveJobs: orphan || background ? [] : [job],
		backgroundJobs: background ? [job] : [],
		orphanTranscribeJobs: orphan === "transcribe" ? [job] : [],
		orphanVisionJobs: orphan === "vision" ? [job] : [],
		now,
		quantumJobs: ctx.quantumJobs,
		quantumSec: ctx.quantumSec,
		textLlm: ctx.textLlm,
	});
	if (assigned.transcribeJobs.some((j) => j.jobId === job.id)) return "transcribe";
	if (assigned.comfyJobs.some((j) => j.jobId === job.id)) return "comfy";
	return null;
}

function runningRowOf(row: ClaimRpcRow): RunningJobRow {
	return {
		id: row.job_id,
		user_id: row.user_id,
		tool: row.tool,
		args: argsOf(row),
		instance_id: row.adopted_from,
		created_at: row.created_at,
		updated_at: row.updated_at,
		queue_position: row.queue_position,
		result: row.result,
	};
}

/** Each user's live queue; null for a user whose queue could not be read. */
async function queuesFor(deps: ClaimV2Deps, userIds: string[]): Promise<Map<string, JobQueueItem[] | null>> {
	const entries = await Promise.all(
		userIds.map(async (userId): Promise<[string, JobQueueItem[] | null]> => {
			try {
				return [userId, await deps.loadQueue(userId)];
			} catch (e) {
				deps.warn?.(`[worker/claim] queue read for ${userId} failed`, e);
				return [userId, null];
			}
		}),
	);
	return new Map(entries);
}

function queueItemOf(row: ClaimRpcRow): JobQueueItem {
	return jobQueueItemFromRow({
		id: row.job_id,
		tool: row.tool,
		status: "pending",
		args: argsOf(row),
		queue_position: row.queue_position,
		created_at: row.created_at,
	});
}

/**
 * The pending route's rules over some candidates, in its order. Returns the
 * ones this box may take, in claim order, and fails the refused ones.
 * Adoptions follow the route's orphan path: orphanSaladJobs, then the
 * scheduler, with no presence, prerequisite or plan check.
 */
async function judge(ctx: Ctx, rows: ClaimRpcRow[], now: number): Promise<Accepted[]> {
	const { deps, metrics } = ctx;
	metrics.judged += rows.length;
	const verdicts = new Map<string, Route>();
	const route = (job: PendingJob, orphan: "transcribe" | "vision" | null): Route | null => {
		try {
			return v1RouteFor(ctx, job, orphan, now);
		} catch (e) {
			deps.warn?.(`[worker/claim] scheduler check for ${job.id} failed`, e);
			return null;
		}
	};

	for (const row of rows) {
		if (!row.adopted) continue;
		const orphans = orphanSaladJobs([runningRowOf(row)], ctx.machines, now);
		const kind = orphans.transcribe.length > 0 ? "transcribe" : orphans.vision.length > 0 ? "vision" : null;
		const job = orphans.transcribe[0] ?? orphans.vision[0];
		if (!kind || !job) continue;
		const verdict = route(job, kind);
		if (verdict) verdicts.set(row.job_id, verdict);
	}

	let pending = rows.filter((row) => !row.adopted).map((row) => ({ row, job: pendingJobOf(row) }));
	// The presence hold reads device sessions only for jobs young enough to be held.
	const young = pending.filter(({ job }) => !(job.createdAt < now - CLAIM_V2_PRESENCE_HOLD_MS));
	if (young.length > 0) {
		const presence = await deps
			.loadPresence([...new Set(young.map(({ job }) => job.userId))], now, ctx.machine.instanceId)
			.catch((e: unknown): Presence => {
				deps.warn?.("[worker/claim] presence read failed", e);
				return { online: new Set(), onlineWorker: new Set() };
			});
		const before = pending.length;
		pending = pending.filter(({ job }) => !heldForUsersTab(job, presence, now));
		metrics.held += before - pending.length;
	}
	if (pending.length > 0) {
		const queues = await queuesFor(deps, [...new Set(pending.map(({ job }) => job.userId))]);
		pending = pending.filter(({ row }) => {
			const queue = queues.get(row.user_id);
			return queue != null && !isBlockedByDependency(queueItemOf(row), queue);
		});
	}
	if (pending.length > 0) {
		let gate: { allowed: PendingJob[]; refused: RefusedJob[] };
		try {
			gate = await deps.splitFleetJobs(
				pending.map(({ job }) => job),
				ctx.machine,
				(job) => ownMachineTakes(ctx.machines, job, ctx.machine.instanceId, now),
			);
		} catch (e) {
			deps.warn?.("[worker/claim] entitlement gate failed", e);
			gate = { allowed: [], refused: [] };
		}
		if (gate.refused.length > 0) {
			metrics.refused += await deps.failRefusedJobs(gate.refused).catch((e: unknown) => {
				deps.warn?.("[worker/claim] failRefusedJobs failed", e);
				return 0;
			});
		}
		const allowed = new Set(gate.allowed.map((job) => job.id));
		pending = pending.filter(({ job }) => allowed.has(job.id));
	}
	for (const { row, job } of pending) {
		const verdict = route(job, null);
		if (verdict) verdicts.set(row.job_id, verdict);
	}
	return rows.flatMap((row) => {
		const verdict = verdicts.get(row.job_id);
		return verdict ? [{ row, route: verdict }] : [];
	});
}

// ─── The RPC ────────────────────────────────────────────────────────────────

async function claimRpc(ctx: Ctx, params: Record<string, unknown>): Promise<ClaimRpcRow[]> {
	const started = ctx.deps.now();
	try {
		const { data, error } = await ctx.deps.rpc("claim_mcp_jobs_v2", params);
		if (error) throw new Error(`claim_mcp_jobs_v2: ${error.message}`);
		return Array.isArray(data) ? (data as ClaimRpcRow[]) : [];
	} finally {
		ctx.metrics.dbMs += Math.max(0, ctx.deps.now() - started);
	}
}

/** The RPC's parameters for this machine (everything but the mode: peek, or claim these ids). */
export function claimParamsFor(
	machine: MachineView,
	machines: MachineView[],
	kind: RunnerKind,
	lanes: readonly Lane[],
	limit: number,
	now: number,
): Record<string, unknown> {
	const who = userFilterFor(machine, machines, now);
	return {
		p_runner_kind: kind,
		p_instance_id: machine.instanceId,
		p_lanes: [...lanes],
		p_limit: limit,
		p_user_id: who.userId,
		p_grace: graceSpecFor(kind, lanes),
		p_adopt: runnerAdopts(kind),
		p_page: false,
		p_skip_user_ids: who.skipUserIds,
	};
}

function bareJob(row: ClaimRpcRow): ClaimedJobV2 {
	const args = argsOf(row);
	const lane = laneOf(row);
	const job: ClaimedJobV2 = {
		jobId: row.job_id,
		tool: row.tool,
		args,
		userId: row.user_id,
		lane,
		leaseMs: laneLeaseMs(lane),
		epoch: row.lease_epoch,
		pipelineId: typeof args.pipelineId === "string" ? args.pipelineId : null,
	};
	// As the pending route's `__adoptFrom`: the box itself after a restart included.
	if (row.adopted && row.adopted_from) job.adoptedFrom = row.adopted_from;
	return job;
}

/** The reply for one claimed row: what the pending route attaches to the same job. */
async function decorate(ctx: Ctx, row: ClaimRpcRow, route: Route): Promise<ClaimedJobV2> {
	const { deps } = ctx;
	const job = bareJob(row);
	const appBase = appOrigin({ env: deps.env, worker: true }) ?? "";

	if (route === "transcribe") {
		// The pending route's transcribeJobs: the chunks already saved.
		const resume = await deps.loadTranscribeResume(row.tool, job.args).catch(() => null);
		if (resume) {
			job.resume = resume;
			job.args = { ...job.args, resume };
		}
		return job;
	}

	// The pending route's comfyJobs: a vision pass's saved files, clone voices
	// resolved, an editor login for a language job, an upload URL, and the
	// stamp that keeps every Chrome page off the row.
	let args = job.args;
	if (row.adopted && isSaladVisionTool(row.tool)) {
		const resume = visionResumeFromResult(row.result);
		if (resume) {
			job.resume = resume;
			args = { ...args, resume };
		}
	}
	// Whichever row carries the files (a retry, a re-queue, a fresh press),
	// what is saved for them is skipped or picked up mid-file.
	if (isSaladVisionTool(row.tool) && deps.loadVisionResume) {
		const widened = await deps.loadVisionResume(row.tool, args, row.created_at).catch(() => args);
		if (widened.resume && typeof widened.resume === "object") {
			job.resume = widened.resume as typeof job.resume;
			args = widened;
		}
	}
	const stamped = await deps.stampCloneAudioUrls(row.user_id, args).catch(() => args);
	job.args = { ...stamped, __comfyJob: true };
	job.authorizeUrl = null;
	if (textJobUsesEditorPage(row.tool) && appBase) {
		try {
			job.authorizeUrl = deps.mintAuthorizeUrl({
				userId: row.user_id,
				pipelineId: job.pipelineId,
				instanceId: ctx.machine.instanceId,
				appBaseUrl: appBase,
			});
		} catch (e) {
			deps.warn?.("[worker/claim] authorize url failed", e);
		}
	}
	job.uploadUrl = null;
	if (appBase) {
		try {
			job.uploadUrl = deps.mintUploadUrl({ userId: row.user_id, jobId: row.job_id, appBaseUrl: appBase });
		} catch (e) {
			deps.warn?.("[worker/claim] upload url failed", e);
		}
	}
	// The pending route persists the stamp on every row it hands a box loop;
	// an adopted row already ran on a box (the route's write skipped it too).
	if (!row.adopted && argsOf(row).__comfyJob !== true) {
		await deps
			.persistComfyStamp(row.job_id, job.args, ctx.machine.instanceId, row.lease_epoch)
			.catch((e: unknown) => deps.warn?.(`[worker/claim] __comfyJob stamp on ${row.job_id} failed`, e));
	}
	return job;
}

/** Put a claimed job back for CLAIM_V2_PREREQUISITE_HOLD_MS. True when it went back. */
async function releaseHeld(ctx: Ctx, row: ClaimRpcRow): Promise<boolean> {
	try {
		const { data, error } = await ctx.deps.rpc("release_mcp_job", {
			p_job_id: row.job_id,
			p_owner: ctx.machine.instanceId,
			p_epoch: row.lease_epoch,
			p_not_before_ms: CLAIM_V2_PREREQUISITE_HOLD_MS,
		});
		if (error) {
			ctx.deps.warn?.(`[worker/claim] release ${row.job_id} failed`, error.message);
			return false;
		}
		const state = Array.isArray(data) ? data[0] : data;
		return state === "released";
	} catch (e) {
		ctx.deps.warn?.(`[worker/claim] release ${row.job_id} failed`, e);
		return false;
	}
}

/** One attempt: peek, judge, claim, re-check, decorate. */
async function claimOnce(ctx: Ctx): Promise<ClaimedJobV2[]> {
	const { deps, metrics } = ctx;
	const now = deps.now();
	// The caller is polling, so it is live: the pending route writes the
	// heartbeat before it schedules, and the scheduler reads lastSeenAt.
	ctx.machine = { ...ctx.machine, lastSeenAt: Math.max(ctx.machine.lastSeenAt, now) };
	ctx.machines = ctx.machines.map((m) => (m.instanceId === ctx.machine.instanceId ? ctx.machine : m));
	const params = claimParamsFor(ctx.machine, ctx.machines, ctx.kind, ctx.lanes, ctx.limit, now);
	const want = ctx.limit + SPARE_CANDIDATES;
	const chunk = Math.max(JUDGE_CHUNK, 2 * want);
	const accepted: Accepted[] = [];
	const seen: string[] = [];
	let rounds = 0;
	for (let peek = 0; rounds < PEEK_ROUNDS && peek < PEEK_ROUNDS_MAX; peek++) {
		const rows = await claimRpc(ctx, {
			...params,
			p_peek: true,
			p_exclude_ids: seen.length > 0 ? [...seen] : null,
		});
		metrics.peeks++;
		for (const row of rows) seen.push(row.job_id);
		// The RPC does not know workflow stamps (lib/fleet/workflow-stamp.ts), and hundreds of a person's workflow
		// jobs for other machines can be ahead of a job of their own.
		const mine = rows.filter((row) => workflowJobAllowed(ctx.machine, argsOf(row), row.user_id));
		if (mine.length > 0) rounds++;
		for (let i = 0; i < mine.length && accepted.length < want; i += chunk) {
			accepted.push(...(await judge(ctx, mine.slice(i, i + chunk), now)));
		}
		if (accepted.length >= ctx.limit || rows.length < claimPeekSize(ctx.limit)) break;
	}
	if (accepted.length === 0) return [];

	const routeById = new Map(accepted.map((a) => [a.row.job_id, a.route] as const));
	const claimed = await claimRpc(ctx, {
		...params,
		p_job_ids: accepted.slice(0, want).map((a) => a.row.job_id),
	});
	if (claimed.length === 0) return [];

	// Held from here on: nothing below may throw, or the jobs sit claimed by
	// a runner that never heard of them until their leases run out.
	const putBack = new Set<string>();
	try {
		const fresh = claimed.filter((row) => !row.adopted);
		if (fresh.length > 0) {
			const queues = await queuesFor(deps, [...new Set(fresh.map((row) => row.user_id))]);
			for (const row of fresh) {
				const queue = queues.get(row.user_id);
				if (!queue || !isBlockedByDependency(queueItemOf(row), queue)) continue;
				if (await releaseHeld(ctx, row)) {
					putBack.add(row.job_id);
					metrics.released++;
				}
			}
		}
	} catch (e) {
		deps.warn?.("[worker/claim] prerequisite re-check failed", e);
	}

	const jobs: ClaimedJobV2[] = [];
	for (const row of claimed) {
		if (putBack.has(row.job_id)) continue;
		const verdict = routeById.get(row.job_id) ?? (laneOf(row) === "transcribe" ? "transcribe" : "comfy");
		let job: ClaimedJobV2;
		try {
			job = await decorate(ctx, row, verdict);
		} catch (e) {
			deps.warn?.(`[worker/claim] decorating ${row.job_id} failed`, e);
			job = bareJob(row);
		}
		jobs.push(job);
		metrics.claimed++;
		if (row.adopted) metrics.adopted++;
		metrics.claimedByLane[job.lane] = (metrics.claimedByLane[job.lane] ?? 0) + 1;
	}
	return jobs;
}

// ─── The claim ──────────────────────────────────────────────────────────────

function notOnV2(reason: string): ClaimV2Reply {
	return { v2: false, jobs: [], reason };
}

function message(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/**
 * Claim work for a polling machine. `{ v2: false }` when the machine is not
 * on v2, or when the claim could not run (the runner polls /pending meanwhile).
 */
export async function claimJobsV2(req: ClaimV2Request, deps: ClaimV2Deps): Promise<ClaimV2Reply> {
	if (!claimV2Configured(deps.env)) return notOnV2("JOB_CLAIM_V2_FAMILIES is empty");
	const started = deps.now();
	let fleet: MachineView[];
	try {
		fleet = await deps.loadMachines();
	} catch (e) {
		deps.warn?.("[worker/claim] machine read failed", e);
		return notOnV2(`machine read failed: ${message(e)}`);
	}
	const machine = fleet.find((m) => m.instanceId === req.instanceId);
	if (!machine) return notOnV2("unknown machine");
	const kind = runnerKindForMachine(machine);
	if (!kind) return notOnV2("no runner kind for this machine");
	if (req.runnerKind && req.runnerKind !== kind) return notOnV2(`this machine claims as ${kind}, not ${req.runnerKind}`);
	if (!claimV2EnabledFor(machine, kind, deps.env)) return notOnV2("this machine is not on v2");

	const textLlm = req.textLlm === true;
	const lanes = claimLanesFor(kind, machine, req.lanes, textLlm);
	const reply = (jobs: ClaimedJobV2[], quietMs: number | null = null): ClaimV2Reply => ({
		v2: true,
		runnerKind: kind,
		lanes: [...lanes],
		jobs,
		...(quietMs === null ? {} : { quietMs }),
	});
	/** After the first look: how long the machine is quiet, or null, and then an earlier quiet is over. */
	const quietAfter = async (jobs: ClaimedJobV2[]): Promise<number | null> => {
		const idle = req.quiet === true && jobs.length === 0;
		const quietMs = (idle && (await deps.grantQuiet?.(machine, fleet, (req.up ?? 0) * 1000))) || null;
		if (quietMs === null) await deps.endQuiet?.(machine);
		return quietMs;
	};
	if (lanes.length === 0) return reply([], await quietAfter([]));

	const fleetCfg = parseFleetEnv(deps.env);
	const limit = intIn(req.limit, 1, CLAIM_V2_MAX_LIMIT, 1);
	const waitMs = intIn(req.waitMs, 0, claimWaitCapMs(machine), 0);
	const deadline = started + waitMs;
	const metrics: ClaimMetrics = {
		instanceId: machine.instanceId,
		runnerKind: kind,
		family: machineFamily(machine),
		lanes: [...lanes],
		calls: 0,
		empty: 0,
		peeks: 0,
		judged: 0,
		claimed: 0,
		adopted: 0,
		released: 0,
		refused: 0,
		held: 0,
		claimedByLane: {},
		waitMs: 0,
		dbMs: 0,
	};
	const ctx: Ctx = {
		deps,
		machine,
		machines: fleet,
		kind,
		lanes: [...lanes],
		limit,
		textLlm,
		quantumJobs: fleetCfg.quantumJobs,
		quantumSec: fleetCfg.quantumSec,
		metrics,
	};
	try {
		for (;;) {
			if (req.signal?.aborted) return reply([]);
			metrics.calls++;
			const jobs = await claimOnce(ctx);
			const quietMs = metrics.calls === 1 ? await quietAfter(jobs) : null;
			if (jobs.length > 0) return reply(jobs);
			metrics.empty++;
			if (quietMs !== null) return reply([], quietMs);
			const left = deadline - deps.now();
			if (left <= 0 || req.signal?.aborted) return reply([]);
			const step = Math.min(CLAIM_V2_WAIT_STEP_MS, left);
			await deps.sleep(step, req.signal);
			metrics.waitMs += step;
		}
	} catch (e) {
		metrics.error = message(e);
		deps.warn?.("[worker/claim] claim failed", e);
		return notOnV2(`claim failed: ${message(e)}`);
	} finally {
		await emitMetrics(metrics, deps.onMetrics);
	}
}

// ─── Production wiring ──────────────────────────────────────────────────────

function sleepFor(ms: number, signal?: AbortSignal | null): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

/** The real reads and writes, on the service-role client. */
export function defaultClaimV2Deps(supabase: ServiceClient, env: Env = process.env): ClaimV2Deps {
	return {
		rpc: async (fn, params) => {
			const { data, error } = await supabase.rpc(fn, params);
			return { data, error: error ? { message: error.message } : null };
		},
		loadMachines: () => loadMachines(supabase),
		loadPresence: async (userIds, now, instanceId) => {
			if (userIds.length === 0) return { online: new Set(), onlineWorker: new Set() };
			const { data } = await supabase
				.from("device_sessions")
				.select("user_id, user_agent, capabilities")
				.in("user_id", userIds)
				.is("disconnected_at", null)
				.gte("last_seen_at", new Date(now - PRESENCE_WINDOW_MS).toISOString());
			const rows = pagesSharingWorkWith(
				instanceId,
				(data ?? []) as Array<{ user_id: string; user_agent: string | null; capabilities: unknown }>,
			);
			return {
				online: new Set(rows.map((r) => r.user_id)),
				onlineWorker: new Set(rows.filter((r) => r.user_agent === WORKER_USER_AGENT).map((r) => r.user_id)),
			};
		},
		loadQueue: async (userId) => (await loadLiveJobQueue(supabase, userId)).items,
		splitFleetJobs: (jobs, machine, ownerTakes) => splitFleetJobs(jobs, machine, undefined, undefined, ownerTakes),
		failRefusedJobs: (refused) => failRefusedJobs(supabase, refused),
		loadTranscribeResume: (tool, args) => loadTranscribeResume(supabase, tool, args),
		loadVisionResume: async (tool, args, createdAt) =>
			(await withSavedVisionResume(supabase, { tool, args, createdAt })).args,
		stampCloneAudioUrls: (userId, args) => stampCloneAudioUrls(supabase, userId, args),
		persistComfyStamp: async (jobId, args, owner, epoch) => {
			const { error } = await supabase
				.from("mcp_jobs")
				.update({ args })
				.eq("id", jobId)
				.eq("status", "running")
				.eq("lease_owner", owner)
				.eq("lease_epoch", epoch);
			if (error) throw new Error(error.message);
		},
		mintUploadUrl: (opts) => mintArtifactUploadUrl(opts),
		mintAuthorizeUrl: (opts) => mintAuthorizeUrl(opts),
		grantQuiet: async (machine, machines, upMs) =>
			(await nothingWaitsFor(supabase, machine, machines, Date.now())) ? grantQuiet(supabase, machine, upMs, Date.now()) : null,
		endQuiet: (machine) => endQuiet(supabase, machine, Date.now()),
		now: () => Date.now(),
		sleep: sleepFor,
		env,
		warn: (text, detail) => console.warn(text, detail ?? ""),
	};
}
