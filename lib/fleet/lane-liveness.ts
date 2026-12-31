/**
 * lib/fleet/lane-liveness.ts — Could anything that is up run this pending job?
 *
 * The pending reaper (lib/mcp/job-staleness.ts) failed every never-claimed row
 * after an hour, whatever was up. That failed the tail of a vision backlog
 * queued behind one busy replica, and it left a job nobody could run sitting
 * the full hour. With JOB_EXPIRY_V2=1 a pending job waits while a live
 * machine, or a connected tab where the tool runs in a tab, could take it, and
 * fails only after JOB_EXPIRE_NO_RUNNER_MS (15 min) with no such runner.
 *
 * Near-term form (routing design, T4): a job's lane comes from the tool lists
 * lib/fleet/pending-scan.ts exports, and a machine counts for a job when its
 * pending scans return that tool, it serves that user, and nothing it reports
 * rules it out. The scheduler still decides who claims; this only says whether
 * anyone could. lib/mcp/job-lanes.ts replaces the lists later.
 *
 * Pure except loadLaneLiveness, which reads the fleet and the owners' tabs.
 */

import { EDITOR_REALM_PRESENCE_TOPIC } from "@/lib/editor/realm-presence";
import { hasWorkflowKeyArg } from "@/lib/llm/own-keys/job-tools";
import { type DeviceCapabilities, mobileCannotRun, parseCapabilities, toolDemand } from "@/lib/mcp/device-capability-routing";
import { WORKER_USER_AGENT } from "@/lib/mcp/editor-session";
import { INDEX_TAB_TOOLS, tabCanIndex } from "@/lib/mcp/index-route";
import { isTranscribeJobTool } from "@/lib/mcp/transcribe-job-tools";
import { TAB_VISION_TOOLS, tabCanUnderstand } from "@/lib/mcp/understand-route";
import { tabVisionFallbackEligible } from "@/lib/mcp/vision-fallback";
import type { getServiceSupabase } from "@/lib/supabase/service";
import { editorTier, isCardlessVoiceJob, isChromeImageGen, isFullEditorOnlyTool, isLightEditor } from "./browser-editor-replica";
import { editorVisionCapable, segmentBoxSees } from "./editor-vision-fallback";
import { isOwnMachineJob } from "./own-machine-index";
import { isSegmentTool } from "@/lib/source/vision/segments";
import { isEmbedCardsTool } from "@/lib/text-embed/cards-job";
import {
	cloreRunsComfy,
	DIRECTOR_ASK_TOOL,
	extraRequiredMachineFeatures,
	featurePasses,
	isPageLanguageTool,
	type MachineFeature,
	QWEN38_TEXT_TOOLS,
	requiredMachineFeature,
} from "./features";
import { familyFromTag, machineFamily, parseImageFamily } from "./image-family";
import { isMachineTranslateJob } from "./machine-translate";
import { OWN_GPU_PROVIDER, ownGpuTakesComfy, ownGpuTakesCompare } from "./own-gpu";
import { isUserOwnedMachine, machineOwnedOrShared } from "./machine-owner";
import { withSpaceBorrowers } from "./shared-space";
import { hasWorkflowMachineArg, isWorkflowMachineId } from "./workflow-stamp";
import { isOwnCloudProvider } from "./own-cloud-hosts";
import {
	BROWSER_EDITOR_NAMED_EDIT_TOOLS,
	COMFY_PENDING_TOOLS,
	editorToolsHeldByComfy,
	pendingScansForMachine,
	VISION_INDEX_TOOLS as INDEX_TOOLS,
	VISION_PENDING_TOOLS,
} from "./pending-scan";
import { type PrefetchSnapshot, parsePrefetchDetail, reconcileWeightFeatures } from "./prefetch-status";
import { lastHeardAt } from "./quiet";
import { type SoftPinEnv, softPinReleased } from "./retry-pin";
import {
	type FeatureStatus,
	type MachineStatus,
	type MachineView,
	PRESENCE_WINDOW_MS,
	type Provider,
	SYNTHETIC_SALAD_INSTANCE_ID,
} from "./types";

