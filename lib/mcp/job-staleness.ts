/**
 * lib/mcp/job-staleness.ts — Fail (and where possible re-dispatch) relay jobs
 * whose executor stopped heartbeating.
 *
 * A browser-runtime job that outlives the synchronous hold window is handed back
 * as a `{ status: "running", jobId }` handle, at which point nothing is watching
 * it: the relay's idle watchdog only runs while the HTTP request is still held.
 * So if the tab or the headless worker dies mid-job, the row keeps its last
 * progress snapshot forever, until someone retries it by hand.
 *
 * Liveness is `updated_at`: every progress PATCH touches it (throttled to ~2s,
 * and long silent steps emit a synthetic heartbeat every 12s), so a gap larger
 * than the relay's own idle timeout means the executor is gone.
 *
 * Whisper jobs are the exception: inference can block the main thread for 40+
 * minutes with no PATCH. They get a longer window (TRANSCRIBE_STALE_AFTER_MS)
 * and an off-thread heartbeat in the relay client. A long language job
 * (LLM_LONG_JOB_TOOLS) is the same shape on a shorter clock (LLM_STALE_AFTER_MS):
 * llama-server load + completion sits quiet past two minutes.
 * Comfy mesh/scene jobs use COMFY_STALE_AFTER_MS — TRELLIS + auto-rig is quiet
 * for minutes, and the 2-minute Chrome cutoff re-dispatched a live mesh and
 * spawned a second Comfy.
 *
 * Pending rows that are never claimed are a different failure: the executor
 * never started, so `updated_at` stays at insert time and the running-job
 * sweep ignores them. A leftover `generate_run` in that state classified the
 * user as Chrome-export and starved a later T2V scene. After
 * PENDING_UNCLAIMED_MS we cancel and (once) re-queue — every tool,
 * including Comfy. Running jobs keep their heartbeat windows (Wan can
 * sample longer than an hour).
 *
 * With JOB_EXPIRY_V2=1 the hour gives way to lane liveness
 * (lib/fleet/lane-liveness.ts): a pending job waits while a machine or tab
 * that could take it is up, and fails after JOB_EXPIRE_NO_RUNNER_MS with none.
 */

import type { getServiceSupabase } from "@/lib/supabase/service";
import { isPinnedToRealm } from "./editor-session";
import {
	CONTAINER_MAX_RETRIES,
	isContainerFallbackEnabled,
} from "./fallback-policy";
import { mayRunAgain, paidRunIsOver } from "./retry-chain";
import { declinedDownloadEndsJob, isRetryableBrowserError } from "./retryable";
import { lacksCloudCompute } from "./vision-tab-route";
import { isLlmLongJobTool, LLM_STALE_AFTER_MS } from "./llm-job-tools";
import {
	isTranscribeJobTool,
	TRANSCRIBE_JOB_TOOLS,
	TRANSCRIBE_STALE_AFTER_MS,
} from "./transcribe-job-tools";
import { isComfyTool, isSidecarTool, shouldStampComfyJob } from "../fleet/features";
import { TRANSLATE_TOOL } from "../fleet/machine-translate";
import {
	jobExpireNoRunnerMs,
	jobExpiryV2Enabled,
	type LaneLiveness,
	laneForTool,
	laneNoun,
	loadLaneLiveness,
	toolHasLiveRunner,
} from "../fleet/lane-liveness";
import { isSaladTranscribeTool } from "../fleet/transcribe-replica";
import { recordCapabilityFromOutcome } from "../fleet/capability-outcome";
import { retargetProductLabJob, syncDomainOnJobEnd } from "./job-domain-sync";
import { isBlockedByPrerequisite, type JobQueueItem, jobQueueItemFromRow } from "./job-queue";
import { loadLiveJobQueue } from "./job-queue-server";
import { lastHeardAt } from "../fleet/quiet";
import { loadMachines, markUnhealthy } from "../fleet/registry";
import { isOwnGpuInstanceId } from "../fleet/own-gpu";
import { studioJobCanRunAgain } from "../fleet/own-machine-studio";
import { dropDeadPin } from "../fleet/retry-pin";
import type { MachineView, PendingJob } from "../fleet/types";
import { studioRetryArgs } from "./studio-session";
import { tabVisionFallback } from "./vision-fallback";
import { hasExternalStamp } from "../generators/external-marker";
import { hasWorkflowKeyArg } from "../llm/own-keys/job-tools";
import { hasWorkflowMachineArg, WORKFLOW_MACHINE_ARG, WORKFLOW_STAMP_TTL_MS, workflowMachineOf } from "@/lib/fleet/workflow-stamp";
import { offerJob } from "@/lib/fleet/job-offer";
import { holdLane } from "@/lib/fleet/lane-holds";
import { holdForOwnCloud } from "@/lib/fleet/own-cloud";

type Supabase = ReturnType<typeof getServiceSupabase>;

/**
 * A running job whose row hasn't been touched in this long is stalled. Matches
 * the relay's IDLE_TIMEOUT_MS and mcp_job_status's poll cutoff so every path
 * agrees on when an executor is "gone". Whisper tools use
 * TRANSCRIBE_STALE_AFTER_MS instead — see jobStaleAfterMs.
 */
export const JOB_STALE_AFTER_MS = 120_000;

/**
 * A tab heartbeats every 12s while it transcribes. This long with no PATCH
 * means the window was closed. The cloud job then continues from the chunks
 * already saved. A cloud machine keeps the long Whisper window.
 */
export const LOCAL_BROWSER_HANDOFF_MS = JOB_STALE_AFTER_MS;

export function localBrowserTranscribeProgress(progress: unknown): boolean {
	const message = (progress as { message?: unknown } | null)?.message;
	return typeof message === "string" && message.startsWith("Local Browser");
}

/**
 * A transcription a browser page claimed (a user's tab or a box's Chrome:
 * getDeviceId's `dev_` ids) heartbeats from a Web Worker every 12 s, even
 * while Whisper holds the main thread. Before its first "Local Browser" line
 * (loading Whisper, the download, the audio) it has no other clue, and the
 * 6-hour cloud window held 26 claims of a crash-looping box page for hours
 * (2026-11-07). The worker beats from the claim on, so three minutes of quiet
 * is fifteen missed beats: the page is gone. Ten minutes held each of 12
 * claims of two looping 3060 pages that long on 2026-11-19, and the box's
 * one-transcription cap (box-transcribe-cap.ts) waits on this window.
 */
export const BROWSER_CLAIM_STALE_AFTER_MS = 3 * 60_000;

/** Claimed by a browser page rather than a transcription or vision server. */
export function claimedByBrowserPage(claimedBy: unknown): boolean {
	return typeof claimedBy === "string" && claimedBy.startsWith("dev_");
}

/**
 * A machine of ours (a rented box, a Salad replica, a person's own cloud
 * machine) checks in on the job it runs every MACHINE_CHECKIN_MS: the claim
 * beat or the lease renew, each carrying the step it is on. Two missed
 * check-ins and the job is called stalled: it is retried once elsewhere, then
 * failed (resolveStalledJob). A page (`dev_`) keeps its own windows, since a
 * hidden tab's timers slow down. A person's own GPU (the desktop app and the
 * AWS panel, lib/fleet/own-gpu.ts) counts as a machine once its job says it
 * checks in ({@link DESKTOP_CHECKIN_KEY} in the progress: desktop 0.1.2 and
 * later). An older desktop app reports only when its progress moves, and the
 * panel when a job starts and when it ends: they keep the tool's own window.
 */
