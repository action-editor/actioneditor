/**
 * lib/mcp/job-lanes.ts — Which lane a job waits in, which kinds of runner may
 * claim it, how urgent it is, and which lanes a runner asks for (routing
 * design §3.2, task T8).
 *
 * A lane is the kind of work. A runner kind is the kind of machine or page
 * that claims it. This is the TypeScript twin of the mapping the lanes SQL
 * (the mcp_jobs lane functions and trigger in supabase/schema.sql)
 * writes into `lane`, `runner_kinds`, `priority` and the pin columns, and of
 * what the claim wrapper asks for on a machine's behalf.
 * test/job-lanes.test.ts checks that every tool named here appears in that
 * SQL, so the two cannot drift silently.
 *
 * It follows who claims today, not the design's wish list:
 * - a machine kind takes a job only where that machine's pending scans
 *   (lib/fleet/pending-scan.ts) and the scheduler's rules would offer it;
 * - a page (the user's tab, a box's Chrome page) takes what isRunnableHere
 *   (packages/actioneditor-editor/services/mcp-relay-client.ts) accepts.
 * Rules that depend on the live fleet stay with the claim path: an idle vision
 * replica that answers first, the light editor only while no full editor is
 * up, a dedicated box serving its owner, the transcribe machine's head start
 * only while it is ready. So do the rules on a job's realm (`__sessionId`,
 * `__deviceId`: machines skip an interactive one, see runnerKindsFor). v2 has
 * no one-render-per-user rule (owner decision 2026-11-08: a user may queue any
 * number of jobs of any kind, and the queue order makes them wait); v1's stays
 * in lib/mcp/job-queue.ts renderLaneBlocker.
 *
 * Pure: nothing here reads the database, the clock or the environment, except
 * JOB_SOFT_PIN_MS through the `env` a caller passes (process.env otherwise).
 */

import {
	browserEditorModelReady,
	isCardlessVoiceJob,
	isChromeImageGen,
	isFullEditorOnlyTool,
	isLightEditor,
} from "@/lib/fleet/browser-editor-replica";
import { EDITOR_VISION_GRACE_MS, editorVisionCapable } from "@/lib/fleet/editor-vision-fallback";
import { isOwnMachineJob } from "@/lib/fleet/own-machine-index";
import { isOwnMachineStudioJob } from "@/lib/fleet/own-machine-studio";
import { OWN_CLOUD_WAIT_ARG } from "@/lib/fleet/own-cloud-hosts";
import {
	cloreRunsComfy,
	DIRECTOR_ASK_TOOL,
	featurePasses,
	isMeshGenerateTool,
	type MachineFeature,
	QWEN38_TEXT_TOOLS,
} from "@/lib/fleet/features";
import { machineFamily } from "@/lib/fleet/image-family";
import { TRANSLATE_TOOL } from "@/lib/fleet/machine-translate";
import { OWN_GPU_PROVIDER } from "@/lib/fleet/own-gpu";
import {
	BROWSER_EDITOR_NAMED_EDIT_TOOLS,
	COMFY_PENDING_TOOLS,
	editorToolsHeldByComfy,
	VISION_INDEX_TOOLS,
	VISION_PENDING_TOOLS,
} from "@/lib/fleet/pending-scan";
import { isHardPin, pinnedSinceMs, type SoftPinEnv, softPinMs, softPinTool } from "@/lib/fleet/retry-pin";
import { SALAD_TRANSCRIBE_TOOLS } from "@/lib/fleet/transcribe-replica";
import { type MachineView, SYNTHETIC_SALAD_INSTANCE_ID } from "@/lib/fleet/types";
import { hasWorkflowMachineArg } from "@/lib/fleet/workflow-stamp";
import { type Feature, grantsForProduct, type PlanGrants } from "@/lib/plan/grants";

type Args = Record<string, unknown>;

// ─── Lanes ──────────────────────────────────────────────────────────────────

export const LANES = [
	"transcribe",
	"vision_llm",
	"vision_index",
	"speakers",
	"compare",
	"comfy",
	"blender",
	"language",
	"render",
	"editor",
	"server",
] as const;

export type Lane = (typeof LANES)[number];

const SPEAKERS_TOOL = "source_index_speakers";
const COMPARE_TOOL = "editor_compare_media";
const BLENDER_TOOLS = ["object_bake_blender", "object_edit_mesh", "set_generate_room"] as const;

