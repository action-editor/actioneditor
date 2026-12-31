/**
 * Fleet scheduler — source of truth.
 *
 * Never interrupt in-flight work. Classes on a box: Chrome interactive →
 * Comfy interactive → Chrome background. Occupancy ≠ history. yield:true even
 * when full. Background never grows the fleet. One live occupancy per
 * (user, job class) — Chrome work does not occupy the Comfy slot.
 */

import { editorVisionStampedFor, segmentBoxSees } from "./editor-vision-fallback";
import { isSegmentTool } from "@/lib/source/vision/segments";
import { isEmbedCardsTool } from "@/lib/text-embed/cards-job";
import { isDedicatedBoxUp, ownersHeldToDedicated } from "./dedicated";
import {
	cloreRunsComfy,
	cloreRunsStreetInterview,
	featurePasses,
	isComfyTool,
	isLlmChromeRelayTool,
	isQwen38TextTool,
	textJobUsesEditorPage,
	isSidecarTool,
	jobClassFor,
	jobClassForFeature,
	machineSatisfiesTool,
} from "./features";
import {
	isBlockedByPrerequisite,
	jobQueueItemFromRow,
	type JobQueueItem,
} from "@/lib/mcp/job-queue";
import type {
	AssignResult,
	AssignedComfyJob,
	AssignedUser,
	JobClass,
	GpuMode,
	MachineView,
	OccupancyRow,
	OccupancyUpdate,
	PendingJob,
} from "./types";
import { OCCUPANCY_LEASE_MS, PRESENCE_WINDOW_MS } from "./types";
import { OWN_GPU_PROVIDER, ownGpuTakes, ownGpuTakesComfy, ownGpuTakesCompare, ownMachineTakes } from "./own-gpu";
import { isUserOwnedMachine, machineMayServeUser, machineOwnedOrShared, sharesWorkWith, workflowHereFor } from "./machine-owner";
import { isOwnMachineCardsJob } from "./own-machine-index";
import { isOwnMachineLanguageJob } from "./own-machine-language";
import { isOwnMachineStudioJob } from "./own-machine-studio";
import { hasWorkflowMachineArg, isWorkflowMachineId, WORKFLOW_MACHINE_ARG, workflowJobAllowed } from "./workflow-stamp";
import {
	isSaladTranscribeTool,
	isTranscribeReplica,
	transcribeReplicaQuiet,
	transcribeReplicaReady,
} from "./transcribe-replica";
import {
	browserEditorModelReady,
	editorReplicaUp,
	isBrowserEditorReplica,
	isBrowserEditorTool,
	isCardlessVoiceJob,
	isChromeImageGen,
	isChromePageTool,
	isEditorFamily,
	isFullEditor,
	isFullEditorOnlyTool,
	isLightEditor,
	isVisionFamily,
} from "./browser-editor-replica";
import { hasWorkflowKeyArg } from "@/lib/llm/own-keys/job-tools";
import {
	isVisionIndexTool,
	isVisionBoxTool,
} from "./pending-scan";
import {
	editorRequestIsFresh,
	editorWaiterRank,
	pickEditorBumpVictim,
	type EditorSeat,
} from "@/lib/fleet/editor-slots";
import { type SoftPinEnv, softPinReleased } from "./retry-pin";


/**
 * A person's own Docker Space with Blender takes its owner's rooms and bakes (studio-space-blender.md
 * stage 4): only a user-owned machine (the owner check is jobsAllowedOnMachine's), only one that reports
 * comfy_set_cuboid. Our shared light editors never do.
 */
function ownSpaceTakesBlender(machine: MachineView, tool: string): boolean {
	return (
		(tool === "set_generate_room" || tool === "object_bake_blender" || tool === "object_edit_mesh") &&
		isUserOwnedMachine(machine) &&
		featurePasses(machine, "comfy_set_cuboid")
	);
}
export { OCCUPANCY_LEASE_MS };

/** After `worker_use { release: true }`, do not immediately re-occupy this user. */
export const RELEASE_HOLD_MS = 10 * 60_000;

export function isLiveOccupancy(row: OccupancyRow, now: number): boolean {
	if (!row.occupying) return false;
	return now - row.assignedAt < OCCUPANCY_LEASE_MS;
}

/** Explicit release: occupying is off and last_served_at is fresh. */
export function isReleaseHold(row: OccupancyRow, now: number): boolean {
	if (row.occupying) return false;
	if (row.lastServedAt == null) return false;
	return now - row.lastServedAt < RELEASE_HOLD_MS;
}

export function releaseHeldUserIds(
	occupancy: OccupancyRow[],
	now: number,
): Set<string> {
	return new Set(
		occupancy.filter((r) => isReleaseHold(r, now)).map((r) => r.userId),
	);
}

export function occupyingOn(
	occupancy: OccupancyRow[],
	instanceId: string,
	now: number,
): OccupancyRow[] {
	return occupancy.filter(
		(r) => r.instanceId === instanceId && isLiveOccupancy(r, now),
	);
}

export function occupiedUserIds(occupancy: OccupancyRow[], now: number): Set<string> {
	return new Set(
		occupancy.filter((r) => isLiveOccupancy(r, now)).map((r) => r.userId),
	);
}

/** A Chrome seat and a language seat may both be held by one user on one box. */
function languageBesideChrome(held: JobClass, wanted: JobClass): boolean {
	return (
		held !== wanted &&
		(held === "chrome_interactive" || held === "llm_interactive") &&
		(wanted === "chrome_interactive" || wanted === "llm_interactive")
	);
}

export function occupancyClass(row: Pick<OccupancyRow, "jobClass">): JobClass {
	return row.jobClass ?? "chrome_interactive";
}

export function classOccupancyKey(userId: string, jobClass: JobClass): string {
	return `${userId}\0${jobClass}`;
}

export function occupiedUserClasses(
	occupancy: OccupancyRow[],
	now: number,
): Set<string> {
	return new Set(
		occupancy
			.filter((r) => isLiveOccupancy(r, now))
			.map((r) => classOccupancyKey(r.userId, occupancyClass(r))),
	);
}

function releaseHeldUserClasses(
	occupancy: OccupancyRow[],
	now: number,
): Set<string> {
	return new Set(
		occupancy
			.filter((r) => isReleaseHold(r, now))
			.map((r) => classOccupancyKey(r.userId, occupancyClass(r))),
	);
}

function lastServedForClass(
	occupancy: OccupancyRow[],
	userId: string,
	jobClass: JobClass,
): number | null {
	let best: number | null = null;
	for (const r of occupancy) {
		if (r.userId !== userId || occupancyClass(r) !== jobClass) continue;
		if (r.lastServedAt == null) continue;
		if (best == null || r.lastServedAt > best) best = r.lastServedAt;
	}
	return best;
}

/** Busy for routing: live occupancy, or Comfy holding the GPU with contexts=0. */
export function isMachineBusy(
	machine: Pick<MachineView, "gpuMode" | "contexts" | "instanceId" | "livestreamMode">,
	occupancy: OccupancyRow[],
	now: number,
): boolean {
	if (occupyingOn(occupancy, machine.instanceId, now).length > 0) return true;
	if (machine.livestreamMode === "live") return true;
	if (machine.gpuMode === "comfy") return true;
	if (machine.gpuMode === "llm") return true;
	if (machine.gpuMode === "chrome" && machine.contexts > 0) return true;
	return false;
}

/**
 * Qwen 3.8 has the card, or will: the rented language box shows gpu_mode
 * idle while it mines between questions, and the 27B box took a Chrome
 * user that way and failed to open it (no browser on that image, and no
 * VRAM beside the model). Only language work lands here.
 */
export function languageOnly(machine: Pick<MachineView, "gpuMode" | "llmOnly">): boolean {
	return machine.gpuMode === "llm" || machine.llmOnly === true;
}

export function acceptsNewUsers(
	machine: Pick<MachineView, "status" | "enabled">,
): boolean {
	return machine.enabled && machine.status === "ready";
}

export function lastServedLookup(
	occupancy: OccupancyRow[],
): Map<string, number | null> {
	const m = new Map<string, number | null>();
	for (const r of occupancy) {
		const prev = m.get(r.userId);
		if (prev === undefined) m.set(r.userId, r.lastServedAt);
		else if (r.lastServedAt != null && (prev == null || r.lastServedAt > prev)) {
			m.set(r.userId, r.lastServedAt);
		}
	}
	return m;
}