type Env = Record<string, string | undefined>;

// ─── Flags ──────────────────────────────────────────────────────────────────

/** How long a pending job may go with no live runner before it fails. */
export const JOB_EXPIRE_NO_RUNNER_DEFAULT_MS = 15 * 60_000;

/** JOB_EXPIRY_V2=1: pending jobs expire by lane liveness, not a fixed hour. Off by default. */
export function jobExpiryV2Enabled(env: Env = process.env): boolean {
	const raw = (env.JOB_EXPIRY_V2 ?? "").trim().toLowerCase();
	return raw === "1" || raw === "true";
}

/** JOB_EXPIRE_NO_RUNNER_MS, at least a minute; 15 minutes when unset or unreadable. */
export function jobExpireNoRunnerMs(env: Env = process.env): number {
	const n = Number(env.JOB_EXPIRE_NO_RUNNER_MS);
	return Number.isFinite(n) && n > 0 ? Math.max(60_000, n) : JOB_EXPIRE_NO_RUNNER_DEFAULT_MS;
}

// ─── Lanes ──────────────────────────────────────────────────────────────────

/** The kind of work (routing design §3.2), as the pending scans split it today. */
export type JobLane =
	| "transcribe"
	| "vision_llm"
	| "vision_index"
	| "speakers"
	| "compare"
	| "comfy"
	| "blender"
	| "language"
	| "render"
	| "editor";

const SPEAKERS_TOOL = "source_index_speakers";

/** The CPU index: appearance stills, sentence windows, their search. */
const VISION_INDEX_TOOLS: readonly string[] = INDEX_TOOLS;

/** Qwen3-VL on the vision box: understand, layout QC, scene captions. */
const VISION_LLM_TOOLS: readonly string[] = VISION_PENDING_TOOLS.filter(
	(tool) => tool !== SPEAKERS_TOOL && !VISION_INDEX_TOOLS.includes(tool),
);

/** Blender recipes on the Comfy image. */
const BLENDER_TOOLS: readonly string[] = ["object_bake_blender", "object_edit_mesh", "set_generate_room"];

const COMFY_SCAN_TOOLS: readonly string[] = COMFY_PENDING_TOOLS;
const LANGUAGE_TOOLS: readonly string[] = QWEN38_TEXT_TOOLS;
const NAMED_EDIT_TOOLS: readonly string[] = BROWSER_EDITOR_NAMED_EDIT_TOOLS;

let heldByComfy: ReadonlySet<string> | null = null;

/** The browser-editor scan: `editor_*` minus what Comfy holds, plus the named edit tools. */
export function isEditorScanTool(tool: string): boolean {
	if (NAMED_EDIT_TOOLS.includes(tool)) return true;
	if (!tool.startsWith("editor_")) return false;
	heldByComfy ??= new Set(editorToolsHeldByComfy());
	return !heldByComfy.has(tool);
}

/**
 * The lane a pending job waits in, or null for work no machine scan returns
 * (server tools, match jobs): the fixed window still applies to those.
 */
export function laneForTool(
	tool: string | null | undefined,
	args?: Record<string, unknown> | null,
): JobLane | null {
	if (typeof tool !== "string" || !tool) return null;
	if (isTranscribeJobTool(tool)) return "transcribe";
	if (tool === SPEAKERS_TOOL) return "speakers";
	if (VISION_INDEX_TOOLS.includes(tool)) return "vision_index";
	if (VISION_LLM_TOOLS.includes(tool)) return "vision_llm";
	if (tool === "editor_compare_media") return "compare";
	if (BLENDER_TOOLS.includes(tool)) return "blender";
	// A picture or animation the relay resolved to `provider: "chrome"` is Chrome work.
	if (COMFY_SCAN_TOOLS.includes(tool)) return isChromeImageGen(tool, args) ? "editor" : "comfy";
	if (LANGUAGE_TOOLS.includes(tool) || isMachineTranslateJob(tool, args)) return "language";
	if (toolDemand(tool) === "render") return "render";
	if (isEditorScanTool(tool)) return "editor";
	return null;
}