export const MACHINE_CHECKIN_MS = 10_000;
export const MACHINE_MISSED_CHECKINS = 2;
/** Two check-ins and a few seconds for a slow request. */
export const MACHINE_SILENCE_MS = MACHINE_CHECKIN_MS * MACHINE_MISSED_CHECKINS + 5_000;

/** The progress field a desktop app that checks in every MACHINE_CHECKIN_MS sets on its job. */
export const DESKTOP_CHECKIN_KEY = "checkInEveryMs";

/** Whether a job's progress says its runner checks in every MACHINE_CHECKIN_MS. */
export function progressChecksIn(progress: unknown): boolean {
	if (!progress || typeof progress !== "object" || Array.isArray(progress)) return false;
	const every = (progress as Record<string, unknown>)[DESKTOP_CHECKIN_KEY];
	return typeof every === "number" && every > 0 && every <= MACHINE_CHECKIN_MS;
}

/**
 * Claimed by one of our machines' own loops: not a page, and a person's own GPU
 * only when its job says it checks in (`progress`).
 */
export function claimedByMachine(claimedBy: unknown, progress?: unknown): boolean {
	if (typeof claimedBy !== "string" || claimedBy.trim() === "" || claimedBy.startsWith("dev_")) return false;
	if (isOwnGpuInstanceId(claimedBy)) return progressChecksIn(progress);
	return true;
}

/** Who checks in on a running job, for the job list: a machine of ours, the desktop app, or a page. */
export function checkInRunner(claimedBy: unknown): "machine" | "desktop" | "browser" | null {
	if (typeof claimedBy !== "string" || !claimedBy.trim()) return null;
	if (claimedBy.startsWith("dev_")) return "browser";
	if (claimedBy.startsWith("gpu-desktop-")) return "desktop";
	return "machine";
}

/** Wan / auto-rig sit quiet longer than a Chrome render. */
export const COMFY_STALE_AFTER_MS = 30 * 60_000;

/** FFmpeg + the nudity check + Qwen layout can sit quiet longer than a Chrome render. */
export const QC_STALE_AFTER_MS = 10 * 60_000;

/**
 * A machine's own translation (lib/fleet/machine-translate.ts). A machine that was started for it waits up to ten
 * minutes for the program that runs the models (PROGRAM_WAIT in workers/ai-image-video/src/translate-box.mjs), and
 * says the same thing all that time. After that each sentence moves it.
 */
export const TRANSLATE_STALE_AFTER_MS = 15 * 60_000;

/** Never-claimed `pending` row. Long enough for a busy fleet; short enough
 * that one stuck export cannot starve later Comfy work all afternoon. */
export const PENDING_UNCLAIMED_MS = 60 * 60_000;

/**
 * A layout check nobody claimed. The Director lets a check go after four
 * minutes (lib/ai-director/background-jobs.ts); the pipeline agent's copy of
 * the same check sat the full hour with every vision box offline. Ten
 * minutes covers a box that is booting, and the failure names the cause.
 */
export const QC_PENDING_UNCLAIMED_MS = 10 * 60_000;

/**
 * A HighLevel workflow's job waits for its agency's or location's own machines, and their upkeep
 * is what fails it: 20 minutes for a Hugging Face Space that does not start, 3 hours for a Clore
 * or SaladCloud pool with nothing up, at the next passes when the connection is gone
 * (integrations/highlevel-workflows space.ts and pool.ts). While a machine of theirs is up and works
 * through its queue, a job may wait as long as its stamp allows a machine to take it, and no longer.
 */
export const WORKFLOW_PENDING_UNCLAIMED_MS = WORKFLOW_STAMP_TTL_MS;

/** How long a never-claimed row of this tool may wait. */
export function pendingUnclaimedMs(tool: string | null | undefined, args?: Record<string, unknown> | null): number {
	if (hasWorkflowMachineArg(args)) return WORKFLOW_PENDING_UNCLAIMED_MS;
	return tool === "queue_qc_render" ? QC_PENDING_UNCLAIMED_MS : PENDING_UNCLAIMED_MS;
}

/**
 * JOB_EXPIRY_V2 (lib/fleet/lane-liveness.ts): a never-claimed row of a lane
 * the fleet serves waits while a runner that could take it is live, and fails
 * after this long with none. The layout check keeps its ten minutes. Null
 * when the fixed window applies: the flag is off, or no machine scan returns
 * the tool. Transcription never expires either way.
 */
export function pendingNoRunnerMs(row: {
	tool?: string | null;
	args?: Record<string, unknown> | null;
}): number | null {
	if (!jobExpiryV2Enabled()) return null;
	// A HighLevel workflow's job waits for the machines its stamp names, never one of the fleet's, and
	// the fleet's liveness says nothing about those: it ends on the fixed cap (pendingUnclaimedMs:
	// WORKFLOW_PENDING_UNCLAIMED_MS for a machine-stamped job), not on the shorter no-machine window.
	if (hasWorkflowKeyArg(row.args) || hasWorkflowMachineArg(row.args)) return null;
	const lane = laneForTool(row.tool, row.args);
	if (!lane || lane === "transcribe") return null;
	return row.tool === "queue_qc_render" ? QC_PENDING_UNCLAIMED_MS : jobExpireNoRunnerMs();
}

export { TRANSCRIBE_STALE_AFTER_MS, LLM_STALE_AFTER_MS };

/** Per-tool silence window. Renders die at 2 minutes; Whisper / Qwen SVG may sit quiet. */
export function jobStaleAfterMs(
	tool?: string | null,
	_args?: Record<string, unknown> | null,
	progress?: unknown,
	claimedBy?: string | null,
): number {
	if (isSaladTranscribeTool(tool) && localBrowserTranscribeProgress(progress)) {
		return LOCAL_BROWSER_HANDOFF_MS;
	}
	if (claimedByMachine(claimedBy, progress)) return MACHINE_SILENCE_MS;
	return toolStaleAfterMs(tool, claimedBy);
}

/**
 * The tool's own window, whoever runs it: how long a page may go quiet, and
 * how long a machine that still checks in may stay on one step
 * (sweepStuckSteps).
 */