function pipelineOf(jobs: PendingJob[]): string | null {
	for (const j of jobs) {
		if (typeof j.args.pipelineId === "string") return j.args.pipelineId;
	}
	return null;
}

function classRank(c: JobClass): number {
	if (c === "chrome_interactive") return 3;
	if (c === "llm_interactive") return 2;
	if (c === "comfy_interactive") return 1;
	return 0;
}

export function highestClass(jobs: PendingJob[], machines: MachineView[]): JobClass {
	let best: JobClass = "chrome_background";
	let anyLlm = false;
	for (const j of jobs) {
		const c = jobClassFor(j.tool, j.args, machines);
		if (c === "llm_interactive") anyLlm = true;
		if (classRank(c) > classRank(best)) best = c;
	}
	// chrome_interactive ranks above llm, so a leftover editor_state would
	// starve a language job and keep the box on in-Chrome WebLLM.
	if (anyLlm && best === "chrome_interactive") return "llm_interactive";
	return best;
}

function sortWaiting(
	userIds: string[],
	served: Map<string, number | null>,
): string[] {
	return [...userIds].sort((a, b) => {
		const sa = served.get(a) ?? null;
		const sb = served.get(b) ?? null;
		if (sa == null && sb == null) return a.localeCompare(b);
		if (sa == null) return -1;
		if (sb == null) return 1;
		if (sa !== sb) return sa - sb;
		return a.localeCompare(b);
	});
}

/** A text lease gives the box to the next user after one question when others wait. */
/** A box runs text jobs one after another until the batch is done. */
export const TEXT_JOBS_PER_PASS = 2;
/** A slideshow asks for every slide at once. Each is one short answer. */
export const CHAT_QUESTIONS_PER_PASS = 12;

/** Chat questions first and together, then background work up to the cap,
 * one job per user, so a question that arrives mid-batch waits for at most
 * a couple of long answers. */
/**
 * ComfyUI work in fair turns (plan step 5): every user's first job, then every
 * user's second, and so on, so one person's batch of ten never holds up
 * someone else's single image. Within a turn, paid work goes before work a
 * free trial credit pays for, then the oldest first. `jobs` arrives with each
 * user's jobs in their own queue order; that order is the turn. A box runs the
 * first job in the list it can claim, and an idle box takes the next one from
 * the same user, so no capacity is left idle.
 */
export function fairComfyOrder<T extends { jobId: string; userId: string }>(
	jobs: readonly T[],
	meta: (job: T) => { createdAt: number; trial: boolean },
): T[] {
	const turnOf = new Map<T, number>();
	const seen = new Map<string, number>();
	for (const job of jobs) {
		const n = seen.get(job.userId) ?? 0;
		turnOf.set(job, n);
		seen.set(job.userId, n + 1);
	}
	return [...jobs].sort((a, b) => {
		const turn = (turnOf.get(a) ?? 0) - (turnOf.get(b) ?? 0);
		if (turn !== 0) return turn;
		const ma = meta(a);
		const mb = meta(b);
		if (ma.trial !== mb.trial) return ma.trial ? 1 : -1;
		return ma.createdAt - mb.createdAt;
	});
}

export function shortTextBatch<T extends { tool: string; userId: string }>(
	jobs: T[],
): T[] {
	const text = jobs.filter((job) => isQwen38TextTool(job.tool));
	if (text.length <= 1) return jobs;
	const questions = text
		.filter((job) => job.tool === "director_ask")
		.slice(0, CHAT_QUESTIONS_PER_PASS);
	const kept: T[] = [...questions];
	const users = new Set<string>();
	for (const job of text) {
		if (job.tool === "director_ask") continue;
		if (kept.length >= Math.max(TEXT_JOBS_PER_PASS, questions.length)) break;
		if (questions.length >= TEXT_JOBS_PER_PASS) break;
		if (users.has(job.userId)) continue;
		kept.push(job);
		users.add(job.userId);
	}
	return [...kept, ...jobs.filter((job) => !isQwen38TextTool(job.tool))];
}

export function textLeaseShouldYield(
	jobs: { tool: string }[],
	yieldFlag: boolean,
): boolean {
	return yieldFlag && jobs.length > 0 && jobs.every((job) => isQwen38TextTool(job.tool));
}

/** Built In AI questions go to the 9B editor, or to the tab's own model when none is up. */
export function directorAskTarget(
	machines: MachineView[],
	now = Date.now(),
): "qwen9b" | "none" {
	return qwen9bQuestionBox(machines, now) ? "qwen9b" : "none";
}

/** The editor that answers them, busy or not. */
export function qwen9bQuestionBox(machines: MachineView[], now: number): MachineView | null {
	return (
		machines.find(
			(machine) =>
				isFullEditor(machine) &&
				featurePasses(machine, "llm_qwen9b") &&
				editorReplicaUp(machine, now),
		) ?? null
	);
}

/**
 * Which editor should take this question now. Null means it is busy, and the
 * next poll takes the question when a slot opens.
 */
export function chooseDirectorQuestionBox(
	machines: MachineView[],
	occupancy: OccupancyRow[],
	now: number,
	others: { instanceId: string | null }[],
): string | null {
	const nine = qwen9bQuestionBox(machines, now);
	if (!nine) return null;
	const busy =
		occupyingOn(occupancy, nine.instanceId, now).some((row) => {
			const kind = occupancyClass(row);
			return kind === "llm_interactive" || kind === "chrome_interactive";
		}) || others.some((row) => row.instanceId === nine.instanceId);
	return busy ? null : nine.instanceId;
}

/** Questions run on the 9B editor. A question pinned to one editor stays there. */
function directorAskRunnableOnMachine(
	machine: MachineView,
	job: PendingJob,
	now: number,
): boolean {
	if (
		!isFullEditor(machine) ||
		!featurePasses(machine, "llm_qwen9b") ||
		!editorReplicaUp(machine, now)
	) {
		return false;
	}
	const pin = pinnedInstanceId(job.args);
	return pin ? pin === machine.instanceId : true;
}

export function shouldYieldQuantum(opts: {
	jobsServedThisTurn: number;
	assignedAt: number;
	now: number;
	quantumJobs: number;
	quantumSec: number;
	waitingExceedsFreeSlots: boolean;
}): boolean {
	if (!opts.waitingExceedsFreeSlots) return false;
	if (opts.jobsServedThisTurn >= opts.quantumJobs) return true;
	if (
		opts.quantumSec > 0 &&
		opts.now - opts.assignedAt >= opts.quantumSec * 1000
	) {
		return true;
	}
	return false;
}

/**
 * Background on this box only when (a) this box has no interactive occupancy
 * and (b) no unassigned interactive user is waiting anywhere. Machine 1
 * rendering A does not block machine 2 from transcribing.
 */
export function shouldGrantBackground(opts: {
	thisInstanceOccupyingInteractive: boolean;
	unassignedInteractiveWaiting: boolean;
	gpuMode: GpuMode;
	llmOnly?: boolean;
	livestreamMode?: "off" | "playlist" | "live";
}): boolean {
	if (opts.thisInstanceOccupyingInteractive) return false;
	if (opts.unassignedInteractiveWaiting) return false;
	if (opts.gpuMode === "comfy") return false;
	if (languageOnly(opts)) return false;
	if (opts.livestreamMode === "live") return false;
	return true;
}

export interface AssignInput {
	instanceId: string;
	machine: MachineView;
	machines: MachineView[];
	occupancy: OccupancyRow[];
	interactiveJobs: PendingJob[];
	backgroundJobs: PendingJob[];
	/** Running transcriptions whose machine is no longer heartbeating. */
	orphanTranscribeJobs?: PendingJob[];
	/**
	 * Running vision passes whose box is no longer heartbeating
	 * (lib/fleet/vision-replica.ts orphanSaladJobs). A vision replica takes
	 * one through the normal sidecar routing, with `__adoptFrom` and `resume`.
	 */
	orphanVisionJobs?: PendingJob[];
	now: number;
	quantumJobs: number;
	quantumSec: number;
	/**
	 * This poll is a worker that can run the text-job protocol. Older images
	 * omit it and must not be handed clip or social jobs they would reject.
	 * Unit tests leave it unset, which means the worker can.
	 */
	textLlm?: boolean;
	/** Last edit time per user. The longest gap is the seat a full fleet gives away. */
	editorLastEditAt?: ReadonlyMap<string, number>;
	/** Users whose browser is in a video, audio, GIF, or frame export. */
	renderingUserIds?: ReadonlySet<string>;
	/** Jobs a free trial credit pays for: they queue behind paid work at the same turn. */
	trialJobIds?: ReadonlySet<string>;
}