const LANE_NOUN: Record<JobLane, string> = {
	transcribe: "transcription machine",
	vision_llm: "vision machine",
	vision_index: "vision machine",
	speakers: "vision machine",
	compare: "GPU machine",
	comfy: "GPU machine",
	blender: "GPU machine",
	language: "language machine",
	render: "editor machine",
	editor: "editor machine",
};

/** What a job in this lane waits for, as the user reads it ("vision machine"). */
export function laneNoun(lane: JobLane): string {
	return LANE_NOUN[lane];
}

// ─── Runners ────────────────────────────────────────────────────────────────

/** The kind of machine or page that runs work (routing design §3.2). */
export type RunnerKind =
	| "salad_transcribe"
	| "salad_vision"
	/** A browser-editor box on the 9B or 4B tier. */
	| "box_chrome"
	/** The gemma270m tier (Qwen 3 0.6B): edit and export only. */
	| "box_chrome_light"
	| "clore_comfy"
	/** A user's own GPU machine (lib/fleet/own-gpu.ts). */
	| "own_gpu"
	/** A user's own tab. */
	| "tab"
	/** A box's headless Chrome page, signed in as the user it serves. */
	| "worker_page";

/** The machine fields liveness reads. A MachineView fits. */
export type LaneMachine = Pick<
	MachineView,
	"instanceId" | "provider" | "status" | "enabled" | "lastSeenAt" | "imageTag" | "features"
> &
	Partial<Pick<MachineView, "imageFamily" | "llmTier" | "dedicatedUserId" | "sharedWith">>;

/** One device_sessions row, as read. */
export interface PresenceRow {
	user_id?: string | null;
	device_id?: string | null;
	user_agent?: string | null;
	last_seen_at?: string | null;
	disconnected_at?: string | null;
	capabilities?: unknown;
	topic?: string | null;
}

export interface LiveRunner {
	kind: RunnerKind;
	/** Last heartbeat (a machine) or presence beat (a page), in ms. */
	seenAt: number;
	machine?: LaneMachine;
	userId?: string;
	deviceId?: string;
	caps?: DeviceCapabilities | null;
	/** A hidden editor-session realm: it runs only the session it holds. */
	realm?: boolean;
}

export interface LaneLiveness {
	now: number;
	runners: LiveRunner[];
	/** Owners whose dedicated box is up. Shared machines do not serve them (lib/fleet/dedicated.ts). */
	heldUsers: ReadonlySet<string>;
	/** The fleet as read, for the Comfy feature rule (requiredMachineFeature). */
	machines: LaneMachine[];
}

/** What a polling machine is, from the same family and tag rules as pendingScansForMachine. */
export function runnerKindForMachine(machine: LaneMachine): RunnerKind | null {
	// Always "seen now": it says nothing about whether a box is up.
	if (machine.instanceId === SYNTHETIC_SALAD_INSTANCE_ID) return null;
	const family = machineFamily(machine);
	if (family === "transcribe") return "salad_transcribe";
	if (family === "vision") return "salad_vision";
	if (family === "browser-editor") return isLightEditor(machine) ? "box_chrome_light" : "box_chrome";
	// Only Clore runs the Comfy image's work (features.ts cloreRunsComfy).
	if (family === "ai-image-video") return cloreRunsComfy(machine) ? "clore_comfy" : null;
	if (machine.provider === OWN_GPU_PROVIDER) return "own_gpu";
	return null;
}

/** A machine that may still take work: enabled, not retiring, and it has polled at least once. */
function machineCounts(machine: LaneMachine): boolean {
	if (machine.enabled === false) return false;
	if (machine.status === "draining" || machine.status === "terminated") return false;
	return Number.isFinite(machine.lastSeenAt) && machine.lastSeenAt > 0;
}