export function toolStaleAfterMs(tool?: string | null, claimedBy?: string | null): number {
	if (isTranscribeJobTool(tool)) {
		return claimedByBrowserPage(claimedBy) ? BROWSER_CLAIM_STALE_AFTER_MS : TRANSCRIBE_STALE_AFTER_MS;
	}
	if (isLlmLongJobTool(tool)) return LLM_STALE_AFTER_MS;
	if (
		tool === "queue_qc_render" ||
		tool === "media_understand" ||
		tool === "source_index_moments" ||
		tool === "source_index_segments" ||
		tool === "source_search_vision" ||
		// Card meaning vectors: seconds of work, but a tab's first load fetches its model.
		tool === "source_embed_cards"
	) {
		return QC_STALE_AFTER_MS;
	}
	// Up to 180 stills. A quiet pass used to die at 2 minutes, before any frame was saved.
	if (tool === "source_index_vision") return COMFY_STALE_AFTER_MS;
	// Separating the voices reports every 30 s, but a long file's matching step can pause longer.
	if (tool === "source_index_speakers") return COMFY_STALE_AFTER_MS;
	if (tool && isComfyTool(tool)) return COMFY_STALE_AFTER_MS;
	// Rooms and bakes: a wall fix on a person's own Space waits for their studio Space, which may first
	// start up and load its model (up to 15 min, studio-edit.mjs). Two minutes held a working Space (2026-12-22).
	if (laneForTool(tool) === "blender") return COMFY_STALE_AFTER_MS;
	// A page that translates keeps the two minutes.
	if (tool === TRANSLATE_TOOL && claimedByMachine(claimedBy)) return TRANSLATE_STALE_AFTER_MS;
	// A caption that a machine writes with its own model, as it does clip ideas: loading it may take three minutes with
	// nothing new to say (START_TIMEOUT_MS in workers/ai-image-video/src/machine-llm.mjs).
	if (tool === "generate_social_meta" && claimedByMachine(claimedBy)) return LLM_STALE_AFTER_MS;
	return JOB_STALE_AFTER_MS;
}

/** How many stalled rows one sweep resolves, so a cron tick stays bounded. */
const SWEEP_LIMIT = 50;

export interface StaleJobRow {
	id: string;
	user_id: string;
	tool: string;
	args: Record<string, unknown> | null;
	attempts: number | null;
	progress: unknown;
	status: string;
	created_at?: string;
	updated_at: string;
	instance_id?: string | null;
	claimed_by?: string | null;
}

/** True when a claimed job has gone quiet for longer than the heartbeat gap. */
export function isJobStalled(
	row: {
		status: string;
		updated_at: string;
		tool?: string | null;
		args?: Record<string, unknown> | null;
		progress?: unknown;
		claimed_by?: string | null;
	},
	now = Date.now(),
): boolean {
	if (row.status !== "running") return false;
	// A job on a person's own AI account has no executor of ours to go quiet: the
	// vendor is asked where it stands (lib/generators/external-job.ts), and that
	// file's age cap ends one that never finishes.
	if (hasExternalStamp(row.args)) return false;
	const updatedAt = new Date(row.updated_at).getTime();
	if (!Number.isFinite(updatedAt)) return false;
	return now - updatedAt > jobStaleAfterMs(row.tool, row.args ?? null, row.progress, row.claimed_by);
}

function rowCreatedAtMs(row: {
	created_at?: string;
	updated_at: string;
	args?: Record<string, unknown> | null;
}): number {
	const parsed = Date.parse(row.created_at || row.updated_at);
	const created = Number.isFinite(parsed) ? parsed : Date.parse(row.updated_at);
	// A job put back to pending (vision wait, question yield, resume) has waited
	// only since then; created_at would expire it on the next sweep.
	const requeued = Number(row.args?.__requeuedAt);
	return Number.isFinite(requeued) && requeued > created ? requeued : created;
}

/** True when a job has sat `pending` (never claimed) longer than an hour.
 * Transcription stays pending until a machine takes it.
 *
 * With JOB_EXPIRY_V2 a job of a lane the fleet serves also needs `liveness`
 * (lib/fleet/lane-liveness.ts): it expires once no runner that could take it
 * has been seen for JOB_EXPIRE_NO_RUNNER_MS. Without `liveness` it is left
 * for the sweep, which reads the fleet once per tick. */
export function isPendingUnclaimed(
	row: {
		status: string;
		created_at?: string;
		updated_at: string;
		tool?: string | null;
		args?: Record<string, unknown> | null;
		user_id?: string | null;
	},
	now = Date.now(),
	liveness?: LaneLiveness | null,
): boolean {
	if (row.status !== "pending") return false;
	if (isTranscribeJobTool(row.tool)) return false;
	const createdAt = rowCreatedAtMs(row);
	if (!Number.isFinite(createdAt)) return false;
	const noRunnerMs = pendingNoRunnerMs(row);
	if (noRunnerMs !== null) {
		return (
			now - createdAt > noRunnerMs &&
			liveness != null &&
			!toolHasLiveRunner(row.tool, row.args, liveness, { userId: row.user_id, withinMs: noRunnerMs, createdAt })
		);
	}
	return now - createdAt > pendingUnclaimedMs(row.tool, row.args);
}

/**
 * Say where it died. The last progress snapshot is the only clue a caller has
 * about *what* stalled, so quote it instead of a bare timeout.
 */
export function stalledJobMessage(progress: unknown, idleMs: number): string {
	const p = (progress ?? {}) as {
		phase?: unknown;
		message?: unknown;
		progress?: unknown;
	};
	const pct =
		typeof p.progress === "number" ? `${Math.round(p.progress)}%` : null;
	const where =
		typeof p.message === "string" && p.message
			? p.message
			: typeof p.phase === "string" && p.phase
				? p.phase
				: null;
	const at = [pct, where ? `“${where}”` : null].filter(Boolean).join(" — ");
	const mins = Math.max(1, Math.round(idleMs / 60_000));
	return `The browser or worker running this job stopped responding${
		at ? ` at ${at}` : ""
	} (no progress for ${mins}m).`;
}

/**
 * Why a pending job failed. `noRunner` is the JOB_EXPIRY_V2 sweep's case: no
 * machine or tab that could take the job was seen in that window.
 */
export function pendingUnclaimedMessage(
	queuedMs: number,
	tool?: string | null,
	noRunner?: { windowMs: number; args?: Record<string, unknown> | null },
): string {
	const mins = Math.max(1, Math.round(queuedMs / 60_000));
	if (tool === "queue_qc_render") {
		return `No checking machine came online in ${mins}m, so the render was not checked.`;
	}
	const lane = noRunner ? laneForTool(tool, noRunner.args) : null;
	if (noRunner && lane) {
		const idle = Math.max(1, Math.round(noRunner.windowMs / 60_000));
		return `No ${laneNoun(lane)} that could run this job was online in the last ${idle}m (queued ${mins}m).`;
	}
	return `Queued for ${mins}m without a machine claiming it.`;
}

/**
 * Retries a vision index pass gets when the machine holding it went away.
 * Salad takes a machine back without notice, and its id never returns: on
 * 2026-11-11 four of seven failed segment jobs were that (the machine's last
 * heartbeat within seconds of the job's last write). Such a stall says
 * nothing about the job, and the pass resumes from what is saved
 * (lib/source/vision/saved-resume.ts), so each retry starts where the last
 * machine stopped. With the single retry every other stall gets, a second
 * lost machine ended the batch until someone re-queued it by hand.
 */
export const LOST_MACHINE_MAX_RETRIES = 10;

/** A holder not seen for this long when its job is called stalled is gone, not busy (it heartbeats every 10 s). */
export const LOST_MACHINE_QUIET_MS = 3 * 60_000;

/** The passes that save as they go: a retry of one picks up from the saved rows. */
export function isResumableIndexPass(tool: string | null | undefined): boolean {
	return typeof tool === "string" && tool.startsWith("source_index_");
}