function jobsByUser(jobs: PendingJob[]): Map<string, PendingJob[]> {
	const m = new Map<string, PendingJob[]>();
	for (const j of jobs) {
		const list = m.get(j.userId) ?? [];
		list.push(j);
		m.set(j.userId, list);
	}
	return m;
}

function comparePendingJobs(a: PendingJob, b: PendingJob): number {
	const ap = a.queuePosition;
	const bp = b.queuePosition;
	if (ap == null && bp != null) return 1;
	if (ap != null && bp == null) return -1;
	if (ap != null && bp != null && ap !== bp) return ap - bp;
	const ba = a.args.__background === true ? 1 : 0;
	const bb = b.args.__background === true ? 1 : 0;
	if (ba !== bb) return ba - bb;
	const pa =
		typeof a.args.__priority === "number" && Number.isFinite(a.args.__priority)
			? a.args.__priority
			: 0;
	const pb =
		typeof b.args.__priority === "number" && Number.isFinite(b.args.__priority)
			? b.args.__priority
			: 0;
	if (pa !== pb) return pb - pa;
	return a.createdAt - b.createdAt;
}

function pendingToQueueItem(j: PendingJob): JobQueueItem | null {
	if (!j.id) return null;
	return jobQueueItemFromRow({
		id: j.id,
		tool: j.tool,
		status: j.status ?? "pending",
		args: j.args,
		queue_position: j.queuePosition ?? null,
		created_at: new Date(j.createdAt).toISOString(),
	});
}

/** Skip paused rows and jobs whose inferred prerequisite is still live. */
function claimableJobs(
	jobs: PendingJob[],
	siblings: PendingJob[],
): PendingJob[] {
	const byUser = new Map<string, JobQueueItem[]>();
	for (const j of siblings) {
		const item = pendingToQueueItem(j);
		if (!item) continue;
		const list = byUser.get(j.userId) ?? [];
		list.push(item);
		byUser.set(j.userId, list);
	}
	return jobs.filter((j) => {
		if (j.status === "paused" || j.status === "running") return false;
		const item = pendingToQueueItem(j);
		if (!item) return true;
		return !isBlockedByPrerequisite(item, byUser.get(j.userId) ?? []);
	});
}

function jobsByUserClass(
	jobs: PendingJob[],
	machines: MachineView[],
): Map<string, PendingJob[]> {
	const m = new Map<string, PendingJob[]>();
	for (const j of jobs) {
		const cls = jobClassFor(j.tool, j.args, machines);
		const key = classOccupancyKey(j.userId, cls);
		const list = m.get(key) ?? [];
		list.push(j);
		m.set(key, list);
	}
	for (const list of m.values()) list.sort(comparePendingJobs);
	return m;
}

function parseClassKey(key: string): { userId: string; jobClass: JobClass } {
	const split = key.indexOf("\0");
	return {
		userId: key.slice(0, split),
		jobClass: key.slice(split + 1) as JobClass,
	};
}

/**
 * Social copy and auto clip ideas run in a Chrome page or the 9B editor's
 * controller (socialCopyRunnableOnMachine), never as another box's sidecar.
 */
const PAGE_LANGUAGE_TOOLS: ReadonlySet<string> = new Set(["clip_generate_ideas", "generate_social_meta"]);

function isPageLanguageTool(tool: string): boolean {
	return PAGE_LANGUAGE_TOOLS.has(tool);
}

/**
 * A Clore box that is not an editor image but has Qwen3-VL on disk (the
 * Comfy 3090 prefetches qwen3vl-8b) takes understand and layout QC while no
 * vision box is up. Otherwise every check waited for a
 * vision 3060 that was offline, and the Director's QC stayed pending for an
 * hour. The controller serves these from llama-server with the mmproj, the
 * same as the vision image.
 */
function cloreVisionFallback(
	machine: MachineView,
	tool: string,
	machines: MachineView[],
	now: number,
): boolean {
	if (tool !== "media_understand" && tool !== "queue_qc_render" && tool !== "source_index_moments") return false;
	if (machine.provider !== "clore" || isEditorFamily(machine) || isVisionFamily(machine)) return false;
	if (!featurePasses(machine, "llm_qwen38_vision")) return false;
	// A vision replica without llama-server does not answer these.
	return (
		!visionBoxUp(
			machines.filter((m) => featurePasses(m, "llm_qwen38_vision")),
			now,
		)
	);
}

function visionToolOnThisMachine(
	machine: MachineView,
	tool: string,
	machines: MachineView[],
	now: number,
	args?: Record<string, unknown>,
): boolean {
	if (!isVisionBoxTool(tool)) return false;
	// Card meaning vectors are made only in a tab of the person's own: no box
	// holds a text model, so no machine is ever handed the job.
	if (isEmbedCardsTool(tool)) return false;
	// Sentence windows and their search need the CLIP files on this box; one
	// without them leaves the job to another box, an editor's Chrome or a tab
	// (lib/fleet/editor-vision-fallback.ts).
	if (isSegmentTool(tool) && !segmentBoxSees(machine)) return false;
	// Who is talking: the voice models are only on a vision box that reports them.
	if (tool === "source_index_speakers") return isVisionFamily(machine) && featurePasses(machine, "speakers");
	if (isVisionFamily(machine)) {
		// The tag is not enough: these weights download after boot, and the
		// heartbeat reports them as they land.
		if (isVisionIndexTool(tool)) return featurePasses(machine, "vision_index");
		return featurePasses(machine, "llm_qwen38_vision");
	}
	return cloreVisionFallback(machine, tool, machines, now);
}

/** The 9B editor's Chrome tab, once Whisper is on disk. The light image does not transcribe. */
function editorWhisperTabs(
	machine: Pick<MachineView, "imageTag" | "features"> &
		Partial<Pick<MachineView, "imageFamily" | "llmTier">>,
): boolean {
	return (
		isBrowserEditorReplica(machine) &&
		!isLightEditor(machine) &&
		!isVisionFamily(machine) &&
		featurePasses(machine, "stt_whisper")
	);
}

/**
 * How long the transcribe machine has before a 3060 editor's Chrome may take a
 * transcript too. Awake with a slot free it polls every 15 s, so a job still pending
 * after this means it is busy or down; one that is quiet (lib/fleet/quiet.ts) is
 * waited for until it asks, a minute at most. The machine is faster and has nothing
 * else to do, so it goes first; the editor's Chrome also edits and answers language jobs.
 */
export const EDITOR_TRANSCRIBE_GRACE_MS = 45_000;

/**
 * A person's own light machine (a free CPU Space) takes its owner's transcripts: its page
 * downloads Whisper itself, as a tab does, and nobody else's work ever reaches it. It goes
 * first, ahead of our transcribe machine: the owner's machine runs the owner's work. An agency's
 * or a location's Space has no owner: it takes the transcripts its own HighLevel workflows sent it.
 */
function ownLightTakesTranscript(
	machine: Pick<MachineView, "imageTag" | "features"> &
		Partial<Pick<MachineView, "imageFamily" | "llmTier" | "instanceId" | "provider" | "dedicatedUserId" | "sharedWith">>,
	job: Partial<Pick<PendingJob, "userId" | "args">>,
): boolean {
	if (!isLightEditor(machine)) return false;
	if (workflowHereFor({ instanceId: machine.instanceId ?? "" }, job.args, job.userId)) return true;
	return (
		isUserOwnedMachine({ instanceId: machine.instanceId ?? "", provider: machine.provider ?? null }) &&
		machineOwnedOrShared({ provider: machine.provider ?? null, dedicatedUserId: machine.dedicatedUserId, sharedWith: machine.sharedWith }, job.userId)
	);
}

/**
 * Whether a machine is for this job's person (lib/fleet/machine-owner.ts): a user-owned machine only ever takes its
 * owner's jobs, pinned or not (a Space also those held for it of people it is shared with), and an operator box
 * dedicated to someone takes theirs and jobs pinned to it. A HighLevel workflow's job goes to its scope's machine only
 * (lib/fleet/workflow-stamp.ts).
 */
function machineIsFor(machine: MachineView, job: Partial<Pick<PendingJob, "userId" | "args">>): boolean {
	const args = job.args ?? {};
	return (
		workflowJobAllowed(machine, args, job.userId) &&
		machineMayServeUser(machine, job.userId, { pinnedHere: pinnedInstanceId(args) === machine.instanceId, workflowHere: workflowHereFor(machine, args, job.userId) })
	);
}