/**
 * The encodes: every tool lib/mcp/device-capability-routing.ts calls a render
 * (`toolDemand === "render"`), which is also what v1's one-render-per-user rule
 * keys on (lib/mcp/job-queue.ts isRenderLaneTool; v2 has no such rule). Named
 * here so the SQL twin can be checked; the test fails when that list moves.
 */
const RENDER_LANE_TOOLS = [
	"template_render_video",
	"template_render_gif",
	"template_render_audio",
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	"queue_render_frames",
	"editor_export_video",
	"editor_export_audio",
	"editor_render_gif",
	"editor_prepare_export_sources",
] as const;

/** Rows nothing on the fleet or in a tab claims; the pending route leaves them out. */
const SERVER_TOOLS = ["look_plan_ideas"] as const;

function without(list: readonly string[], drop: readonly string[]): string[] {
	return list.filter((tool) => !drop.includes(tool));
}

/**
 * The tools each lane names. The `editor` lane also takes every other
 * `editor_*` tool and, as the catch-all, any tool no list names (feed polls
 * and the rest a tab runs), so no pending row is left without a lane. Such an
 * unnamed tool is the tab's alone (runnerKindsFor): in v1 only the user's own
 * page runs a tool no box scan lists.
 */
export const LANE_TOOLS: Readonly<Record<Lane, readonly string[]>> = {
	transcribe: [...SALAD_TRANSCRIBE_TOOLS],
	vision_llm: without(VISION_PENDING_TOOLS, [SPEAKERS_TOOL, ...VISION_INDEX_TOOLS]),
	vision_index: [...VISION_INDEX_TOOLS],
	speakers: [SPEAKERS_TOOL],
	compare: [COMPARE_TOOL],
	comfy: without(COMFY_PENDING_TOOLS, [COMPARE_TOOL, ...BLENDER_TOOLS]),
	blender: [...BLENDER_TOOLS],
	language: [...QWEN38_TEXT_TOOLS, TRANSLATE_TOOL],
	render: [...RENDER_LANE_TOOLS],
	editor: without(BROWSER_EDITOR_NAMED_EDIT_TOOLS, RENDER_LANE_TOOLS),
	server: [...SERVER_TOOLS],
};

const LANE_BY_TOOL: ReadonlyMap<string, Lane> = new Map(
	LANES.flatMap((lane) => LANE_TOOLS[lane].map((tool) => [tool, lane] as const)),
);

/**
 * The lane a job waits in. Null only without a tool; a tool no lane names is
 * `editor` (owner decision 2026-11-08, the lanes migration's
 * mcp_job_lane_for agrees), so the v2 claim never strands it. A picture or
 * animation the relay resolved to `provider: "chrome"` is Chrome work, so it
 * is editing, not Comfy. `editor_captions_from_audio` is editing too: it runs
 * Whisper on the open project in the editor page, and the transcribe machine
 * never scans it.
 */
export function laneForTool(tool: string | null | undefined, args?: Args | null): Lane | null {
	if (typeof tool !== "string" || !tool) return null;
	const lane = LANE_BY_TOOL.get(tool);
	if (lane === "comfy" && isChromeImageGen(tool, args)) return "editor";
	// Handed to the person's own machine's page, which sends it to their Hugging Face studio.
	if (isOwnMachineStudioJob(tool, args)) return "editor";
	return lane ?? "editor";
}

let heldByComfy: ReadonlySet<string> | null = null;

/**
 * What the browser-editor box's editor scan returns: the named edit tools and
 * `editor_*` minus what the Comfy box holds (pending-scan.ts). A box claims
 * editing work only from this scan.
 */
export function isEditorScanTool(tool: string): boolean {
	if ((BROWSER_EDITOR_NAMED_EDIT_TOOLS as readonly string[]).includes(tool)) return true;
	if (!tool.startsWith("editor_")) return false;
	heldByComfy ??= new Set(editorToolsHeldByComfy());
	return !heldByComfy.has(tool);
}

/** How long a claim holds before another runner may adopt the job, unless renewed. */
export const LANE_LEASE_MS = 2 * 60_000;

/** A transcription chunk can run past two minutes on a slow card. */
export const TRANSCRIBE_LEASE_MS = 3 * 60_000;

/** The lease a claim in this lane gets (§3.2). The `server` lane is never claimed, so its lease is moot. */
export function laneLeaseMs(lane: Lane): number {
	return lane === "transcribe" ? TRANSCRIBE_LEASE_MS : LANE_LEASE_MS;
}