/** Mirrors ownersHeldToDedicated (lib/fleet/dedicated.ts) for these rows. */
function heldToDedicated(machines: readonly LaneMachine[], now: number): Set<string> {
	const held = new Set<string>();
	for (const m of machines) {
		if (m.provider === OWN_GPU_PROVIDER || isOwnCloudProvider(m.provider)) continue;
		if (!m.dedicatedUserId || m.enabled === false) continue;
		if (m.status !== "ready" && m.status !== "degraded") continue;
		if (now - m.lastSeenAt > PRESENCE_WINDOW_MS) continue;
		held.add(m.dedicatedUserId);
	}
	return held;
}

/**
 * Every machine and page that could take work, with when it was last seen.
 * A disconnected page counts until the moment it disconnected.
 */
export function liveRunnerKinds(
	machines: readonly LaneMachine[],
	presence: readonly PresenceRow[],
	now: number,
): LaneLiveness {
	const runners: LiveRunner[] = [];
	for (const machine of machines) {
		if (!machineCounts(machine)) continue;
		const kind = runnerKindForMachine(machine);
		if (kind) runners.push({ kind, seenAt: machine.lastSeenAt, machine });
	}
	for (const row of presence) {
		const userId = typeof row.user_id === "string" ? row.user_id : "";
		const lastSeen = Date.parse(String(row.last_seen_at ?? ""));
		if (!userId || !Number.isFinite(lastSeen)) continue;
		const gone = Date.parse(String(row.disconnected_at ?? ""));
		const caps = parseCapabilities(row.capabilities);
		const worker = row.user_agent === WORKER_USER_AGENT || caps?.headless === true;
		runners.push({
			kind: worker ? "worker_page" : "tab",
			seenAt: Number.isFinite(gone) ? Math.min(lastSeen, gone) : lastSeen,
			userId,
			deviceId: typeof row.device_id === "string" ? row.device_id : "",
			caps,
			realm: row.topic === EDITOR_REALM_PRESENCE_TOPIC,
		});
	}
	return { now, runners, heldUsers: heldToDedicated(machines, now), machines: [...machines] };
}

/** This machine's pending scans return the tool. */
export function scansSeeTool(machine: LaneMachine, tool: string): boolean {
	// A person's own machine also scans for its owner's transcripts (pending-scan.ts).
	const userOwned = isUserOwnedMachine({ instanceId: machine.instanceId ?? "", provider: machine.provider ?? null });
	return pendingScansForMachine(machine, { userOwned, workflow: isWorkflowMachineId(machine.instanceId) }).some((scan) => {
		if (scan.kind === "all") return true;
		if (scan.kind === "editor") return isEditorScanTool(tool);
		return scan.tools.includes(tool);
	});
}

interface LaneJob {
	tool: string;
	args: Record<string, unknown>;
	lane: JobLane;
	userId: string | null;
}

/**
 * The files a vision_index job loads on a vision box: CLIP for sentence
 * windows and their search, the ONNX index set for the rest.
 */
function indexWeightsFor(machine: LaneMachine, tool: string): boolean {
	return isSegmentTool(tool) ? segmentBoxSees(machine) : featurePasses(machine, "vision_index");
}

/** Not reported as failed. A box still downloading or loading a model will have it. */
function notFailed(machine: LaneMachine, feature: string): boolean {
	return machine.features?.[feature] !== "fail";
}