/** A job is left for another machine only when that one may take it: it is for the person, and the job names no other. */
function mayTakeInstead(machine: MachineView, job: Partial<Pick<PendingJob, "userId" | "args">>): boolean {
	const pin = pinnedInstanceId(job.args ?? {});
	return (!pin || pin === machine.instanceId) && machineIsFor(machine, job);
}

function editorTakesTranscript(
	machine: Pick<MachineView, "imageTag" | "features"> &
		Partial<Pick<MachineView, "imageFamily" | "llmTier" | "instanceId" | "provider" | "dedicatedUserId" | "sharedWith">>,
	job: Pick<PendingJob, "createdAt"> & Partial<Pick<PendingJob, "userId" | "args">>,
	machines: MachineView[],
	now: number,
): boolean {
	if (ownLightTakesTranscript(machine, job)) return true;
	return (
		editorWhisperTabs(machine) &&
		(!transcribeReplicaReady(machines, now) ||
			(now - job.createdAt >= EDITOR_TRANSCRIBE_GRACE_MS &&
				// One at rest is waited for only when the site calls it for this job. Whether the person's plan covers the
				// job is not known here, so a machine of their own waits for none: it needs no plan, and may be the only one.
				(isUserOwnedMachine({ instanceId: machine.instanceId ?? "", provider: machine.provider ?? null }) ||
					!transcribeReplicaQuiet(
						machines.filter((m) => m.enabled && !m.heldLanes?.includes("transcribe") && mayTakeInstead(m, job)),
						now,
					))))
	);
}

/** Heartbeating vision box. It takes vision jobs and translation, never a transcript. */
function visionBoxUp(machines: MachineView[], now: number): boolean {
	return machines.some(
		(m) =>
			isVisionFamily(m) &&
			m.enabled &&
			(m.status === "ready" || m.status === "degraded") &&
			now - m.lastSeenAt <= PRESENCE_WINDOW_MS,
	);
}

/**
 * Social copy and auto clip ideas: Qwen 3.5 9B in the 3060 editor. The vision 3060 does not take these.
 */
function socialCopyRunnableOnMachine(
	machine: MachineView,
	job: PendingJob,
	now: number,
): boolean {
	return (
		isFullEditor(machine) &&
		featurePasses(machine, "llm_qwen9b") &&
		editorReplicaUp(machine, now)
	);
}

/**
 * Clip ideas or social copy whose prompts a key answers through a one-job
 * pass, so the machine needs no model and an editor page runs it, a CPU
 * Space's light tier included:
 * - a HighLevel workflow's job, on an agency's or a location's key, or without one
 *   with the machine's own model (own-machine-language.ts), only on the machine
 *   its `__workflowMachine` stamp names: of that scope, or this site's for
 *   paid runs (never a box this site runs for everybody, never the linked person's
 *   own machine; with no such stamp, nowhere);
 * - a person's job their own key answers (`ownKeyAnswers`), only on a machine
 *   that person owns (their Space, RunPod pod or Modal app) or a Space shared with them. Our boxes keep
 *   needing the 9B for these, and nobody else's machine ever sees the job.
 */
function keyedPageLanguageJob(job: Pick<PendingJob, "tool" | "args" | "userId" | "ownKeyAnswers">, machine: MachineView): boolean {
	if (!isPageLanguageTool(job.tool)) return false;
	const ownModel = isOwnMachineLanguageJob(job.tool, job.args);
	// A workflow's with neither a key nor that word has nothing to be written with.
	if (hasWorkflowKeyArg(job.args) || hasWorkflowMachineArg(job.args)) {
		return (hasWorkflowKeyArg(job.args) || ownModel) && workflowHereFor(machine, job.args, job.userId);
	}
	// Or one sent there to answer with the page's own model (own-machine-language.ts).
	const sentHere = ownModel && pinnedInstanceId(job.args) === machine.instanceId;
	return (job.ownKeyAnswers === true || sentHere) && isUserOwnedMachine(machine) && machineOwnedOrShared(machine, job.userId);
}

/** Language jobs. No box runs Qwen 3.8 27B, whatever its capability row says. */
function qwen38TextRunnableOnMachine(
	machine: MachineView,
	job: PendingJob,
	now: number,
	textLlm: boolean,
): boolean {
	if (keyedPageLanguageJob(job, machine)) return editorReplicaUp(machine, now);
	if (!textLlm) return false;
	if (job.tool === "director_ask") {
		return directorAskRunnableOnMachine(machine, job, now);
	}
	return socialCopyRunnableOnMachine(machine, job, now);
}

function jobsRunnableOnMachine(
	jobs: PendingJob[],
	machine: MachineView,
	machines: MachineView[],
	occupancy: OccupancyRow[],
	now: number,
	textLlm: boolean,
): PendingJob[] {
	return jobs.filter((j) => {
		if (editorVisionStampedFor(machine, j)) return true;
		// A studio job or card vectors handed to their owner's own machine's page
		// (own-machine-studio.ts, own-machine-index.ts).
		if (isOwnMachineStudioJob(j.tool, j.args) || isOwnMachineCardsJob(j.tool, j.args)) {
			return ownMachinePageJob(machine, j);
		}
		if (isVisionBoxTool(j.tool)) {
			return visionToolOnThisMachine(machine, j.tool, machines, now, j.args);
		}
		if (j.tool === "look_plan_ideas") return false;
		if (isQwen38TextTool(j.tool)) {
			return qwen38TextRunnableOnMachine(machine, j, now, textLlm);
		}
		if (j.tool === "editor_interview" && machine.provider === "clore") {
			return cloreRunsStreetInterview(machine);
		}
		if (
			isComfyTool(j.tool) ||
			j.tool === "set_generate_room" ||
			j.tool === "object_bake_blender" ||
			j.tool === "object_edit_mesh"
		) {
			if (isChromeImageGen(j.tool, j.args)) {
				if (isVisionFamily(machine)) return false;
				return (
					isBrowserEditorReplica(machine) &&
					!isLightEditor(machine) &&
					browserEditorModelReady(machine)
				);
			}
			if (j.tool === "editor_upscale_video") {
				if (ownGpuTakesComfy(machine, j)) return true;
				return cloreRunsComfy(machine);
			}
			if (ownGpuTakesComfy(machine, j)) return true;
			if (!cloreRunsComfy(machine)) return false;
		} else if (isSaladTranscribeTool(j.tool)) {
			if (isVisionFamily(machine)) return false;
			if (isTranscribeReplica(machine)) return true;
			return editorTakesTranscript(machine, j, machines, now);
		}
		if (isBrowserEditorTool(j.tool)) {
			if (isBrowserEditorReplica(machine)) {
				if (isVisionFamily(machine)) return false;
				if (isLightEditor(machine)) {
					// A built-in voice is made here for its workflow or its owner (own-cloud.ts holdForOwnCloud), a cloned one for its workflow.
					const forItsWorkflow = workflowHereFor(machine, j.args, j.userId);
					const heldForOwner = isUserOwnedMachine(machine) && pinnedInstanceId(j.args) === machine.instanceId;
					if (isFullEditorOnlyTool(j.tool, j.args) && !((forItsWorkflow || heldForOwner) && isCardlessVoiceJob(j.tool, j.args))) return false;
					// A full editor goes first, but not one that never takes this job: another person's own, or any
					// other machine when the job is held for this one or comes from a HighLevel workflow.
					if (machines.some((m) => editorReplicaUp(m, now) && isFullEditor(m) && mayTakeInstead(m, j))) return false;
				}
				return browserEditorModelReady(machine);
			}
			// User's tab, then these Salad images. Never Clore Chrome.
			return false;
		}
		if (machine.provider === OWN_GPU_PROVIDER) return ownGpuTakes(machine, j);
		if (isPageLanguageTool(j.tool)) return false;
		if (isChromePageTool(j.tool) && machine.provider !== "clore") return false;
		if (isSidecarTool(j.tool, j.args)) return true;
		return machineSatisfiesTool(machine, j.tool, machines, j.args);
	});
}