/** True when the machine was last seen long enough ago to be gone. Unknown (no row, no time) is not lost. */
export function machineWasLost(lastSeenAt: string | number | null | undefined, now = Date.now()): boolean {
	const seen = typeof lastSeenAt === "number" ? lastSeenAt : Date.parse(String(lastSeenAt ?? ""));
	return Number.isFinite(seen) && now - seen >= LOST_MACHINE_QUIET_MS;
}

/** How many attempts a stalled job of this tool may have had and still be retried. */
/**
 * A transcription resumes from its saved chunks (lib/fleet/transcribe-persist.ts), so each retry
 * starts where the last page stopped. A box page that goes quiet partway (box-page-transcribe-loop)
 * would otherwise end a long file on its second stall: a CPU Space, retrying on itself, finishes it.
 */
export const TRANSCRIBE_MAX_RETRIES = 3;

export function stallRetryCap(tool: string | null | undefined, machineLost: boolean): number {
	if (machineLost && isResumableIndexPass(tool)) return LOST_MACHINE_MAX_RETRIES;
	if (isSaladTranscribeTool(tool)) return TRANSCRIBE_MAX_RETRIES;
	return CONTAINER_MAX_RETRIES;
}

/**
 * Whether a stalled index pass lost its machine. A box that crashed and came
 * back under the same id is heartbeating again: that stall counts against the
 * job as before. False when the fleet row cannot be read.
 */
async function holderMachineLost(supabase: Supabase, row: StaleJobRow, now: number): Promise<boolean> {
	if (!row.instance_id || !isResumableIndexPass(row.tool)) return false;
	try {
		const { data } = await supabase
			.from("worker_instances")
			.select("*")
			.eq("instance_id", row.instance_id)
			.maybeSingle();
		return machineWasLost(data?.last_seen_at ? lastHeardAt(data, now) : null, now);
	} catch {
		return false;
	}
}

export interface StaleResolution {
	/** The row was still stale when we wrote to it, so we marked it errored. */
	failed: boolean;
	/** New worker-only attempt, when the failure was worth another try. */
	retryJobId: string | null;
	error: string;
}

/**
 * Whether a stalled job can be handed to the cloud worker for another go.
 * A realm-pinned editor session cannot: the project it edits exists only in that
 * realm's memory (or in the template its session will be woken onto), so a fresh
 * attempt elsewhere has nothing to edit. A clip the person's studio makes for an
 * edit can: only its place is the edit's (studioJobCanRunAgain).
 */
function canRedispatch(row: StaleJobRow, machineLost = false): boolean {
	const args = row.args ?? {};
	// A workflow's stamp is good for a day. After that no machine may take the job again.
	if (hasWorkflowMachineArg(args) && !workflowMachineOf(args, row.user_id)) return false;
	// Never a box's or a tab's: a job on a person's own AI account is not run again here.
	if (hasExternalStamp(args)) return false;
	if (isPinnedToRealm(args) && !studioJobCanRunAgain(row.tool, args)) return false;
	if (args.__retried === true) return false;
	if ((row.attempts ?? 0) >= stallRetryCap(row.tool, machineLost)) return false;
	// The transcription machine resumes saved chunks. That does not depend on
	// the headless-Chrome fallback switch.
	if (isSaladTranscribeTool(row.tool)) return true;
	// A job one of our machines dropped goes back on the queue for the next one.
	if (claimedByMachine(row.claimed_by, row.progress)) return true;
	return isContainerFallbackEnabled();
}

/** Pending-unclaimed rows are already on the fleet queue. One resubmit
 * without requiring the Salad fallback switch — that leftover generate_run
 * was worker-only and still starved later Comfy work. */
function canResubmitPending(row: StaleJobRow, tabFallback = false): boolean {
	const args = row.args ?? {};
	if (hasExternalStamp(args)) return false;
	// The workflow step knows this job's id: a copy would be a second run it never hears about.
	// (A machine-stamped one has already waited out its scope's own machines: WORKFLOW_PENDING_UNCLAIMED_MS.)
	if (hasWorkflowKeyArg(args) || hasWorkflowMachineArg(args)) return false;
	if (isPinnedToRealm(args) && !studioJobCanRunAgain(row.tool, args)) return false;
	if (args.__retried === true) return false;
	// A check with no machine to run it would only wait out another window,
	// unless the user's own tab can run it (lib/mcp/vision-fallback.ts).
	if (row.tool === "queue_qc_render" && !tabFallback) return false;
	return (row.attempts ?? 0) < CONTAINER_MAX_RETRIES;
}

/** What a machine said when its job went quiet: whether it answered at all. */
export type MachineAnswer = "responding" | "not_responding" | "unknown";

/** How long the machine has to answer "are you there?". */
const MACHINE_ASK_TIMEOUT_MS = 4_000;

/**
 * Ask the machine that held a stalled job whether it is still there (GET
 * /readyz on its control address; any answer counts, even a 503). A machine
 * that does not answer is marked unhealthy, so nothing more is sent to it
 * until its next heartbeat. Unknown when it has no address we can call.
 */
export async function askMachine(
	supabase: Supabase,
	instanceId: string,
	fetchImpl: typeof fetch = fetch,
): Promise<MachineAnswer> {
	let controlUrl: string | null = null;
	try {
		const { data } = await supabase.from("worker_instances").select("control_url").eq("instance_id", instanceId).maybeSingle();
		controlUrl = ((data as { control_url?: string | null } | null)?.control_url ?? "").trim() || null;
	} catch {
		return "unknown";
	}
	if (!controlUrl) return "unknown";
	try {
		await fetchImpl(`${controlUrl.replace(/\/$/, "")}/readyz`, { signal: AbortSignal.timeout(MACHINE_ASK_TIMEOUT_MS) });
		return "responding";
	} catch {
		await markUnhealthy(instanceId, "stopped checking in on a job and did not answer", supabase).catch(() => undefined);
		return "not_responding";
	}
}

/** The error a machine's stalled job ends with: what it was doing, whether the machine answered, and what happens next. */
export function machineStalledMessage(progress: unknown, idleMs: number, answer: MachineAnswer, retrying: boolean): string {
	const base = stalledJobMessage(progress, idleMs);
	const why =
		answer === "not_responding"
			? "The machine running it stopped checking in and does not respond."
			: answer === "responding"
				? "The machine running it still responds but stopped reporting on this job."
				: "The machine running it stopped checking in.";
	return `${base} ${why} ${retrying ? "Trying once more on another machine." : "It was already retried once."}`;
}

/**
 * Said after a stalled editor call. Such a call changes a project held in a
 * page's memory, and a page that went quiet (a background tab Chrome slowed
 * down, say) can still finish it after the job was failed: the edit is then on
 * the timeline, and calling again adds it a second time.
 */
export function editMayHaveLandedNote(tool: string): string {
	return tool.startsWith("editor_") && tool !== "editor_state"
		? " It may still have been applied in that tab: call editor_state before calling it again."
		: "";
}

/**
 * Mark one stalled job errored and, when it's retryable, enqueue a worker-only
 * attempt. The UPDATE re-checks status and the staleness cutoff, so a job that
 * heartbeats between the read and the write keeps running.
 */