/** Same rule as the scheduler's pinnedInstanceId (lib/fleet/scheduler.ts). */
function pinnedInstance(args: Record<string, unknown>): string | null {
	const v = args.__instanceId;
	return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Dedicated boxes and own machines serve their owner; shared boxes do not serve a held owner. */
function servesUser(kind: RunnerKind, machine: LaneMachine, job: LaneJob, live: LaneLiveness): boolean {
	const owner = machine.dedicatedUserId ?? null;
	if (kind === "own_gpu") return Boolean(owner) && owner === job.userId;
	if (kind === "salad_transcribe") return true;
	if (owner) return machineOwnedOrShared(machine, job.userId);
	return !(job.userId && live.heldUsers.has(job.userId));
}

/**
 * A Comfy box could run this graph unless it reports a required feature as
 * failed. Weights still downloading, or an install still running, count: a
 * box mid-rent is 15-25 minutes from ready.
 */
function comfyCouldRun(machine: LaneMachine, job: LaneJob, machines: LaneMachine[]): boolean {
	if (isChromeImageGen(job.tool, job.args)) return false;
	if (!notFailed(machine, "comfy_install")) return false;
	const needs: (MachineFeature | null)[] = [
		requiredMachineFeature(job.tool, machines, job.args),
		...extraRequiredMachineFeatures(job.tool, job.args),
	];
	return needs.every((feature) => !feature || notFailed(machine, feature));
}

function machineServes(kind: RunnerKind, machine: LaneMachine, job: LaneJob, live: LaneLiveness): boolean {
	const { tool, args, lane } = job;
	if (args.__tabOnly === true) return false;
	// Card meaning vectors are a tab's alone, stamped or not: no machine of ours makes a vector.
	if (isEmbedCardsTool(tool) && !isOwnMachineJob(tool, args)) return false;
	if (!scansSeeTool(machine, tool)) return false;
	if (!servesUser(kind, machine, job, live)) return false;
	switch (kind) {
		case "salad_transcribe":
			return lane === "transcribe";
		case "salad_vision":
			// These weights are baked or report as they land; a replica without them never takes the job.
			if (lane === "speakers") return featurePasses(machine, "speakers");
			if (lane === "vision_index") return indexWeightsFor(machine, tool);
			if (lane === "vision_llm") return featurePasses(machine, "llm_qwen38_vision");
			return false;
		case "box_chrome":
			// Language is the 9B editor's controller's, even a row the pending
			// route stamped `__comfyJob` when it handed the job to that loop
			// (app/api/worker/pending/route.ts:970-990), and a stalled one's
			// retry, which keeps the stamp (lib/mcp/job-staleness.ts:541-566):
			// scheduler.ts:1281-1293 textOnThisLlm and pushComfy (1300-1318)
			// hand it to the loop, and workers/ai-image-video/src/controller.mjs:515-528
			// runs it outside any page. The 4B tier answers none of a person's.
			// A HighLevel workflow's writing is its own machine's, whatever the tier: a key answers it,
			// or that page's own model (scheduler.ts keyedPageLanguageJob).
			if (lane === "language") {
				if (hasWorkflowMachineArg(args)) return isWorkflowMachineId(machine.instanceId);
				return editorTier(machine) === "qwen9b" && notFailed(machine, "llm_qwen9b");
			}
			// The other lanes run in the box's Chrome page, which refuses a
			// `__comfyJob` row (packages/actioneditor-editor/services/mcp-relay-client.ts:969).
			if (args.__comfyJob === true) return false;
			if (lane === "transcribe") return notFailed(machine, "stt_whisper");
			// The vision backup in the editor's Chrome (lib/fleet/editor-vision-fallback.ts).
			if (lane === "vision_llm" || lane === "vision_index" || lane === "speakers" || lane === "compare") {
				return editorVisionCapable({ tool, args }) && notFailed(machine, "webgpu_adapter");
			}
			return lane === "editor" || lane === "render";
		case "box_chrome_light":
			// A person's own Space built with Blender runs their rooms in its loop (studio-space-blender.md
			// stage 4); servesUser already keeps it to its owner. Shared light editors have no Blender.
			if (lane === "blender") return isOwnCloudProvider(machine.provider) && machine.features?.comfy_set_cuboid === "pass";
			// Clip ideas and social copy, run whole in the page (scheduler.ts keyedPageLanguageJob): a
			// HighLevel workflow's, with a key or the machine's own model, only on a workflow machine (its
			// scope's own or this site's for paid runs, never a shared light editor or a person's Space);
			// the owner's own on their Space. The job is stamped `__comfyJob` once handed to the loop, so
			// this comes before that check. A person with no key of their own is not told apart here:
			// their job waits while their Space is up, as it would for any machine that might take it.
			// A workflow's translation is that machine's too (machine-translate.ts).
			if (lane === "language") {
				if (hasWorkflowMachineArg(args) || hasWorkflowKeyArg(args)) return isWorkflowMachineId(machine.instanceId);
				return isPageLanguageTool(tool) && isOwnCloudProvider(machine.provider);
			}
			// The owner's transcripts: its page loads Whisper, as a tab does (scheduler.ts ownLightTakesTranscript).
			if (lane === "transcribe") return isOwnCloudProvider(machine.provider);
			// The index, who-is-talking or scene captions its owner's press sent to it (own-machine-index.ts).
			if (lane === "vision_index" || lane === "speakers" || lane === "vision_llm" || lane === "compare") {
				return isOwnCloudProvider(machine.provider) && isOwnMachineJob(tool, args);
			}
			if (args.__comfyJob === true) return false;
			// A voice for a HighLevel workflow on its scope's own Space, or a built-in one for a person on theirs (scheduler.ts).
			if ((isWorkflowMachineId(machine.instanceId) || isOwnCloudProvider(machine.provider)) && isCardlessVoiceJob(tool, args)) return true;
			return (lane === "editor" || lane === "render") && !isFullEditorOnlyTool(tool, args);
		case "clore_comfy":
			if (lane === "comfy") return comfyCouldRun(machine, job, live.machines);
			return lane === "compare" || lane === "blender";
		case "own_gpu":
			if (lane === "comfy") return ownGpuTakesComfy(machine, { userId: job.userId, tool, args });
			if (lane === "compare") return ownGpuTakesCompare(machine, { userId: job.userId, tool });
			return false;
		default:
			return false;
	}
}

/** The user's own tab, as packages/actioneditor-editor/services/mcp-relay-client.ts isRunnableHere sees it. */
function tabServes(caps: DeviceCapabilities | null, job: LaneJob): boolean {
	const { tool, args, lane } = job;
	// A vision job no box took is offered to the tab in place (lib/mcp/vision-fallback.ts),
	// which drops the box-only marks.
	if (TAB_VISION_TOOLS.includes(tool)) {
		const offered =
			tabVisionFallbackEligible({ tool, args }) ||
			((args.__browserIndex === true || args.__tabOnly === true) && args.__workerOnly !== true);
		return offered && editorVisionCapable({ tool, args }) && tabCanUnderstand(caps, tool);
	}
	if (args.__workerOnly === true || args.__comfyJob === true || args.__sidecarJob === true) return false;
	// The index is the tab's only when the relay offered it (lib/mcp/index-route.ts).
	if (INDEX_TAB_TOOLS.includes(tool)) {
		return (args.__browserIndex === true || args.__tabOnly === true) && tabCanIndex(tool, caps);
	}
	if (lane === "language") {
		// The tab has no director_ask handler; the editor box's controller answers it.
		if (tool === DIRECTOR_ASK_TOOL) return false;
	} else if (lane === "comfy") {
		// Only an unresolved or Chrome picture; every other Comfy graph throws in Chrome.
		if (tool !== "editor_generate_image") return false;
		if (String(args.provider ?? "").trim().toLowerCase() === "comfy") return false;
	} else if (lane !== "editor" && lane !== "render" && lane !== "transcribe") {
		// SVG and Blender never run in a tab.
		return false;
	}
	// A phone cannot hold the models.
	return !(caps?.isMobile === true && mobileCannotRun(tool));
}

function pageServes(runner: LiveRunner, job: LaneJob): boolean {
	if (!job.userId || runner.userId !== job.userId) return false;
	// A session may be held by any of its owner's pages, phones included, and
	// woken into one; the realm that holds it takes the job.
	if (typeof job.args.__sessionId === "string" && job.args.__sessionId.length > 0) return true;
	if (runner.realm) return false;
	if (runner.kind === "worker_page") {
		if (job.args.__comfyJob === true || job.args.__tabOnly === true) return false;
		return job.lane === "editor" || job.lane === "render";
	}
	return tabServes(runner.caps ?? null, job);
}

export interface RunnerQuery {
	/** The job's owner: tabs, worker pages, dedicated boxes and own machines serve only their own user. */
	userId?: string | null;
	/** A runner last seen this long ago or less counts. Default: the fleet presence window. */
	withinMs?: number;
	/**
	 * When the job was created or requeued (epoch ms). With it, a box pin that
	 * has lapsed (a sidecar's soft pin, lib/fleet/retry-pin.ts softPinReleased)
	 * holds no longer, as in the scheduler. Without it every pin holds.
	 */
	createdAt?: number;
	/** Where JOB_SOFT_PIN_MS is read; process.env when omitted. */
	env?: SoftPinEnv;
}

/**
 * True when some machine or page seen within `withinMs` could take this job.
 * A job pinned to a box (`__instanceId`) or a device (`__deviceId`) has only
 * that runner, until a soft box pin lapses: then any machine that could take
 * it counts, but no Chrome page, since isRunnableHere refuses a job pinned to
 * another box. A tool with no lane has no runner here.
 */
export function toolHasLiveRunner(
	tool: string | null | undefined,
	args: Record<string, unknown> | null | undefined,
	live: LaneLiveness,
	query: RunnerQuery = {},
): boolean {
	const lane = laneForTool(tool, args);
	if (!lane || typeof tool !== "string") return false;
	const a = args ?? {};
	const withinMs = query.withinMs ?? PRESENCE_WINDOW_MS;
	const userId = typeof query.userId === "string" && query.userId ? query.userId : null;
	// A HighLevel workflow machine, and a page open on one, runs only jobs stamped for it
	// (workflow-stamp.ts): any other job, pinned to it or not, has no runner there.
	const stamped = hasWorkflowMachineArg(a);
	const fresh = live.runners.filter(
		(runner) =>
			live.now - runner.seenAt <= withinMs &&
			(stamped || !isWorkflowMachineId(runner.machine?.instanceId ?? runner.caps?.instanceId)),
	);
	const pin = pinnedInstance(a);
	const pinLapsed =
		pin != null &&
		query.createdAt != null &&
		softPinReleased({ tool, args: a, createdAt: query.createdAt }, live.now, query.env);
	if (pin && !pinLapsed) {
		return fresh.some((runner) => runner.machine?.instanceId === pin && scansSeeTool(runner.machine, tool));
	}
	const device = typeof a.__deviceId === "string" && a.__deviceId ? a.__deviceId : null;
	if (device) {
		return fresh.some((runner) => !runner.machine && runner.deviceId === device && (!userId || runner.userId === userId));
	}
	const job: LaneJob = { tool, args: a, lane, userId };
	return fresh.some((runner) => {
		if (!runner.machine) return !pin && pageServes(runner, job);
		const pageOnAnotherBox =
			pin != null &&
			runner.machine.instanceId !== pin &&
			(runner.kind === "box_chrome" || runner.kind === "box_chrome_light");
		return !pageOnAnotherBox && machineServes(runner.kind, runner.machine, job, live);
	});
}

// ─── The queue's line ───────────────────────────────────────────────────────

/** A pending job unclaimed this long says what it waits for in the job queue. */
export const QUEUE_WAIT_LABEL_AFTER_MS = 60_000;

/**
 * JOB_EXPIRY_V2: "a vision machine" for a pending job no machine has taken
 * in a minute, shown as "Waiting on a vision machine" by the job queue
 * (app/(workspace)/workspace/job-queue-panel.tsx). Null with the flag
 * off, for work no machine scan returns, and for a job parked on a live
 * vision run (`__visionWait`).
 */
export function queueMachineWait(
	job: { tool: string; status: string; args: Record<string, unknown> | null; createdAt: string },
	siblings: ReadonlyArray<{ id: string; status: string }> = [],
	now = Date.now(),
	env: Env = process.env,
): string | null {
	if (!jobExpiryV2Enabled(env) || job.status !== "pending") return null;
	const args = job.args ?? {};
	const lane = laneForTool(job.tool, args);
	if (!lane) return null;
	const created = Date.parse(job.createdAt);
	const requeued = Number(args.__requeuedAt);
	const since = Number.isFinite(requeued) && requeued > created ? requeued : created;
	if (!Number.isFinite(since) || now - since < QUEUE_WAIT_LABEL_AFTER_MS) return null;
	const parkedOn = args.__visionWait;
	if (
		typeof parkedOn === "string" &&
		siblings.some((s) => s.id === parkedOn && (s.status === "pending" || s.status === "running" || s.status === "paused"))
	) {
		return null;
	}
	return `a ${LANE_NOUN[lane]}`;
}

// ─── Loading ────────────────────────────────────────────────────────────────

type Supabase = ReturnType<typeof getServiceSupabase>;

/** Owners per device_sessions read, so the IN list stays short. */
const PRESENCE_USER_CHUNK = 50;

/** worker_instances → the fields liveness reads; the same defaults as the registry's asMachine. */
function laneMachineFromRow(row: Record<string, unknown>, features: Record<string, FeatureStatus>, now: number): LaneMachine {
	return {
		instanceId: String(row.instance_id),
		provider: (row.provider as Provider) || "salad",
		status: (row.status as MachineStatus) || "ready",
		enabled: row.enabled !== false,
		lastSeenAt: lastHeardAt(row, now),
		imageTag: (row.image_tag as string | null) ?? null,
		imageFamily: parseImageFamily(row.image_family) ?? familyFromTag(row.image_tag as string | null),
		llmTier: (row.llm_tier as string | null) ?? null,
		features,
		dedicatedUserId: (row.dedicated_user_id as string | null) ?? null,
	};
}

/**
 * Read the fleet, and the presence of these users' pages within `windowMs`,
 * once. Null when any read fails: nothing may expire on a fleet nobody could
 * read. (loadMachines treats a failed read as an empty fleet and adds the
 * always-seen `salad-env` row, so it is not used here.)
 */
export async function loadLaneLiveness(
	supabase: Supabase,
	opts: { now?: number; userIds?: readonly (string | null | undefined)[]; windowMs?: number } = {},
): Promise<LaneLiveness | null> {
	const now = opts.now ?? Date.now();
	const windowMs = opts.windowMs ?? jobExpireNoRunnerMs();
	try {
		const { data: rows, error } = await supabase.from("worker_instances").select("*").neq("status", "terminated");
		if (error || !Array.isArray(rows)) return null;
		const instanceRows = rows as Record<string, unknown>[];
		const ids = instanceRows.map((row) => String(row.instance_id ?? "")).filter(Boolean);
		const featuresById = new Map<string, Record<string, FeatureStatus>>();
		const prefetchById = new Map<string, PrefetchSnapshot>();
		if (ids.length > 0) {
			const { data: caps, error: capsError } = await supabase
				.from("machine_capabilities")
				.select("instance_id, feature, status, detail")
				.in("instance_id", ids);
			if (capsError || !Array.isArray(caps)) return null;
			for (const cap of caps as Record<string, unknown>[]) {
				const id = String(cap.instance_id ?? "");
				const bag = featuresById.get(id) ?? {};
				bag[String(cap.feature)] = cap.status as FeatureStatus;
				featuresById.set(id, bag);
				if (cap.feature === "comfy_prefetch") {
					const snapshot = parsePrefetchDetail(cap.detail);
					if (snapshot) prefetchById.set(id, snapshot);
				}
			}
		}
		const machines = instanceRows.map((row) => {
			const id = String(row.instance_id ?? "");
			return laneMachineFromRow(
				row,
				reconcileWeightFeatures(featuresById.get(id) ?? {}, prefetchById.get(id) ?? null),
				now,
			);
		});
		await withSpaceBorrowers(supabase, machines);

		const users = [...new Set((opts.userIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0))];
		const since = new Date(now - windowMs).toISOString();
		const presence: PresenceRow[] = [];
		for (let i = 0; i < users.length; i += PRESENCE_USER_CHUNK) {
			const { data, error: presenceError } = await supabase
				.from("device_sessions")
				.select("user_id, device_id, user_agent, last_seen_at, disconnected_at, capabilities, topic")
				.in("user_id", users.slice(i, i + PRESENCE_USER_CHUNK))
				.gte("last_seen_at", since);
			if (presenceError || !Array.isArray(data)) return null;
			presence.push(...(data as PresenceRow[]));
		}
		return liveRunnerKinds(machines, presence, now);
	} catch {
		return null;
	}
}