function sortWaitingSlots(
	slots: { userId: string; jobClass: JobClass }[],
	occupancy: OccupancyRow[],
	directorUsers: Set<string> = new Set(),
): { userId: string; jobClass: JobClass }[] {
	return [...slots].sort((a, b) => {
		const da =
			a.jobClass === "llm_interactive" && directorUsers.has(a.userId) ? 0 : 1;
		const db =
			b.jobClass === "llm_interactive" && directorUsers.has(b.userId) ? 0 : 1;
		if (da !== db) return da - db;
		const sa = lastServedForClass(occupancy, a.userId, a.jobClass);
		const sb = lastServedForClass(occupancy, b.userId, b.jobClass);
		if (sa == null && sb == null) {
			return (
				a.userId.localeCompare(b.userId) || a.jobClass.localeCompare(b.jobClass)
			);
		}
		if (sa == null) return -1;
		if (sb == null) return 1;
		if (sa !== sb) return sa - sb;
		return (
			a.userId.localeCompare(b.userId) || a.jobClass.localeCompare(b.jobClass)
		);
	});
}

/** A studio job or card vectors handed to this machine's page: only its owner's own machine, only when held for it. */
function ownMachinePageJob(machine: MachineView, j: Pick<PendingJob, "tool" | "args">): boolean {
	if (!isOwnMachineStudioJob(j.tool, j.args) && !isOwnMachineCardsJob(j.tool, j.args)) return false;
	return isUserOwnedMachine(machine) && pinnedInstanceId(j.args) === machine.instanceId;
}

/** Pin a fleet-console test (or any job) to one box. Other instances skip it. */
export function pinnedInstanceId(args: Record<string, unknown>): string | null {
	const v = args.__instanceId;
	if (typeof v !== "string") return null;
	const id = v.trim();
	return id || null;
}

/**
 * The jobs this instance may consider. A job pinned to another box is
 * skipped, unless the poll's clock is given and the pin is a soft one that
 * has lapsed (JOB_SOFT_PIN_MS, lib/fleet/retry-pin.ts softPinReleased): then
 * any box that can run it may. Without the clock every pin holds.
 */
export function jobsForInstance(
	jobs: PendingJob[],
	instanceId: string,
	soft?: { now: number; env?: SoftPinEnv },
): PendingJob[] {
	return jobs.filter((j) => {
		const pin = pinnedInstanceId(j.args);
		if (!pin || pin === instanceId) return true;
		// A workflow job's pin never lapses: only its scope's machine takes it.
		if (j.args[WORKFLOW_MACHINE_ARG] !== undefined) return false;
		return soft != null && softPinReleased(j, soft.now, soft.env);
	});
}

function jobsAllowedOnMachine(
	jobs: PendingJob[],
	machine: MachineView,
	machines: MachineView[],
	now: number,
): PendingJob[] {
	const held = ownersHeldToDedicated(machines, now);
	return jobs.filter((j) => {
		if (!machineIsFor(machine, j)) return false;
		if (pinnedInstanceId(j.args) === machine.instanceId || workflowHereFor(machine, j.args, j.userId)) return true;
		// A user's own GPU machine runs only its owner's image, video and compare.
		if (machine.provider === OWN_GPU_PROVIDER) return ownGpuTakes(machine, j);
		if (isSaladTranscribeTool(j.tool)) {
			if (isVisionFamily(machine)) return false;
			if (isTranscribeReplica(machine)) return true;
			if (!editorTakesTranscript(machine, j, machines, now)) return false;
		}
		if (j.tool === "look_plan_ideas") return false;
		if (
			j.tool === "editor_interview" &&
			machine.provider === "clore" &&
			!cloreRunsStreetInterview(machine)
		) {
			return false;
		}
		// The owner's own GPU machine is up and takes this: other boxes leave it.
		if (ownMachineTakes(machines, j, machine.instanceId, now)) return false;
		// Salad transcription: a transcribe replica takes every transcript.
		if (isSaladTranscribeTool(j.tool) && isTranscribeReplica(machine)) return true;
		if (machine.dedicatedUserId) return j.userId === machine.dedicatedUserId;
		return !held.has(j.userId);
	});
}

/**
 * Assign work for one polling instance. Pending is the only assigner.
 */
function editorChromeSkipsReleaseHold(
	userId: string,
	occupancy: OccupancyRow[],
	machines: MachineView[],
): boolean {
	const row = occupancy.find(
		(r) => r.userId === userId && occupancyClass(r) === "chrome_interactive",
	);
	if (!row) return false;
	const host = machines.find((m) => m.instanceId === row.instanceId);
	return host ? isBrowserEditorReplica(host) : false;
}

function chromeBumpedAt(occupancy: OccupancyRow[], userId: string): number | null {
	let bumpedAt: number | null = null;
	for (const row of occupancy) {
		if (row.userId !== userId || occupancyClass(row) !== "chrome_interactive") continue;
		if (row.occupying || row.lastServedAt == null) continue;
		if (bumpedAt == null || row.lastServedAt > bumpedAt) bumpedAt = row.lastServedAt;
	}
	return bumpedAt;
}

/**
 * When every editor seat is taken, the next fresh request takes the seat of
 * the occupant who edited least recently. A bumped user with only their old
 * jobs does not do this, and they never take the seat of whoever just bumped
 * them. A browser export in progress is not a seat that can be taken.
 */
function editorFleetBumpVictim(
	input: AssignInput,
	waiting: { userId: string; jobClass: JobClass }[],
	byUserClass: Map<string, PendingJob[]>,
): EditorSeat | null {
	if (!editorReplicaUp(input.machine, input.now)) return null;
	const boxes = input.machines.filter((m) => editorReplicaUp(m, input.now));
	const seats: EditorSeat[] = [];
	for (const box of boxes) {
		for (const row of occupyingOn(input.occupancy, box.instanceId, input.now)) {
			if (occupancyClass(row) !== "chrome_interactive") continue;
			seats.push({
				userId: row.userId,
				instanceId: row.instanceId,
				assignedAt: row.assignedAt,
				lastEditAt: input.editorLastEditAt?.get(row.userId) ?? null,
			});
		}
	}
	const slots = boxes.reduce((n, box) => n + Math.max(1, box.maxContexts), 0);
	if (seats.length < slots) return null;
	const seated = new Set(seats.map((seat) => seat.userId));
	const waiters = waiting.filter(
		(slot) => slot.jobClass === "chrome_interactive" && !seated.has(slot.userId),
	);
	waiters.sort((a, b) => {
		const rank = (slot: { userId: string }) => {
			const jobs = byUserClass.get(classOccupancyKey(slot.userId, "chrome_interactive")) ?? [];
			const newest = jobs.reduce((max, job) => Math.max(max, job.createdAt), 0);
			return editorWaiterRank(newest, chromeBumpedAt(input.occupancy, slot.userId));
		};
		return rank(a) - rank(b);
	});
	const waiter = waiters[0];
	if (!waiter) return null;
	const jobs = byUserClass.get(classOccupancyKey(waiter.userId, "chrome_interactive")) ?? [];
	const newest = jobs.reduce((max, job) => Math.max(max, job.createdAt), 0);
	const bumpedAt = chromeBumpedAt(input.occupancy, waiter.userId);
	if (!editorRequestIsFresh(newest, bumpedAt)) return null;
	return pickEditorBumpVictim({
		seats,
		renderingUserIds: input.renderingUserIds ?? new Set(),
		seatedAfter: bumpedAt,
	});
}

/**
 * The machines and seats a machine's turn depends on: those that may take the same jobs
 * (machine-owner.ts sharesWorkWith). A HighLevel workflow machine runs only jobs stamped for it or
 * its pool, and no other machine runs one of those. So an agency's full editor being up is no reason
 * for our light one to turn an edit down, a free seat in one pool does not keep an idle seat in
 * another from being given away, and a person's seat in one does not keep their jobs from the other.
 */
function sharingWorkOnly(input: AssignInput): AssignInput {
	return {
		...input,
		machines: input.machines.filter((m) => sharesWorkWith(input.instanceId, m.instanceId)),
		occupancy: input.occupancy.filter((r) => sharesWorkWith(input.instanceId, r.instanceId)),
	};
}