export async function resolveStalledJob(
	supabase: Supabase,
	row: StaleJobRow,
	now = Date.now(),
): Promise<StaleResolution> {
	const idleMs = now - new Date(row.updated_at).getTime();
	// settleExternalJob alone ends a job on a person's own AI account.
	if (hasExternalStamp(row.args)) return { failed: false, retryJobId: null, error: stalledJobMessage(row.progress, idleMs) };
	const redispatch = canRedispatch(row, await holderMachineLost(supabase, row, now));
	const machine = claimedByMachine(row.claimed_by, row.progress) ? await askMachine(supabase, String(row.claimed_by)) : null;
	const error = `${
		machine ? machineStalledMessage(row.progress, idleMs, machine, redispatch) : stalledJobMessage(row.progress, idleMs)
	}${editMayHaveLandedNote(row.tool)}`;
	const args = row.args ?? {};

	const update: Record<string, unknown> = {
		status: "error",
		error,
		updated_at: new Date(now).toISOString(),
	};
	// Claim the retry here so the /api/worker/pending drain doesn't also
	// re-enqueue this row and run the job twice.
	if (redispatch) update.args = { ...args, __retried: true };

	const { data: claimed } = await supabase
		.from("mcp_jobs")
		.update(update)
		.eq("id", row.id)
		.eq("status", "running")
		.lt(
			"updated_at",
			new Date(now - jobStaleAfterMs(row.tool, row.args, row.progress, row.claimed_by)).toISOString(),
		)
		.select("id")
		.maybeSingle();
	if (!claimed) return { failed: false, retryJobId: null, error };

	// Alive but not working on it: that kind of work is not given to this
	// machine again until the owner clears it (lib/fleet/lane-holds.ts). The
	// retry goes elsewhere. One that does not answer is unhealthy already.
	if (machine === "responding" && row.claimed_by) {
		const lane = laneForTool(row.tool, args);
		if (lane) {
			await holdLane(supabase, String(row.claimed_by), {
				lane,
				reason: "stalled",
				jobId: row.id,
				tool: row.tool,
				detail: error,
			});
		}
	}

	// A transcription that stalled in a box's tab says that tab cannot run
	// Whisper; the box stops being offered that work.
	await recordCapabilityFromOutcome(supabase, {
		instanceId: row.instance_id,
		jobId: row.id,
		tool: row.tool,
		args,
		error,
		progress: row.progress,
	});

	return finishStaleResolution(supabase, row, redispatch, error);
}

/**
 * Cancel a never-claimed pending job and, when allowed, insert a fresh
 * pending row so the work gets another hour on the queue.
 *
 * Under JOB_EXPIRY_V2 a job of a known lane fails only with `liveness` in
 * hand and no runner in it that could take the job.
 */
export async function resolvePendingUnclaimedJob(
	supabase: Supabase,
	row: StaleJobRow,
	now = Date.now(),
	liveness?: LaneLiveness | null,
): Promise<StaleResolution> {
	const queuedMs = now - rowCreatedAtMs(row);
	const noRunnerMs = pendingNoRunnerMs(row);
	const error =
		noRunnerMs === null
			? pendingUnclaimedMessage(queuedMs, row.tool)
			: pendingUnclaimedMessage(queuedMs, row.tool, { windowMs: noRunnerMs, args: row.args });
	// A runner that could take it is up, or nobody could read the fleet: it waits.
	if (
		noRunnerMs !== null &&
		(!liveness ||
			toolHasLiveRunner(row.tool, row.args, liveness, {
				userId: row.user_id,
				withinMs: noRunnerMs,
				createdAt: rowCreatedAtMs(row),
			}))
	) {
		return { failed: false, retryJobId: null, error };
	}
	// Waiting its turn is not "no machine claimed it". Expiring it here failed
	// the 7th of 10 queued renders and every clip job parked on a long vision run.
	if (await waitingOnLiveJob(supabase, row)) {
		return { failed: false, retryJobId: null, error };
	}
	const tabFallback =
		row.tool === "queue_qc_render" && (await tabVisionFallback(supabase, row.user_id, row)) !== null;
	const resubmit = canResubmitPending(row, tabFallback);
	const args = row.args ?? {};

	const update: Record<string, unknown> = {
		status: "error",
		error,
		updated_at: new Date(now).toISOString(),
	};
	if (resubmit) update.args = { ...args, __retried: true };

	const stillPending = supabase
		.from("mcp_jobs")
		.update(update)
		.eq("id", row.id)
		.eq("status", "pending");
	const { data: claimed } = await (noRunnerMs === null
		? stillPending.lt("created_at", new Date(now - pendingUnclaimedMs(row.tool, row.args)).toISOString())
		: stillPending.lt("created_at", new Date(now - noRunnerMs).toISOString())
	)
		.select("id")
		.maybeSingle();
	if (!claimed) return { failed: false, retryJobId: null, error };

	return finishStaleResolution(supabase, row, resubmit, error);
}

/**
 * After the stale row is errored: hand it to a retry, or — when there is no
 * retry — fail the domain rows it held. A retry keeps the same args, so it
 * syncs those rows itself; leave them alone.
 */
async function finishStaleResolution(
	supabase: Supabase,
	row: StaleJobRow,
	retry: boolean,
	error: string,
): Promise<StaleResolution> {
	const args = row.args ?? {};
	const retryJobId = retry ? await enqueueWorkerRetry(supabase, row) : null;
	if (retryJobId) {
		await persistRetryJobId(supabase, row.id, retryJobId, args);
		await retargetProductLabJob(supabase, row.id, retryJobId).catch(() => {});
	} else {
		await syncDomainOnJobEnd(
			supabase,
			{ id: row.id, tool: row.tool, user_id: row.user_id, args },
			{ status: "error", error },
		);
	}
	return { failed: true, retryJobId, error };
}

/**
 * True while a pending job is held back by another live job of the same user:
 * a prerequisite, the render lane, or the vision run it parked on.
 */
export async function waitingOnLiveJob(
	supabase: Supabase,
	row: StaleJobRow,
): Promise<boolean> {
	let items: JobQueueItem[];
	try {
		({ items } = await loadLiveJobQueue(supabase, row.user_id));
	} catch {
		return false;
	}
	const visionWait = row.args?.__visionWait;
	if (typeof visionWait === "string" && items.some((i) => i.id === visionWait)) {
		return true;
	}
	const job =
		items.find((i) => i.id === row.id) ??
		jobQueueItemFromRow({
			id: row.id,
			tool: row.tool,
			status: row.status,
			args: row.args,
			created_at: row.created_at ?? row.updated_at,
			queue_position: null,
		});
	return isBlockedByPrerequisite(job, items);
}

/**
 * A retry pinned to a box that is gone waits out another hour and fails, so the
 * pin goes when its box is silent. If the fleet cannot be read the pin stays:
 * dropping a live one would send model- or session-bound work anywhere.
 */
async function withoutDeadPin(
	supabase: Supabase,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	try {
		return dropDeadPin(args, await loadMachines(supabase), Date.now());
	} catch {
		return args;
	}
}

/**
 * A worker-only retry keeps the failed job's place in the queue: both claims
 * order by created_at (the v1 pending scan and claim_mcp_jobs_v2), and a retry
 * stamped "now" went behind every older job. On 2026-11-08 two vision index
 * retries sat behind hours-long speaker jobs created the same night and
 * expired unclaimed after 65 minutes. Its wait clock restarts instead, through
 * `__requeuedAt` (rowCreatedAtMs and the soft-pin clock read the later of the
 * two), so keeping the old created_at does not expire it on the next sweep.
 *
 * Not for a retry offered to the user's tab (its 45 s / 2 min tab holds count
 * from created_at) or for transcription (an editor box's grace before it takes
 * one from Salad counts from created_at, and a transcription never expires).
 */