// ─── Runner kinds ───────────────────────────────────────────────────────────

/**
 * Who claims. `box_chrome` is a 9B or 4B browser-editor box, its controller
 * and its Chrome pages alike; `box_chrome_light` is the 0.6B tier (`gemma270m`), which only
 * edits and exports; `tab` is the user's own browser.
 */
export const RUNNER_KINDS = [
	"salad_transcribe",
	"salad_vision",
	"clore_comfy",
	"own_gpu",
	"box_chrome",
	"box_chrome_light",
	"tab",
] as const;

export type RunnerKind = (typeof RUNNER_KINDS)[number];

/** The lanes the editor box's Chrome backs up (lib/fleet/editor-vision-fallback.ts). */
const EDITOR_VISION_LANES: ReadonlySet<Lane> = new Set<Lane>(["vision_llm", "vision_index", "speakers", "compare"]);

/** Every tool in these lanes is a box sidecar (features.ts isSidecarTool): a box may take it at once. */
const SIDECAR_LANES: ReadonlySet<Lane> = new Set<Lane>([
	"vision_llm",
	"vision_index",
	"speakers",
	"compare",
	"blender",
]);

/**
 * A Chrome page claims this work (POST /api/mcp/jobs, isRunnableHere); the
 * rest is claimed by the machine's own loop (PATCH /api/worker/jobs, or the
 * v2 claim: lib/fleet/claim-v2-flags.ts machineLoopLanes).
 *
 * On a box, language jobs go to the controller, which answers in the editor
 * page: a full editor's loop is handed one (lib/fleet/scheduler.ts
 * textOnThisLlm, then pushComfy), a light editor's only one held for its owner
 * or stamped for its HighLevel workflows (keyedPageLanguageJob), and
 * workers/ai-image-video/src/controller.mjs runs it. A user's own GPU machine
 * has no page: its loop takes its owner's Comfy and compare jobs.
 */
export function pageClaims(kind: RunnerKind, lane: Lane): boolean {
	if (kind === "tab") return true;
	// A person's own light editor Space runs Blender in its loop (studio-space-blender.md stage 4).
	if (kind === "box_chrome_light") return lane !== "blender" && lane !== "language";
	if (kind === "box_chrome") return lane !== "language";
	return false;
}