export function assignForInstance(given: AssignInput): AssignResult {
	const input = sharingWorkOnly(given);
	const {
		instanceId,
		machine,
		machines,
		occupancy,
		now,
		quantumJobs,
		quantumSec,
	} = input;
	const textLlm = input.textLlm ?? true;
	const siblingPool = [...input.interactiveJobs, ...input.backgroundJobs];
	// Chrome background seats cannot run vision or Comfy work. Those background
	// jobs go to the boxes directly, after everything else in the list.
	const offChrome = (j: PendingJob) =>
		isSidecarTool(j.tool, j.args) ||
		jobClassFor(j.tool, j.args, machines) === "comfy_interactive";
	const interactiveAll = jobsAllowedOnMachine(
		claimableJobs(
			jobsForInstance(
				[...input.interactiveJobs, ...input.backgroundJobs.filter(offChrome)],
				instanceId,
				{ now },
			),
			siblingPool,
		),
		machine,
		machines,
		now,
	);
	const backgroundJobs = jobsAllowedOnMachine(
		claimableJobs(
			jobsForInstance(
				input.backgroundJobs.filter((j) => !offChrome(j)),
				instanceId,
				{ now },
			),
			siblingPool,
		),
		machine,
		machines,
		now,
	).filter((j) => {
		// The Salad transcribe machine goes first. A 9B editor's Chrome takes a
		// transcript it left waiting. A vision box never takes one.
		if (isSaladTranscribeTool(j.tool) && !isTranscribeReplica(machine)) {
			if (isVisionFamily(machine)) return false;
			return editorTakesTranscript(machine, j, machines, now);
		}
		return !isPageLanguageTool(j.tool);
	});
	const chromeLessSidecar: PendingJob[] = [];
	const interactiveJobs: PendingJob[] = [];
	for (const j of interactiveAll) {
		// A vision job past its grace window, stamped for this editor's Chrome
		// (lib/fleet/editor-vision-fallback.ts), takes a Chrome seat like
		// editing work.
		if (editorVisionStampedFor(machine, j) || ownMachinePageJob(machine, j)) {
			interactiveJobs.push(j);
			continue;
		}
		if (isSidecarTool(j.tool, j.args)) {
			if (isVisionBoxTool(j.tool)) {
				if (visionToolOnThisMachine(machine, j.tool, machines, now, j.args)) {
					chromeLessSidecar.push(j);
				}
				continue;
			}
			if (isVisionFamily(machine)) continue;
			if (
				(j.tool === "editor_compare_media" ||
					j.tool === "set_generate_room" ||
					j.tool === "object_bake_blender" ||
					j.tool === "object_edit_mesh") &&
				machine.provider !== "clore" &&
				!ownGpuTakesCompare(machine, j) &&
				!ownSpaceTakesBlender(machine, j.tool)
			) {
				continue;
			}
			const visionSidecar = j.tool === "media_understand" || j.tool === "queue_qc_render";
			const qcHere = j.tool !== "queue_qc_render" || machine.provider === "clore";
			const allowed = visionSidecar ? machine.provider === "clore" : !isPageLanguageTool(j.tool);
			if (qcHere && allowed) {
				chromeLessSidecar.push(j);
			}
		} else {
			interactiveJobs.push(j);
		}
	}

	// An orphaned vision pass (lib/fleet/vision-replica.ts) goes straight to a
	// vision replica's sidecar list: its row is still `running`, which
	// claimableJobs drops. The holder may take it back: a stale claim on a box
	// that heartbeats means it restarted under the same id, and a box still
	// running the job skips the offer (salad-job-loop.mjs active.has). A pin
	// says where a job starts, so it does not hold back an orphan either.
	if (isVisionFamily(machine)) {
		for (const j of input.orphanVisionJobs ?? []) {
			if (!j.id) continue;
			if (!workflowJobAllowed(machine, j.args, j.userId)) continue;
			if (!machineMayServeUser(machine, j.userId, { workflowHere: workflowHereFor(machine, j.args, j.userId) })) continue;
			if (chromeLessSidecar.some((c) => c.id === j.id)) continue;
			if (visionToolOnThisMachine(machine, j.tool, machines, now, j.args)) {
				chromeLessSidecar.push(j);
			}
		}
	}

	const transcribeJobs: AssignedComfyJob[] = [];
	if (isTranscribeReplica(machine) && now - machine.lastSeenAt <= PRESENCE_WINDOW_MS) {
		const take = (jobs: PendingJob[]) => {
			const rest: PendingJob[] = [];
			for (const j of jobs) {
				if (!isSaladTranscribeTool(j.tool) || !j.id) {
					rest.push(j);
					continue;
				}
				if (transcribeJobs.length > 0) continue;
				transcribeJobs.push({
					jobId: j.id,
					userId: j.userId,
					tool: j.tool,
					args: j.args,
					pipelineId:
						typeof j.args.pipelineId === "string" ? j.args.pipelineId : null,
				});
			}
			return rest;
		};
		for (const j of input.orphanTranscribeJobs ?? []) {
			if (transcribeJobs.length > 0) break;
			if (!isSaladTranscribeTool(j.tool) || !j.id) continue;
			// Another user's half-done transcript never goes to someone's own machine.
			if (!workflowJobAllowed(machine, j.args, j.userId)) continue;
			if (!machineMayServeUser(machine, j.userId, { workflowHere: workflowHereFor(machine, j.args, j.userId) })) continue;
			transcribeJobs.push({
				jobId: j.id,
				userId: j.userId,
				tool: j.tool,
				args: j.args,
				pipelineId:
					typeof j.args.pipelineId === "string" ? j.args.pipelineId : null,
			});
		}
		interactiveJobs.splice(0, interactiveJobs.length, ...take(interactiveJobs));
		backgroundJobs.splice(0, backgroundJobs.length, ...take(backgroundJobs));
	}

	const empty: AssignResult = {
		users: [],
		comfyJobs: [],
		transcribeJobs: [],
		backgroundUsers: [],
		yield: false,
		occupancyUpdates: [],
	};

	if (machine.livestreamMode === "live") {
		return empty;
	}

	const liveHere = occupyingOn(occupancy, instanceId, now);
	const occupiedClasses = occupiedUserClasses(occupancy, now);
	const releaseHeldClasses = releaseHeldUserClasses(occupancy, now);
	const byUserClass = jobsByUserClass(interactiveJobs, machines);

	const waitingSlots = sortWaitingSlots(
		[...byUserClass.keys()]
			.map(parseClassKey)
			.filter((slot) => {
				// Comfy is one GPU per box, not one GPU per user. A live lease
				// on another machine must not hide this user's next job from a
				// free box. Slots stay ordered by who was served least recently,
				// so another waiting user still goes ahead of a flood.
				// A finished chat question must not start the 10-minute
				// worker_use hold. The next question is eligible on the next poll.
				if (slot.jobClass === "comfy_interactive") return true;
				const key = classOccupancyKey(slot.userId, slot.jobClass);
				const releaseHeld =
					slot.jobClass !== "llm_interactive" &&
					releaseHeldClasses.has(key) &&
					!editorChromeSkipsReleaseHold(slot.userId, occupancy, machines);
				return !occupiedClasses.has(key) && !releaseHeld;
			}),
		occupancy,
		new Set(
			interactiveJobs
				.filter((job) => job.tool === "director_ask")
				.map((job) => job.userId),
		),
	);
	// One seat per user per box, except that a language seat sits beside the
	// same user's Chrome seat: a 9B question runs in the editor page next to
	// their index or edit, and the Chrome seat alone used to hide that ask from
	// this box until the seat expired. Comfy still never shares with either.
	const seatedHere = (slot: { userId: string; jobClass: JobClass }) =>
		liveHere.some(
			(l) =>
				l.userId === slot.userId &&
				!languageBesideChrome(occupancyClass(l), slot.jobClass),
		);
	const waitingForThisBox = waitingSlots.filter((slot) => !seatedHere(slot));
	const editorBump = editorFleetBumpVictim(input, waitingSlots, byUserClass);
	if (editorReplicaUp(machine, now)) {
		// A request that arrived after a bump goes first. The bumped user's
		// older jobs stay behind, so they do not take the bumper's seat.
		waitingSlots.sort((a, b) => {
			const rank = (slot: { userId: string; jobClass: JobClass }) => {
				if (slot.jobClass !== "chrome_interactive") return 1;
				const jobs =
					byUserClass.get(classOccupancyKey(slot.userId, "chrome_interactive")) ?? [];
				const newest = jobs.reduce((max, job) => Math.max(max, job.createdAt), 0);
				return editorWaiterRank(newest, chromeBumpedAt(occupancy, slot.userId));
			};
			return rank(a) - rank(b);
		});
	}

	const freeSlots = Math.max(0, machine.maxContexts - liveHere.length);
	const waitingExceedsFree = waitingForThisBox.length > freeSlots;
	const full = liveHere.length >= machine.maxContexts;

	const drainingOrClosed =
		!machine.enabled ||
		machine.status === "draining" ||
		machine.status === "warming" ||
		machine.status === "provisioning" ||
		machine.status === "unhealthy" ||
		machine.status === "terminated";

	const occupancyUpdates: OccupancyUpdate[] = [];
	const users: AssignedUser[] = [];
	const comfyJobs: AssignedComfyJob[] = [];

	const pushChromeUser = (
		uid: string,
		jobs: PendingJob[],
		jobClass: JobClass,
		yld: boolean,
		stalled?: boolean,
	) => {
		users.push({
			userId: uid,
			pendingCount: jobs.length,
			pipelineId: pipelineOf(jobs),
			stalled,
			jobClass,
			yield: yld,
		});
	};

	const textOnThisLlm = (jobs: PendingJob[]) => {
		const runnable = (j: PendingJob) =>
			isQwen38TextTool(j.tool) &&
			qwen38TextRunnableOnMachine(machine, j, now, textLlm);
		// Qwen 3.5 9B answers social copy, director questions, and auto clip
		// ideas in the editor page.
		return jobs.some(
			(j) => textJobUsesEditorPage(j.tool) && runnable(j) && (isFullEditor(machine) || keyedPageLanguageJob(j, machine)),
		);
	};

	// For the fair turn order of the list this box gets (fairComfyOrder).
	const comfyMeta = new Map<string, { createdAt: number; trial: boolean }>();
	const pushComfy = (jobs: PendingJob[]) => {
		for (const j of jobs) {
			if (!j.id) continue;
			if (comfyJobs.some((c) => c.jobId === j.id)) continue;
			comfyMeta.set(j.id, { createdAt: j.createdAt, trial: input.trialJobIds?.has(j.id) === true });
			if (isQwen38TextTool(j.tool)) {
				if (
					qwen38TextRunnableOnMachine(machine, j, now, textLlm)
				) {
					comfyJobs.push({
						jobId: j.id,
						userId: j.userId,
						tool: j.tool,
						args: j.args,
						pipelineId:
							typeof j.args.pipelineId === "string" ? j.args.pipelineId : null,
					});
				}
				continue;
			}
			const sidecar = isSidecarTool(j.tool, j.args);
			if (!sidecar && jobClassFor(j.tool, j.args, machines) !== "comfy_interactive") {
				continue;
			}
			if (isVisionBoxTool(j.tool)) {
				if (!visionToolOnThisMachine(machine, j.tool, machines, now, j.args)) continue;
			} else if (machine.provider === OWN_GPU_PROVIDER) {
				if (!ownGpuTakes(machine, j)) continue;
			} else if (!sidecar) {
				if (!machineSatisfiesTool(machine, j.tool, machines, j.args)) continue;
			}
			comfyJobs.push({
				jobId: j.id,
				userId: j.userId,
				tool: j.tool,
				args: j.args,
				pipelineId:
					typeof j.args.pipelineId === "string" ? j.args.pipelineId : null,
			});
		}
	};

	// QC/compare sidecars do not occupy Chrome.
	if (!drainingOrClosed) {
		pushComfy(chromeLessSidecar);
	}

	// Hosted users first — even when full, so yield can free a slot.
	// Serve only this lease's class; a Chrome lease must not swallow Comfy jobs.
	for (const lease of liveHere) {
		const cls = occupancyClass(lease);
		const jobs =
			byUserClass.get(classOccupancyKey(lease.userId, cls)) ?? [];
		const yld = shouldYieldQuantum({
			jobsServedThisTurn: lease.jobsServedThisTurn,
			assignedAt: lease.assignedAt,
			now,
			quantumJobs,
			quantumSec,
			waitingExceedsFreeSlots: waitingExceedsFree || full,
		});
		// yield:true even when full — otherwise the container cannot free a slot.
		let yieldFlag = yld || (full && waitingForThisBox.length > 0);
		if (editorReplicaUp(machine, now) && cls === "chrome_interactive") {
			// One seat moves, and it is the longest-idle edit, not everyone
			// whose quantum is over. A free seat on another editor box is used
			// instead of bumping anyone.
			yieldFlag = editorBump?.userId === lease.userId;
		}

		if (jobs.length === 0) {
			if (
				editorReplicaUp(machine, now) &&
				cls === "chrome_interactive" &&
				editorBump?.userId !== lease.userId
			) {
				// An open editor page is the seat. It stays until it is the
				// longest-idle edit and someone else needs the fleet.
				occupancyUpdates.push({
					op: "renew",
					userId: lease.userId,
					instanceId,
					jobsServedThisTurn: lease.jobsServedThisTurn,
					jobClass: cls,
				});
				continue;
			}
			occupancyUpdates.push({
				op: "yield",
				userId: lease.userId,
				instanceId,
				lastServedAt: now,
				jobClass: cls,
			});
			continue;
		}

		if (cls === "comfy_interactive") {
			if (languageOnly(machine)) {
				occupancyUpdates.push({
					op: "renew",
					userId: lease.userId,
					instanceId,
					jobsServedThisTurn: lease.jobsServedThisTurn,
					jobClass: cls,
				});
				continue;
			}
			if (machine.gpuMode === "chrome" && machine.contexts > 0) {
				// Chrome still in-flight on this box — do not start Comfy.
				occupancyUpdates.push({
					op: "renew",
					userId: lease.userId,
					instanceId,
					jobsServedThisTurn: lease.jobsServedThisTurn,
					jobClass: cls,
				});
				continue;
			}
			pushComfy(jobs);
			// Still-pending Comfy work has not begun. Yielding would stamp
			// last_served_at and start a 10-minute release hold for this class.
			occupancyUpdates.push({
				op: "renew",
				userId: lease.userId,
				instanceId,
				jobsServedThisTurn: lease.jobsServedThisTurn,
				jobClass: cls,
			});
			continue;
		}

		if (machine.gpuMode === "comfy") {
			// Do not start Chrome while Comfy holds the card.
			occupancyUpdates.push({
				op: "renew",
				userId: lease.userId,
				instanceId,
				jobsServedThisTurn: lease.jobsServedThisTurn,
				jobClass: cls,
			});
			continue;
		}

		if (languageOnly(machine) && cls !== "llm_interactive") {
			const relay = jobs.some((j) => isLlmChromeRelayTool(j.tool));
			if (!relay) {
				occupancyUpdates.push({
					op: "renew",
					userId: lease.userId,
					instanceId,
					jobsServedThisTurn: lease.jobsServedThisTurn,
					jobClass: cls,
				});
				continue;
			}
		}

		if (cls === "llm_interactive" && textOnThisLlm(jobs)) {
			if (textLeaseShouldYield(jobs, yieldFlag)) {
				occupancyUpdates.push({
					op: "yield",
					userId: lease.userId,
					instanceId,
					lastServedAt: now,
					jobClass: cls,
				});
				continue;
			}
			pushComfy(jobs);
			occupancyUpdates.push({
				op: "renew",
				userId: lease.userId,
				instanceId,
				jobsServedThisTurn: lease.jobsServedThisTurn,
				jobClass: cls,
			});
			continue;
		}

		pushChromeUser(lease.userId, jobs, cls, yieldFlag);
		if (yieldFlag) {
			occupancyUpdates.push({
				op: "yield",
				userId: lease.userId,
				instanceId,
				lastServedAt: now,
				jobClass: cls,
			});
		} else {
			occupancyUpdates.push({
				op: "renew",
				userId: lease.userId,
				instanceId,
				jobsServedThisTurn: lease.jobsServedThisTurn + 1,
				jobClass: cls,
			});
		}
	}

	const occupyCount = occupancyUpdates.filter((u) => u.op === "occupy").length;
	// A text yield frees the slot in this same pass, so the next person's
	// question starts without waiting for another poll. A Chrome yield keeps
	// its slot until the container closes that tab.
	const heldHere = liveHere.filter(
		(lease) =>
			occupancyClass(lease) !== "llm_interactive" ||
			!occupancyUpdates.some(
				(update) =>
					update.op === "yield" &&
					update.userId === lease.userId &&
					update.jobClass === "llm_interactive",
			),
	);
	const canTakeNew =
		!drainingOrClosed &&
		acceptsNewUsers(machine) &&
		heldHere.length + occupyCount < machine.maxContexts;

	// A ComfyUI turn uses the GPU, not a Chrome seat, so a box with every seat
	// held still puts waiting ComfyUI users into its rotation.
	const comfyWaiting =
		!drainingOrClosed &&
		acceptsNewUsers(machine) &&
		waitingSlots.some((slot) => slot.jobClass === "comfy_interactive");
	if ((canTakeNew || comfyWaiting) && waitingSlots.length > 0) {
		for (const slot of waitingSlots) {
			const taken =
				heldHere.length + occupancyUpdates.filter((u) => u.op === "occupy").length;
			if (taken >= machine.maxContexts && slot.jobClass !== "comfy_interactive") continue;
			if (seatedHere(slot)) continue;
			if (
				occupancyUpdates.some(
					(u) =>
						u.op === "occupy" &&
						u.userId === slot.userId &&
						u.jobClass === slot.jobClass,
				)
			) {
				continue;
			}
			const jobs =
				byUserClass.get(classOccupancyKey(slot.userId, slot.jobClass)) ?? [];
			if (jobs.length === 0) continue;
			const runnable = jobsRunnableOnMachine(
				jobs,
				machine,
				machines,
				occupancy,
				now,
				textLlm,
			);
			if (runnable.length === 0) continue;
			const cls = slot.jobClass;

			if (cls === "comfy_interactive") {
				if (languageOnly(machine)) continue;
				if (
					machine.gpuMode === "chrome" &&
					(machine.contexts > 0 ||
						liveHere.some((l) => occupancyClass(l) === "chrome_interactive"))
				) {
					continue;
				}
				pushComfy(runnable);
				occupancyUpdates.push({
					op: "occupy",
					userId: slot.userId,
					instanceId,
					jobsServedThisTurn: 1,
					jobClass: cls,
				});
				continue;
			}

			if (machine.gpuMode === "comfy") continue;
			if (languageOnly(machine) && cls !== "llm_interactive") continue;

			if (cls === "llm_interactive" && textOnThisLlm(runnable)) {
				pushComfy(runnable);
				occupancyUpdates.push({
					op: "occupy",
					userId: slot.userId,
					instanceId,
					jobsServedThisTurn: 1,
					jobClass: cls,
				});
				continue;
			}

			pushChromeUser(slot.userId, runnable, cls, false);
			occupancyUpdates.push({
				op: "occupy",
				userId: slot.userId,
				instanceId,
				jobsServedThisTurn: 1,
				jobClass: cls,
			});
		}
	}

	const stillUnassigned = waitingForThisBox.filter(
		(slot) =>
			!occupancyUpdates.some(
				(u) =>
					u.op === "occupy" &&
					u.userId === slot.userId &&
					u.jobClass === slot.jobClass,
			),
	);
	const grant = shouldGrantBackground({
		thisInstanceOccupyingInteractive:
			liveHere.length > 0 || occupancyUpdates.some((u) => u.op === "occupy"),
		unassignedInteractiveWaiting: stillUnassigned.length > 0,
		gpuMode: machine.gpuMode,
		llmOnly: machine.llmOnly,
		livestreamMode: machine.livestreamMode,
	});

	const backgroundUsers: AssignedUser[] = [];

	if (grant && backgroundJobs.length > 0 && !drainingOrClosed) {
		const bgByUser = jobsByUser(backgroundJobs);
		const bgKey = (uid: string) => classOccupancyKey(uid, "chrome_background");
		for (const [uid, jobs] of bgByUser) {
			if (releaseHeldClasses.has(bgKey(uid))) continue;
			if (
				occupiedClasses.has(bgKey(uid)) &&
				!liveHere.some(
					(l) => l.userId === uid && occupancyClass(l) === "chrome_background",
				)
			) {
				continue;
			}
			backgroundUsers.push({
				userId: uid,
				pendingCount: jobs.length,
				pipelineId: pipelineOf(jobs),
				jobClass: "chrome_background",
				yield: false,
			});
			const held = liveHere.find(
				(l) => l.userId === uid && occupancyClass(l) === "chrome_background",
			);
			occupancyUpdates.push(
				held
					? {
							op: "renew",
							userId: uid,
							instanceId,
							jobsServedThisTurn: held.jobsServedThisTurn + 1,
							jobClass: "chrome_background",
						}
					: {
							op: "occupy",
							userId: uid,
							instanceId,
							jobsServedThisTurn: 1,
							jobClass: "chrome_background",
						},
			);
			break;
		}
	}

	for (const j of transcribeJobs) {
		const already = occupancyUpdates.some(
			(u) => u.userId === j.userId && u.jobClass === "chrome_background",
		);
		if (already) continue;
		const held = liveHere.find(
			(l) => l.userId === j.userId && occupancyClass(l) === "chrome_background",
		);
		occupancyUpdates.push(
			held
				? {
						op: "renew",
						userId: j.userId,
						instanceId,
						jobsServedThisTurn: held.jobsServedThisTurn + 1,
						jobClass: "chrome_background",
					}
				: {
						op: "occupy",
						userId: j.userId,
						instanceId,
						jobsServedThisTurn: 1,
						jobClass: "chrome_background",
					},
		);
	}

	const anyYield =
		users.some((u) => u.yield) ||
		occupancyUpdates.some((u) => u.op === "yield") ||
		(full && waitingForThisBox.length > 0);

	return {
		users,
		comfyJobs: shortTextBatch(
			fairComfyOrder(comfyJobs, (job) => comfyMeta.get(job.jobId) ?? { createdAt: 0, trial: false }),
		),
		transcribeJobs,
		backgroundUsers: grant ? backgroundUsers : [],
		yield: anyYield,
		occupancyUpdates,
	};
}