type RetrySource = Pick<StaleJobRow, "tool" | "created_at">;

function keepsQueuePlace(row: RetrySource, offeredToTab: boolean): boolean {
	if (offeredToTab) return false;
	if (isTranscribeJobTool(row.tool)) return false;
	return typeof row.created_at === "string" && Number.isFinite(Date.parse(row.created_at));
}

/** The worker-only retry's args: `__requeuedAt` restarts its wait when it keeps its place. */
export function workerRetryArgs(
	row: RetrySource,
	retryArgs: Record<string, unknown>,
	now: number,
): Record<string, unknown> {
	const args: Record<string, unknown> = { ...retryArgs, __workerOnly: true };
	if (keepsQueuePlace(row, false)) args.__requeuedAt = now;
	return args;
}

/** The insert's created_at, when the retry keeps the failed job's place. */
export function workerRetryPlace(row: RetrySource, offeredToTab: boolean): { created_at?: string } {
	return keepsQueuePlace(row, offeredToTab) ? { created_at: row.created_at as string } : {};
}

/**
 * Insert the second attempt at a job: worker-only, or offered to the user's
 * own tab when it is a vision job a connected desktop can run
 * (lib/mcp/vision-fallback.ts).
 */
async function enqueueWorkerRetry(
	supabase: Supabase,
	row: StaleJobRow,
): Promise<string | null> {
	const {
		__retried: _drop,
		__deviceId: _pin,
		__sessionId: _session,
		__wakeTemplateId: _wake,
		...unpinnedArgs
	} = row.args ?? {};
	const cleanArgs = studioJobCanRunAgain(row.tool, row.args)
		? await studioRetryArgs({ supabase, userId: row.user_id, tool: row.tool, args: { ...unpinnedArgs, __sessionId: _session } })
		: unpinnedArgs;
	const retryArgs = await withoutDeadPin(supabase, cleanArgs);
	// A HighLevel workflow's job stays its scope's own machine's: its retry is not offered to a tab
	// (nobody is at one) and not held for the linked person's own cloud machine, whose pin would keep
	// it from the scope's pool while the stamp refuses that machine (lib/fleet/workflow-stamp.ts).
	const workflowJob = hasWorkflowMachineArg(retryArgs);
	const tabArgs = workflowJob ? null : await tabVisionFallback(supabase, row.user_id, { tool: row.tool, args: retryArgs });
	if (tabArgs) console.log(`[mcp] ${row.tool} retry offered to the user's tab: the backend failed it`);
	// The person's own machine (a Space, a RunPod pod) takes the retry when it can, as it would a
	// new job (lib/mcp/relay.ts enqueueJob): a retry is never handed to our machines past it.
	const workerArgs = tabArgs ? null : workerRetryArgs(row, retryArgs, Date.now());
	const held =
		workerArgs && row.user_id && !workflowJob
			? await holdForOwnCloud(supabase as never, { userId: row.user_id, tool: row.tool, args: workerArgs }).catch(() => null)
			: null;
	const { data: retry } = await supabase
		.from("mcp_jobs")
		.insert({
			user_id: row.user_id,
			tool: row.tool,
			args: tabArgs ?? held?.args ?? workerArgs,
			status: "pending",
			attempts: (row.attempts ?? 0) + 1,
			...workerRetryPlace(row, tabArgs != null),
		})
		.select("id")
		.maybeSingle();
	const retryId = (retry?.id as string | undefined) ?? null;
	if (retryId && !tabArgs) offerJob({ id: retryId, tool: row.tool, userId: row.user_id, args: held?.args ?? retryArgs });
	return retryId;
}

const ERROR_LOOKBACK_MS = 30 * 60_000;
const FAILED_SCAN_LIMIT = 200;
const MAX_RETRY_ENQUEUES = 25;

/** A failed job as the queue reads it to run it once more. */
export interface FailedJob {
	id: string;
	user_id: string;
	tool: string;
	args: Record<string, unknown> | null;
	error: string | null;
	attempts: number | null;
	instance_id: string | null;
	started_at: string | null;
	created_at: string;
	updated_at: string;
}

/** The jobs that failed in the last half hour and may run once more, oldest failure first. `stepsOnly`: those of HighLevel workflows alone. */
export async function failedJobsToRunAgain(supabase: Supabase, now: number, stepsOnly = false): Promise<FailedJob[]> {
	const errorSince = new Date(now - ERROR_LOOKBACK_MS).toISOString();
	const failed = supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, args, error, attempts, instance_id, started_at, created_at, updated_at")
		.eq("status", "error")
		.gte("updated_at", errorSince)
		.lt("attempts", CONTAINER_MAX_RETRIES);
	const { data } = await (stepsOnly ? failed.not(`args->${WORKFLOW_MACHINE_ARG}`, "is", null) : failed)
		.order("updated_at", { ascending: true })
		.limit(FAILED_SCAN_LIMIT);
	return ((data ?? []) as FailedJob[]).filter((j) => mayRunAgain({ ...j, status: "error" }) && !paidRunIsOver(j, now));
}

/**
 * Queues failed jobs once more, at most MAX_RETRY_ENQUEUES of them: for a machine that asks for work
 * (app/api/worker/pending/route.ts), and in the upkeep pass while machines are silent
 * (lib/fleet/quiet-wake.ts). Answers how many, and those the asking machine may be given at once.
 */