/** The scheduler's pin (lib/fleet/scheduler.ts pinnedInstanceId): `__instanceId` only. */
function pinnedInstanceId(args: Args): string | null {
	const v = args.__instanceId;
	return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Who could take this job by its lane and tool, before the routing stamps. */
function laneKinds(lane: Lane, tool: string, args: Args): Set<RunnerKind> {
	const kinds = new Set<RunnerKind>();
	// The relay offered it to the user's tab (index-route.ts, vision-tab-route.ts,
	// vision-fallback.ts); `__tabOnly` and `__tabFallback` always come with it.
	const offeredToTab = args.__browserIndex === true || args.__tabOnly === true;
	// Sent by name to the person's own machine, a light one included (lib/fleet/own-machine-index.ts).
	const ownMachineIndex = isOwnMachineJob(tool, args);
	// Held for the person's own cloud machine (lib/fleet/own-cloud.ts holdForOwnCloud): a light one
	// transcribes its owner's files, makes built-in voices and runs their clip ideas and social copy in
	// its page (scheduler.ts ownLightTakesTranscript, keyedPageLanguageJob). The database's copy of this
	// table (mcp_job_runner_kinds_for) does not list these: box pages claim by the stamps today.
	const heldForOwnCloud = typeof args[OWN_CLOUD_WAIT_ARG] === "number";
	// Queued by a HighLevel workflow for its agency's or location's own machine, or for this site's in a
	// paid run, a CPU Space included (scheduler.ts): it transcribes, makes built-in voices, writes and
	// translates there. Not in the database's copy either.
	const forWorkflowMachine = hasWorkflowMachineArg(args);
	switch (lane) {
		case "transcribe":
			kinds.add("salad_transcribe");
			// A full editor's Whisper tabs, after the transcribe machine's head start.
			kinds.add("box_chrome");
			if (heldForOwnCloud || forWorkflowMachine) kinds.add("box_chrome_light");
			kinds.add("tab");
			break;
		case "vision_llm":
			// No Comfy box: its only scan lists no vision tool (pending-scan.ts
			// COMFY_PENDING_TOOLS), so the scheduler's cloreVisionFallback never
			// sees one there.
			kinds.add("salad_vision");
			if (editorVisionCapable({ tool, args })) {
				kinds.add("box_chrome");
				if (ownMachineIndex) kinds.add("box_chrome_light");
				if (offeredToTab) kinds.add("tab");
			}
			break;
		case "vision_index":
			// Sentence windows and their search are CLIP on a box and in Chrome
			// alike; a box without the CLIP files is left out by the liveness
			// check (lib/fleet/lane-liveness.ts).
			kinds.add("salad_vision");
			kinds.add("box_chrome");
			if (ownMachineIndex) kinds.add("box_chrome_light");
			if (offeredToTab) kinds.add("tab");
			break;
		case "speakers":
			// The vision image holds the voice models; a tab loads the same two
			// when the relay offers it the job (lib/mcp/index-route.ts), and an
			// editor box's Chrome does as the vision backup.
			kinds.add("salad_vision");
			kinds.add("box_chrome");
			if (ownMachineIndex) kinds.add("box_chrome_light");
			if (offeredToTab) kinds.add("tab");
			break;
		case "compare":
			// The Comfy scan's sidecar and the owner's own GPU machine; the vision
			// image is reached only through its control URL, never the queue.
			kinds.add("clore_comfy");
			kinds.add("own_gpu");
			kinds.add("box_chrome");
			if (ownMachineIndex) kinds.add("box_chrome_light");
			if (offeredToTab) kinds.add("tab");
			break;
		case "comfy":
			kinds.add("clore_comfy");
			// The owner's own GPU machine leaves Trellis to Clore.
			if (!isMeshGenerateTool(tool)) kinds.add("own_gpu");
			// An unresolved picture is the tab's too; every other graph throws in Chrome.
			if (tool === "editor_generate_image" && imageProvider(args) !== "comfy") kinds.add("tab");
			break;
		case "blender":
			// The Comfy image's Blender, and a person's own Docker Space built with it (stage 4 of
			// studio-space-blender.md): only a user-owned box that reports comfy_set_cuboid takes it
			// (scheduler.ts, machineTakesLane), never the shared light editors.
			kinds.add("clore_comfy");
			kinds.add("box_chrome_light");
			break;
		case "language":
			// A workflow's is its machine's loop's (lib/fleet/machine-translate.ts); any other the tab's alone, as
			// in the lanes migration's translate arm.
			if (tool === TRANSLATE_TOOL) {
				if (forWorkflowMachine) kinds.add("box_chrome").add("box_chrome_light");
				else kinds.add("tab");
				break;
			}
			kinds.add("box_chrome");
			if ((heldForOwnCloud || forWorkflowMachine) && (tool === "clip_generate_ideas" || tool === "generate_social_meta")) kinds.add("box_chrome_light");
			// The tab has no director_ask handler; the editor box answers it.
			if (tool !== DIRECTOR_ASK_TOOL) kinds.add("tab");
			break;
		case "render":
		case "editor":
			// A Chrome animation is off the editor scan (the Comfy box holds
			// editor_animate_image), so only the tab draws it.
			if (isEditorScanTool(tool)) {
				kinds.add("box_chrome");
				// No portrait or voice clone on the 0.6B tier. It has
				// Whisper (every editor tier bakes it), so the captions stay.
				if (!isFullEditorOnlyTool(tool, args) || ((forWorkflowMachine || heldForOwnCloud) && isCardlessVoiceJob(tool, args))) kinds.add("box_chrome_light");
			}
			// A held studio job handed to the person's own machine's page (lib/fleet/own-machine-studio.ts).
			if (isOwnMachineStudioJob(tool, args)) {
				kinds.add("box_chrome");
				kinds.add("box_chrome_light");
			}
			kinds.add("tab");
			break;
		case "server":
			break;
	}
	return kinds;
}

function imageProvider(args: Args): string {
	return String(args.provider ?? "")
		.trim()
		.toLowerCase();
}

/**
 * The runner kinds that may claim this job, in RUNNER_KINDS order. Empty for
 * work nobody claims (the `server` lane) or that its stamps rule out for
 * everyone. The SQL twin is public.mcp_job_runner_kinds_for in the newest
 * migration that defines it;
 * the two agree for every tool and stamp (a PGlite run over 4,312 pairs), and
 * both say who claims in v1 today. The routing stamps:
 *
 * - `__tabOnly`: the user's tab or nothing (the pending route shows it to no box).
 * - `__workerOnly`, or a box pin (`__instanceId`): never a tab, in any lane.
 *   isRunnableHere takes a pinned row only on the box it names
 *   (packages/actioneditor-editor/services/mcp-relay-client.ts:1110-1117), and a
 *   user's tab is no box.
 * - `__comfyJob` (the pending route persists it on every row it hands a
 *   machine's loop, app/api/worker/pending/route.ts:971-990) and
 *   `__sidecarJob`: no page claims it (mcp-relay-client.ts:969, :984), except
 *   that the editor box's page may still take a `__sidecarJob` vision job
 *   stamped for it (`__editorVision`, checked at claim time). So a stamped
 *   transcript, render or edit keeps only the transcribe machine: the tab, a
 *   box's Chrome and the light editor all run those lanes in a page
 *   (pageClaims). A stamped language job keeps only the 9B editor box, whose
 *   controller runs it (scheduler.ts pushComfy,
 *   workers/ai-image-video/src/controller.mjs:515-528).
 * - `__deviceId` / `__sessionId` (lib/mcp/editor-session.ts isPinnedToRealm)
 *   change no kind, as the lanes migration's runner_kinds column keeps them.
 *   The realm is a claim-time rule: a machine (not a page) skips an
 *   interactive realm-pinned job, while a `__background` one (other than a
 *   text tool) keeps today's path (app/api/worker/pending/route.ts, the claim
 *   RPC's `p_page` check), and the page that holds the realm claims it.
 * - `__editorVision` changes no kind: a replica may still take the job, and
 *   only the stamped box's page claims it on the Chrome side.
 *
 * A tool no lane names is `editor` work for the tab alone (isEditorScanTool
 * leaves it to no box), as mcp_job_runner_kinds_for has it.
 */
export function runnerKindsFor(tool: string | null | undefined, args?: Args | null): RunnerKind[] {
	const lane = laneForTool(tool, args);
	if (!lane || typeof tool !== "string") return [];
	const a = args ?? {};
	const kinds = laneKinds(lane, tool, a);
	if (a.__tabOnly === true) {
		for (const kind of kinds) if (kind !== "tab") kinds.delete(kind);
	}
	if (a.__workerOnly === true || pinnedInstanceId(a)) kinds.delete("tab");
	if (a.__comfyJob === true || a.__sidecarJob === true) {
		for (const kind of kinds) {
			if (!pageClaims(kind, lane)) continue;
			const stampedVision =
				a.__comfyJob !== true &&
				EDITOR_VISION_LANES.has(lane) &&
				(kind === "box_chrome" || (kind === "box_chrome_light" && isOwnMachineJob(tool, a)));
			if (!stampedVision) kinds.delete(kind);
		}
	}
	return RUNNER_KINDS.filter((kind) => kinds.has(kind));
}

// ─── Machines ───────────────────────────────────────────────────────────────

/** The machine fields the lane model reads. A MachineView fits. */
export type RunnerMachine = Pick<MachineView, "instanceId" | "provider" | "imageTag"> &
	Partial<
		Pick<
			MachineView,
			"imageFamily" | "llmTier" | "features" | "enabled" | "status" | "gpuMode" | "llmOnly"
		>
	>;

/** The runner kind a polling machine claims as, from its family and tag (as pendingScansForMachine reads them). */
export function runnerKindForMachine(machine: RunnerMachine): RunnerKind | null {
	// The always-"seen now" placeholder row is not a box.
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

/** Every lane a runner of this kind can serve at all, in LANES order. */
const KIND_LANES: Readonly<Record<RunnerKind, readonly Lane[]>> = {
	salad_transcribe: ["transcribe"],
	salad_vision: ["vision_llm", "vision_index", "speakers"],
	clore_comfy: ["compare", "comfy", "blender"],
	own_gpu: ["compare", "comfy"],
	box_chrome: ["transcribe", "vision_llm", "vision_index", "speakers", "compare", "language", "render", "editor"],
	box_chrome_light: ["blender", "render", "editor"],
	tab: ["transcribe", "vision_llm", "vision_index", "speakers", "compare", "comfy", "language", "render", "editor"],
};

function passes(machine: RunnerMachine, feature: MachineFeature): boolean {
	return featurePasses({ features: machine.features ?? {} }, feature);
}

/** What this machine reports rules a lane in or out (the scheduler's feature checks). */
function machineTakesLane(kind: RunnerKind, lane: Lane, machine: RunnerMachine): boolean {
	switch (kind) {
		case "salad_vision":
			// These weights land after boot; a replica takes the work once it reports them.
			if (lane === "speakers") return passes(machine, "speakers");
			if (lane === "vision_index") return passes(machine, "vision_index");
			return passes(machine, "llm_qwen38_vision");
		case "clore_comfy":
			// Each graph's weights are checked per job.
			return true;
		case "box_chrome": {
			if (lane === "transcribe") return passes(machine, "stt_whisper");
			if (lane === "language") return passes(machine, "llm_qwen9b");
			const modelReady = browserEditorModelReady({ features: machine.features ?? {} });
			if (EDITOR_VISION_LANES.has(lane)) {
				// editor-vision-fallback.ts editorChromeSees.
				return (
					modelReady &&
					passes(machine, "webgpu_adapter") &&
					machine.gpuMode !== "llm" &&
					machine.gpuMode !== "comfy"
				);
			}
			return modelReady;
		}
		case "box_chrome_light":
			// Blender: a person's own Space that reports it (the scheduler also checks it is user-owned).
			if (lane === "blender") return passes(machine, "comfy_set_cuboid");
			return browserEditorModelReady({ features: machine.features ?? {} });
		case "own_gpu":
			// The owner's scenes and compares (lib/fleet/own-gpu.ts), checked per job.
			return lane === "comfy" || lane === "compare";
		default:
			return true;
	}
}

/**
 * The lanes a runner claims from, in LANES order. Without a machine, every
 * lane its kind can serve. With one: nothing for a machine of another kind,
 * a cordoned one, or one that is not ready or degraded (the scheduler gives
 * those nothing new); only `language` for a language-only box (scheduler
 * languageOnly); and each lane only while the machine reports what it needs.
 * Who it serves (a dedicated box's owner) is the claim's `p_user_id`, not a lane.
 */
export function lanesForRunner(kind: RunnerKind, machine?: RunnerMachine | null): Lane[] {
	const lanes = KIND_LANES[kind];
	if (!machine || kind === "tab") return [...lanes];
	if (runnerKindForMachine(machine) !== kind) return [];
	if (machine.enabled === false) return [];
	if (machine.status != null && machine.status !== "ready" && machine.status !== "degraded") return [];
	const languageOnly = machine.gpuMode === "llm" || machine.llmOnly === true;
	return lanes.filter((lane) => (!languageOnly || lane === "language") && machineTakesLane(kind, lane, machine));
}

// ─── Grace ──────────────────────────────────────────────────────────────────

/** A box sees a job this long after a tab could have claimed it (lib/fleet/quiet.ts tabsTurnIsOver). */
export const BOX_GRACE_MS = 15_000;

/** A job the relay offered to the user's tab (`__browserIndex`) reaches a box after this. */
export const TAB_OFFER_GRACE_MS = 45_000;

/** The transcribe machine goes first; a full editor's Chrome takes a transcript after this (scheduler.ts EDITOR_TRANSCRIBE_GRACE_MS). */
export const BOX_CHROME_TRANSCRIBE_GRACE_MS = 45_000;

/**
 * How old a job must be before this kind of runner may claim it (the claim
 * RPC's `p_min_age_ms`). A tab never waits. A box waits out the tab's turn:
 * 15 s, 45 s for a job offered to the tab (`__browserIndex`), none for work
 * only a box runs (`__workerOnly`, `__comfyJob`, `__sidecarJob`, the sidecar
 * lanes). An editor's Chrome waits 45 s more on transcription and vision, so
 * the transcribe machine and the vision replicas go first; the scheduler
 * drops the transcription wait while no transcribe machine is ready, which
 * is the claim path's call.
 */
export function graceMsFor(kind: RunnerKind, lane: Lane, args?: Args | null): number {
	if (kind === "tab") return 0;
	const a = args ?? {};
	const boxFirst =
		a.__workerOnly === true || a.__comfyJob === true || a.__sidecarJob === true || SIDECAR_LANES.has(lane);
	const route = a.__browserIndex === true ? TAB_OFFER_GRACE_MS : boxFirst ? 0 : BOX_GRACE_MS;
	if (kind === "box_chrome" && lane === "transcribe") return Math.max(route, BOX_CHROME_TRANSCRIBE_GRACE_MS);
	if (kind === "box_chrome" && EDITOR_VISION_LANES.has(lane)) return Math.max(route, EDITOR_VISION_GRACE_MS);
	return route;
}

// ─── Priority ───────────────────────────────────────────────────────────────

/** The arg the app stamps at enqueue and the lanes trigger reads. */
export const PRIORITY_ARG = "__priority";

/** Owner decisions 2026-11-07 (routing design §8.2). Higher claims first. */
export const TEAM_PRIORITY = 80;
export const AI_GENERATION_PRIORITY = 50;
export const PAID_PRIORITY = 30;
export const TRIAL_PRIORITY = 30;
export const BACKGROUND_PRIORITY = 20;
/** No paid plan and no trial credit marked on the job. */
export const DEFAULT_PRIORITY = 30;

/** What a plan is read from: merged grants (Entitlements fits) or the product ids a user holds. */
export type PlanForPriority = Pick<PlanGrants, "features"> | readonly string[] | null | undefined;

function grantsPriority(features: readonly Feature[]): number | null {
	// Only Team grants team_share; Action Editor and Team grant comfy (a lifetime license has cloud only).
	if (features.includes("team_share")) return TEAM_PRIORITY;
	if (features.includes("comfy")) return AI_GENERATION_PRIORITY;
	if (features.includes("cloud_compute")) return PAID_PRIORITY;
	return null;
}

/**
 * The plan's class, or null when it pays for no cloud work (Free, or the
 * catalog add-on alone). Several products: the highest.
 */
export function planPriority(plan: PlanForPriority): number | null {
	if (!plan) return null;
	if ("features" in plan) return grantsPriority(plan.features);
	let best: number | null = null;
	for (const productId of plan) {
		const grants = grantsForProduct(productId);
		const p = grants ? grantsPriority(grants.features) : null;
		if (p != null && (best == null || p > best)) best = p;
	}
	return best;
}

function backgroundWork(args: Args): boolean {
	return args.__background === true || args.__platform === true;
}

/** The highest priority a row can have, and the lowest. */
export const MAX_PRIORITY = TEAM_PRIORITY;
export const MIN_PRIORITY = 0;

/** The base a small `__priority` stamp bumps: 20 for background or platform work, 30 otherwise. */
function priorityBase(args: Args): number {
	return backgroundWork(args) ? BACKGROUND_PRIORITY : DEFAULT_PRIORITY;
}

/**
 * How urgent a job is (§8.2): background backlog work 20
 * whatever the plan (less a legacy bump such as the crons' -1, never more);
 * otherwise Team 80, a plan with AI generation (Action Editor) 50, any other paid plan 30,
 * a free-trial job 30, anything else 30. Without a plan this is the
 * trigger's view of the args alone (priorityFromArgs).
 */
export function priorityFor(args: Args | null | undefined, plan?: PlanForPriority): number {
	const a = args ?? {};
	if (backgroundWork(a)) return priorityFromArgs(a);
	const byPlan = planPriority(plan);
	if (byPlan != null) return byPlan;
	return priorityFromArgs(a);
}

/**
 * The `__priority` number to stamp in a job's args at enqueue so that the
 * lanes trigger (priorityFromArgs) reads back priorityFor(args, plan): the
 * class itself when it is 20 or more, otherwise the bump on the row's base
 * (a background row at 19 stamps -1, as the crons do today).
 */
export function priorityArgFor(args: Args | null | undefined, plan?: PlanForPriority): number {
	const a = args ?? {};
	const priority = priorityFor(a, plan);
	return priority >= BACKGROUND_PRIORITY ? priority : priority - priorityBase(a);
}

/**
 * The priority a row gets from its args alone: the lanes trigger's twin
 * (mcp_job_priority_for in the newest migration that defines it). The base is
 * 20 for `__background` or `__platform` work, 30 otherwise. A finite numeric
 * `__priority` is rounded, then:
 * - on background or platform work, a stamp under 20 is a bump on the base
 *   that can only lower it (min(20, 20 + min(stamp, 0)): the crons' -1 gives
 *   19, so they run after other background work), and a stamp of 20 or more
 *   gives 20: background never rises above 20 whatever is stamped;
 * - on other work, a stamp of 20 or more is the class itself, at most 80 (Team
 *   80, AI Image and Video 50, paid and trial 30), and a smaller one is a bump
 *   on 30 (an automatic generate_run's 0 stays 30).
 * The result is kept within 0-80. Anything but a finite number is ignored.
 * Rounding is half away from zero, as Postgres rounds.
 */
export function priorityFromArgs(args: Args | null | undefined): number {
	const a = args ?? {};
	const base = priorityBase(a);
	const raw = a[PRIORITY_ARG];
	if (typeof raw !== "number" || !Number.isFinite(raw)) return base;
	// Half away from zero, as Postgres rounds a numeric (Math.round(-1.5) is -1, round(-1.5) is -2).
	const stamp = Math.sign(raw) * Math.round(Math.abs(raw));
	let priority: number;
	if (backgroundWork(a)) {
		priority =
			stamp >= BACKGROUND_PRIORITY ? BACKGROUND_PRIORITY : Math.min(BACKGROUND_PRIORITY, base + Math.min(stamp, 0));
	} else {
		priority = stamp >= BACKGROUND_PRIORITY ? Math.min(stamp, MAX_PRIORITY) : base + stamp;
	}
	return Math.max(MIN_PRIORITY, Math.min(MAX_PRIORITY, priority));
}

// ─── Pins and the other columns ─────────────────────────────────────────────

export interface JobPin {
	instanceId: string;
	kind: "hard" | "soft";
	/** When a soft pin lapses (epoch ms). Null for a hard pin, or a soft one whose clock is unreadable. */
	untilMs: number | null;
}

/**
 * The job's box pin. `__instanceId` only, as the scheduler and isRunnableHere
 * read it. Soft only for a box sidecar (retry-pin.ts softPinTool) that is not
 * hard by intent (isHardPin) while JOB_SOFT_PIN_MS is on; it lapses that long
 * after the job was created or requeued. Every other pin is hard.
 */
export function pinFor(
	tool: string | null | undefined,
	args: Args | null | undefined,
	createdAt: number,
	env?: SoftPinEnv,
): JobPin | null {
	const a = args ?? {};
	const instanceId = pinnedInstanceId(a);
	if (!instanceId || typeof tool !== "string") return null;
	const ms = softPinMs(env);
	if (!softPinTool(tool) || isHardPin(a) || ms <= 0) return { instanceId, kind: "hard", untilMs: null };
	const since = pinnedSinceMs(a, createdAt);
	return { instanceId, kind: "soft", untilMs: Number.isFinite(since) ? since + ms : null };
}

/** Any runner that can take the job may now, although it is pinned elsewhere. */
export function pinLapsed(pin: JobPin | null | undefined, now: number): boolean {
	return pin?.kind === "soft" && pin.untilMs != null && Number.isFinite(now) && now >= pin.untilMs;
}

/** What the lanes trigger writes for one row (T7's columns), computed in TypeScript. */
export interface LaneColumns {
	lane: Lane | null;
	runnerKinds: RunnerKind[];
	priority: number;
	pinInstanceId: string | null;
	pinKind: JobPin["kind"] | null;
	pinUntilMs: number | null;
	parentJobId: string | null;
	batchId: string | null;
	waitOnJobId: string | null;
	requeuedAtMs: number | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidArg(v: unknown): string | null {
	return typeof v === "string" && UUID.test(v) ? v : null;
}

/**
 * Every column the lanes trigger fills for a row with this tool and these
 * args. `__parentJobId` and `__visionWait` count only as job ids: anything
 * else is no reference (the SQL must not cast it to uuid and fail the insert).
 * `__adoptFrom`, `resume`, `__retried` and `__retryJobId` fill no column.
 */
export function laneColumnsFor(
	tool: string | null | undefined,
	args: Args | null | undefined,
	opts: { createdAt?: number; env?: SoftPinEnv } = {},
): LaneColumns {
	const a = args ?? {};
	const pin = pinFor(tool, a, opts.createdAt ?? Number.NaN, opts.env);
	const requeued = Number(a.__requeuedAt);
	return {
		lane: laneForTool(tool, a),
		runnerKinds: runnerKindsFor(tool, a),
		priority: priorityFromArgs(a),
		pinInstanceId: pin?.instanceId ?? null,
		pinKind: pin?.kind ?? null,
		pinUntilMs: pin?.untilMs ?? null,
		parentJobId: uuidArg(a.__parentJobId),
		batchId: typeof a.__batchId === "string" && a.__batchId !== "" ? a.__batchId : null,
		waitOnJobId: uuidArg(a.__visionWait),
		requeuedAtMs: a.__requeuedAt != null && Number.isFinite(requeued) && requeued > 0 ? requeued : null,
	};
}