/** Distinct users contending (waiting while someone else holds a slot). Never job count.
 * When `pendingSlots` is set, occupying Chrome does not hide a waiting Comfy job. */
export function contendingUsers(opts: {
	interactiveUserIds: string[];
	occupancy: OccupancyRow[];
	now: number;
	machines?: MachineView[];
	pendingSlots?: { userId: string; jobClass: JobClass }[];
}): string[] {
	const held = opts.machines
		? ownersHeldToDedicated(opts.machines, opts.now)
		: new Set<string>();
	if (opts.pendingSlots) {
		const occupied = occupiedUserClasses(opts.occupancy, opts.now);
		const ids = new Set<string>();
		for (const slot of opts.pendingSlots) {
			if (held.has(slot.userId)) continue;
			if (occupied.has(classOccupancyKey(slot.userId, slot.jobClass))) continue;
			ids.add(slot.userId);
		}
		return [...ids];
	}
	const occupied = occupiedUserIds(opts.occupancy, opts.now);
	return opts.interactiveUserIds.filter((id) => !occupied.has(id) && !held.has(id));
}

export function pickMachineForUser(opts: {
	userId: string;
	feature: string | null;
	machines: MachineView[];
	occupancy: OccupancyRow[];
	now: number;
}): MachineView | null {
	const wantClass = jobClassForFeature(opts.feature);
	// A HighLevel workflow machine takes only jobs stamped for it.
	const machines = opts.machines.filter((m) => !isWorkflowMachineId(m.instanceId));
	const live = opts.occupancy.find(
		(r) =>
			r.userId === opts.userId &&
			!isWorkflowMachineId(r.instanceId) &&
			isLiveOccupancy(r, opts.now) &&
			occupancyClass(r) === wantClass,
	);
	if (live) {
		return machines.find((m) => m.instanceId === live.instanceId) ?? null;
	}
	const upDedicated = machines.filter(
		(m) => m.dedicatedUserId === opts.userId && isDedicatedBoxUp(m, opts.now),
	);
	const pool =
		upDedicated.length > 0
			? upDedicated
			: machines.filter((m) => !m.dedicatedUserId);
	const ready = pool
		.filter((m) => acceptsNewUsers(m))
		.filter((m) => (opts.feature ? featurePasses(m, opts.feature as never) : true))
		.filter((m) => occupyingOn(opts.occupancy, m.instanceId, opts.now).length < m.maxContexts)
		.filter((m) => {
			if (m.gpuMode === "comfy") return false;
			if (languageOnly(m)) {
				return opts.feature === "llm_qwen38_vision" && isVisionFamily(m);
			}
			return true;
		});
	ready.sort((a, b) => {
		const la = occupyingOn(opts.occupancy, a.instanceId, opts.now).length;
		const lb = occupyingOn(opts.occupancy, b.instanceId, opts.now).length;
		if (la !== lb) return la - lb;
		const pa = a.priceUsdPerHour ?? Number.POSITIVE_INFINITY;
		const pb = b.priceUsdPerHour ?? Number.POSITIVE_INFINITY;
		return pa - pb;
	});
	return ready[0] ?? null;
}