export async function runFailedJobsAgain(supabase: Supabase, errored: readonly FailedJob[], now: number): Promise<{ queued: number; jobs: PendingJob[] }> {
	const jobs: PendingJob[] = [];
	let queued = 0;
	let retryMachines: MachineView[] | null = null;
	for (const j of errored) {
		if (queued >= MAX_RETRY_ENQUEUES) break;
		const userId = j.user_id;
		const args = j.args ?? {};
		// "Not now" to a download on a plan without cloud processing: the no stands.
		if (await declinedDownloadEndsJob(j.error, () => lacksCloudCompute(userId, args))) continue;
		const marked = await supabase
			.from("mcp_jobs")
			.update({
				args: { ...args, __retried: true },
				updated_at: new Date().toISOString(),
			})
			.eq("id", j.id)
			.eq("status", "error")
			// The claim: two overlapping polls both read this row as unretried, and
			// status alone let both through, so one failed job ran three times.
			.eq("updated_at", j.updated_at)
			.select("id")
			.maybeSingle();
		if (!marked.data) continue;
		const { __retried: _drop, __retryJobId: _prior, ...ownArgs } = args;
		const cleanArgs = studioJobCanRunAgain(String(j.tool ?? ""), ownArgs)
			? await studioRetryArgs({ supabase, userId, tool: String(j.tool ?? ""), args: ownArgs })
			: ownArgs;
		retryMachines ??= await loadMachines(supabase);
		const unpinned = dropDeadPin(cleanArgs, retryMachines, now);
		// A vision job this box failed goes to the user's own tab when a
		// connected desktop can hold the models (lib/mcp/vision-fallback.ts);
		// the box may still take it after the grace window.
		const tabArgs = await tabVisionFallback(supabase, userId, { tool: String(j.tool ?? ""), args: unpinned });
		if (tabArgs) console.log(`[worker/pending] ${j.tool} retry offered to the user's tab: a box failed it`);
		// A worker-only retry keeps the failed job's queue place and restarts its
		// wait clock (workerRetryPlace).
		const retrySource = { tool: j.tool ?? "", created_at: j.created_at };
		const retryArgs: Record<string, unknown> = tabArgs ?? workerRetryArgs(retrySource, unpinned, now);
		// The person's own machine (a Space, a RunPod pod) takes the retry when it can, as it would a
		// new job (lib/mcp/relay.ts enqueueJob), never our machines past it.
		if (!tabArgs) {
			const held = await holdForOwnCloud(supabase as never, { userId, tool: String(j.tool ?? ""), args: retryArgs }).catch(() => null);
			if (held) Object.assign(retryArgs, held.args);
		}
		if (!tabArgs && shouldStampComfyJob(j.tool ?? "", retryArgs)) {
			retryArgs.__comfyJob = true;
		}
		// Keeps a user's tab off a vision / QC retry it cannot run.
		if (!tabArgs && isSidecarTool(j.tool ?? "", retryArgs)) {
			retryArgs.__sidecarJob = true;
		}
		const { data: inserted } = await supabase
			.from("mcp_jobs")
			.insert({
				user_id: userId,
				tool: j.tool,
				args: retryArgs,
				status: "pending",
				attempts: (j.attempts ?? 0) + 1,
				...workerRetryPlace(retrySource, tabArgs != null),
			})
			.select("id")
			.maybeSingle();
		// Pollers of the original id follow this to the retry (lib/mcp/retry-chain.ts).
		if (inserted?.id) {
			await supabase
				.from("mcp_jobs")
				.update({ args: { ...args, __retried: true, __retryJobId: inserted.id } })
				.eq("id", j.id)
				.eq("status", "error");
		}
		queued++;
		if (inserted?.id && !tabArgs) offerJob({ id: String(inserted.id), tool: j.tool ?? "", userId, args: retryArgs });
		// Made for an open edit: the next look offers that edit's own page (editorSessions).
		if (isPinnedToRealm(retryArgs)) continue;
		jobs.push({ userId, tool: j.tool ?? "", args, createdAt: now });
	}
	return { queued, jobs };
}

/**
 * Hand an already-failed job to the worker when its error was about the browser
 * it landed in rather than the request.
 *
 * `dispatchBrowserJob` retries a failure only while it still holds the HTTP
 * connection. A long-running tool is handed back as a poll handle the moment a
 * browser claims the job, so anything that went wrong after that was terminal for
 * the caller — `generate_run` claimed by a tab with no Generate section mounted
 * came back as "this browser session can't run it", with a worker sitting idle
 * that could have. This is that retry, reached from the poll instead.
 */
export async function redispatchFailedJob(
	supabase: Supabase,
	row: StaleJobRow & { error?: string | null },
): Promise<string | null> {
	if (row.status !== "error") return null;
	if (!isRetryableBrowserError(row.error)) return null;
	if (!canRedispatch(row) || paidRunIsOver(row)) return null;
	if (await declinedDownloadEndsJob(row.error, () => lacksCloudCompute(row.user_id, row.args ?? undefined))) return null;

	// `updated_at` is the claim: whoever writes first moves it, so a second poll
	// of the same job matches nothing and enqueues no duplicate render.
	const { data: claimed } = await supabase
		.from("mcp_jobs")
		.update({
			args: { ...(row.args ?? {}), __retried: true },
			updated_at: new Date().toISOString(),
		})
		.eq("id", row.id)
		.eq("status", "error")
		.eq("updated_at", row.updated_at)
		.select("id")
		.maybeSingle();
	if (!claimed) return null;

	const retryJobId = await enqueueWorkerRetry(supabase, row);
	if (retryJobId) {
		await persistRetryJobId(supabase, row.id, retryJobId, {
			...(row.args ?? {}),
			__retried: true,
		});
	}
	return retryJobId;
}

function retryJobIdFromArgs(args: Record<string, unknown> | null): string | null {
	const id = args?.__retryJobId;
	return typeof id === "string" && id.trim() ? id.trim() : null;
}

/** Persist the replacement id on the original row so later polls still see it. */
async function persistRetryJobId(
	supabase: Supabase,
	rowId: string,
	retryJobId: string,
	args: Record<string, unknown>,
): Promise<void> {
	await supabase
		.from("mcp_jobs")
		.update({
			args: { ...args, __retried: true, __retryJobId: retryJobId },
			updated_at: new Date().toISOString(),
		})
		.eq("id", rowId);
}

export function readRetryJobId(args: Record<string, unknown> | null): string | null {
	return retryJobIdFromArgs(args);
}

export interface SweepResult {
	scanned: number;
	failed: number;
	redispatched: number;
	pendingExpired: number;
	pendingRedispatched: number;
	/** JOB_EXPIRY_V2 only: rows past their window that a live runner could still take. */
	pendingWaiting?: number;
}

/** Rows one page of the JOB_EXPIRY_V2 pending pass reads, and the pages one tick may read. */
const PENDING_PAGE_ROWS = 200;
const PENDING_MAX_PAGES = 5;

/**
 * The waiting jobs whose window may be over, oldest first. Left out are transcriptions, which never expire, and a
 * HighLevel workflow's jobs until their own window (WORKFLOW_PENDING_UNCLAIMED_MS): a pass reads a limited number of
 * rows, and many of those would keep everybody else's from being ended.
 */
function pendingPast(supabase: Supabase, now: number, windowMs: number) {
	const before = (ms: number) => new Date(now - ms).toISOString();
	return supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, args, attempts, progress, status, created_at, updated_at, instance_id, claimed_by")
		.eq("status", "pending")
		.lt("created_at", before(windowMs))
		.not("tool", "in", `(${TRANSCRIBE_JOB_TOOLS.join(",")})`)
		.or(`args->>${WORKFLOW_MACHINE_ARG}.is.null,created_at.lt.${before(WORKFLOW_PENDING_UNCLAIMED_MS)}`)
		.order("created_at", { ascending: true })
		.order("id", { ascending: true });
}

/**
 * JOB_EXPIRY_V2's pending pass. Rows that wait on a live runner stay pending,
 * so the oldest-first read pages past them instead of stopping at `limit`
 * rows. The fleet and the owners' pages are read once, for every row past its
 * window; at most `limit` rows are resolved.
 */
async function sweepPendingByLiveness(
	supabase: Supabase,
	now: number,
	limit: number,
	out: SweepResult,
): Promise<void> {
	out.pendingWaiting = 0;
	const windowMs = Math.max(QC_PENDING_UNCLAIMED_MS, jobExpireNoRunnerMs());
	const rows: StaleJobRow[] = [];
	for (let page = 0; page < PENDING_MAX_PAGES; page++) {
		const from = page * PENDING_PAGE_ROWS;
		const { data, error } = await pendingPast(supabase, now, Math.min(QC_PENDING_UNCLAIMED_MS, jobExpireNoRunnerMs())).range(from, from + PENDING_PAGE_ROWS - 1);
		if (error || !data) break;
		rows.push(...(data as StaleJobRow[]));
		if (data.length < PENDING_PAGE_ROWS) break;
	}

	const due = new Set<string>();
	for (const row of rows) {
		const noRunnerMs = pendingNoRunnerMs(row);
		if (noRunnerMs !== null && now - rowCreatedAtMs(row) > noRunnerMs) due.add(row.id);
	}
	const liveness =
		due.size > 0
			? await loadLaneLiveness(supabase, {
					now,
					userIds: rows.filter((row) => due.has(row.id)).map((row) => row.user_id),
					windowMs,
				})
			: null;
	if (due.size > 0 && !liveness) {
		console.warn(`[mcp] pending expiry: the fleet could not be read; ${due.size} jobs keep waiting`);
	}

	let tried = 0;
	for (const row of rows) {
		if (tried >= limit) break;
		if (!isPendingUnclaimed(row, now, liveness)) {
			if (liveness && due.has(row.id)) out.pendingWaiting++;
			continue;
		}
		tried++;
		const res = await resolvePendingUnclaimedJob(supabase, row, now, liveness);
		if (res.failed) out.pendingExpired++;
		if (res.retryJobId) out.pendingRedispatched++;
	}
}

/**
 * Resolve every stalled job across all users. Called by lib/fleet/upkeep.ts on machines' polls and tabs' job lists (formerly the worker-monitor
 * cron so a job nobody is polling still reaches a terminal state.
 */
export async function sweepStalledJobs(
	supabase: Supabase,
	limit = SWEEP_LIMIT,
): Promise<SweepResult> {
	const now = Date.now();
	// The shortest window selects (a machine's two missed check-ins); isJobStalled applies each job's own.
	const cutoff = new Date(now - MACHINE_SILENCE_MS).toISOString();
	const { data: rows } = await supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, args, attempts, progress, status, created_at, updated_at, instance_id, claimed_by")
		.eq("status", "running")
		.lt("updated_at", cutoff)
		.order("updated_at", { ascending: true })
		.limit(limit);

	const out: SweepResult = {
		scanned: (rows ?? []).length,
		failed: 0,
		redispatched: 0,
		pendingExpired: 0,
		pendingRedispatched: 0,
	};
	for (const row of (rows ?? []) as StaleJobRow[]) {
		// The select uses the shortest cutoff so dead machines' jobs end fast.
		// Other jobs in that set are still alive until their own window elapses.
		if (!isJobStalled(row, now)) continue;
		const res = await resolveStalledJob(supabase, row, now);
		if (res.failed) out.failed++;
		if (res.retryJobId) out.redispatched++;
	}
	const stuck = await sweepStuckSteps(supabase, now, limit).catch(() => ({ failed: 0, redispatched: 0 }));
	out.failed += stuck.failed;
	out.redispatched += stuck.redispatched;

	if (jobExpiryV2Enabled()) {
		await sweepPendingByLiveness(supabase, now, limit, out);
		return out;
	}

	// The shortest window selects; isPendingUnclaimed applies each tool's own.
	const { data: pendingRows } = await pendingPast(supabase, now, QC_PENDING_UNCLAIMED_MS).limit(limit);
	for (const row of (pendingRows ?? []) as StaleJobRow[]) {
		if (!isPendingUnclaimed(row, now)) continue;
		const res = await resolvePendingUnclaimedJob(supabase, row, now);
		if (res.failed) out.pendingExpired++;
		if (res.retryJobId) out.pendingRedispatched++;
	}
	return out;
}

/** When a machine's job last moved to a new step (lib/mcp/job-progress.ts stepAtFor), epoch ms. */
export function stepAtOf(progress: unknown): number | null {
	if (!progress || typeof progress !== "object" || Array.isArray(progress)) return null;
	const at = (progress as Record<string, unknown>).stepAt;
	return typeof at === "number" && Number.isFinite(at) ? at : null;
}

/**
 * A machine that keeps checking in on a job whose step has not moved for the
 * tool's own window (the time a page may go quiet on it). Pure.
 */
export function isStepStuck(
	row: { status: string; tool?: string | null; claimed_by?: string | null; progress?: unknown },
	now = Date.now(),
): boolean {
	if (row.status !== "running" || !claimedByMachine(row.claimed_by, row.progress)) return false;
	const stepAt = stepAtOf(row.progress);
	if (stepAt == null) return false;
	return now - stepAt > toolStaleAfterMs(row.tool, row.claimed_by);
}

/** The error a job ends with when its machine checked in but its step never moved. */
export function stepStuckMessage(progress: unknown, stuckMs: number, retrying: boolean): string {
	const step = progressMessageOf(progress);
	const minutes = Math.max(1, Math.round(stuckMs / 60_000));
	return [
		`The machine running it kept checking in, but ${step ? `its step ("${step}")` : "its progress"} did not move for ${minutes} min, so it is stuck.`,
		"That kind of work is not sent to that machine again until it is cleared in Admin → Machines.",
		retrying ? "Trying once more on another machine." : "It was already retried once.",
	].join(" ");
}

function progressMessageOf(progress: unknown): string | null {
	if (!progress || typeof progress !== "object" || Array.isArray(progress)) return null;
	const m = (progress as Record<string, unknown>).message;
	return typeof m === "string" && m.trim() ? m.trim().slice(0, 120) : null;
}

/**
 * Running machine jobs still checked in on but stuck on one step: failed,
 * retried once elsewhere, and their lane held on the machine
 * (lib/fleet/lane-holds.ts).
 */
export async function sweepStuckSteps(
	supabase: Supabase,
	now = Date.now(),
	limit = SWEEP_LIMIT,
): Promise<{ failed: number; redispatched: number }> {
	const out = { failed: 0, redispatched: 0 };
	// The shortest tool window selects; isStepStuck applies each job's own.
	const cutoff = String(now - JOB_STALE_AFTER_MS);
	const { data: rows } = await supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, args, attempts, progress, status, created_at, updated_at, instance_id, claimed_by")
		.eq("status", "running")
		.lt("progress->>stepAt", cutoff)
		.limit(limit);
	for (const row of (rows ?? []) as StaleJobRow[]) {
		if (!isStepStuck(row, now)) continue;
		const stepAt = stepAtOf(row.progress) ?? now;
		const redispatch = canRedispatch(row, false);
		const error = stepStuckMessage(row.progress, now - stepAt, redispatch);
		const args = row.args ?? {};
		const update: Record<string, unknown> = { status: "error", error, updated_at: new Date(now).toISOString() };
		if (redispatch) update.args = { ...args, __retried: true };
		const { data: claimed } = await supabase
			.from("mcp_jobs")
			.update(update)
			.eq("id", row.id)
			.eq("status", "running")
			.eq("updated_at", row.updated_at)
			.select("id")
			.maybeSingle();
		if (!claimed) continue;
		const lane = laneForTool(row.tool, args);
		if (lane && row.claimed_by) {
			await holdLane(supabase, String(row.claimed_by), {
				lane,
				reason: "step_stuck",
				jobId: row.id,
				tool: row.tool,
				detail: error,
			});
		}
		const res = await finishStaleResolution(supabase, row, redispatch, error);
		if (res.failed) out.failed++;
		if (res.retryJobId) out.redispatched++;
	}
	return out;
}
