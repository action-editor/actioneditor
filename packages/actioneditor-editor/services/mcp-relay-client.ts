"use client";

/**
 * mcp-relay-client.ts — Browser side of the MCP relay bus.
 *
 * When a remote MCP client calls a browser-runtime tool, the server enqueues an
 * mcp_jobs row and waits. This singleton, mounted once per experience session,
 * drains those jobs: it polls for them, claims each pending job, runs the matching handler locally
 * (local LLM, WebCodecs render), streams progress, and posts the result back.
 *
 * This is the same execution surface the in-app AI chat uses — "the browser IS
 * a session" — so remote MCP and local chat run identical browser tools.
 */

import { NothingToRenderError } from "@/lib/bulk-generate/empty-run";
import { workflowJobWithoutKey } from "@/lib/llm/own-keys/job-key";
import { withJobKeyRoute } from "@/lib/browser-ai/own-key-route";
import { withRelayJob } from "./relay-job-context";
// A HighLevel workflow job's save stamp rides on this page's uploads while its handler runs (lib/storage/workflow-save.ts).
import { withJobSave } from "@/lib/storage/workflow-save-context";
import { acquireKeepAlive, primeKeepAlive } from "@/lib/util/browser-keepalive";
import { getDeviceId } from "@/lib/clip/claim";
import { isOwnCloudInstanceId } from "@/lib/fleet/own-cloud-hosts";
import { isOwnMachineStudioJob, studioJobRunsBeside } from "@/lib/fleet/own-machine-studio";
import { canAfford, getEnforceMode } from "@/lib/browser-ai/model-manager";
import { familiesForTool } from "@/lib/browser-ai/model-sizes";
import { getPressure } from "@/lib/browser-ai/pressure-monitor";
import {
	busyTabHoldsJob,
	mobileCannotRun,
	toolDemand,
} from "@/lib/mcp/device-capability-routing";
import {
	type BreakerClass,
	type BreakerState,
	isBreakerClass,
	parseBreakerState,
	recordFailure,
	recordSuccess,
} from "@/lib/mcp/device-circuit-breaker";
import { EDITOR_SESSION_WINDOW_MS } from "@/lib/mcp/editor-session-lifecycle";
import { hasWorkflowMachineArg, machineInWorkflowTarget, WORKFLOW_MACHINE_ARG } from "@/lib/fleet/workflow-stamp";
import { isLlmLongJobTool } from "@/lib/mcp/llm-job-tools";
import { isMcpJobCancelled, MCP_JOB_CANCELLED } from "@/lib/mcp/job-cancelled";
import { isTranscribeJobTool } from "@/lib/mcp/transcribe-job-tools";
import { isMobileBrowser } from "@/lib/device/mobile";
import { getPersistentDeviceId } from "@/lib/device/persistent-id";
import { type BackgroundTimer, startBackgroundTimer } from "@/lib/util/background-timer";
import {
	canRunSessionJobHere,
	heldEditorSession,
	heldEditorSessionId,
	heldEditorSessionIds,
	isParkingSession,
	isSessionOnlyRealm,
	jobSessionId,
	onSessionLetGo,
	setActiveJobSession,
} from "./editor-session-realm";
import { getEditorHost } from "@/packages/editor-host";
import {
	heldSessionSaved,
	renderWouldReplaceHeldSession,
	renderWouldReplaceOpenEditor,
	visibleEditorOpen,
} from "@/lib/mcp/visible-editor";
import { autoSaveManager } from "./auto-save";
import {
	publishMcpJobNudge,
	SESSION_REALM_POLL_MS,
	subscribeMcpJobNudges,
} from "./editor-session-nudge";
import {
	getMcpAvailability,
	subscribeMcpAvailability,
} from "./mcp-relay-availability";
import {
	columnsAllowJob,
	finishAgainMs,
	type JobLease,
	leaseRef,
	leaseRenewIntervalMs,
	type PageClaimV2,
	parseJobLease,
	parsePageClaimV2,
	relayJobsUrl,
	renewVerdict,
	siteDidNotAnswer,
	withLeaseFence,
} from "./mcp-relay-lease";
import { ownUndoSteps } from "./undo-step";

export type McpProgress = (p: {
	phase?: string;
	message?: string;
	progress?: number;
	chunksDone?: number;
	chunksTotal?: number;
}) => void;

/**
 * `signal` aborts when the job is cancelled: the X on its row in the job list
 * (the server marks the row and this tab learns of it on its next progress
 * write or cancel poll, within CANCEL_WATCH_INTERVAL_MS), or the X on the
 * "On this computer" list, which aborts at once. A handler that takes it
 * stops its work; one that ignores it runs to the end and its result is
 * dropped by the server.
 */
export type McpRelayHandler = (
	args: Record<string, unknown>,
	onProgress: McpProgress,
	signal?: AbortSignal,
) => Promise<unknown>;

const handlers = new Map<string, McpRelayHandler>();

// ─── Relay activity (for UI) ──────────────────────────────────────────────────
// The relay is a singleton service, not React. Track how many browser-runtime
// jobs are actively running so the Generate UI can warn "keep this tab open"
// while a remote MCP render is in progress (critical on mobile, where locking
// the screen / switching apps suspends the render).

let activeJobCount = 0;
const activityListeners = new Set<(count: number) => void>();

function setActiveJobCount(n: number): void {
	activeJobCount = Math.max(0, n);
	for (const l of activityListeners) l(activeJobCount);
}

/**
 * A job this page runs for its machine's controller (app/(embeds)/worker/worker-bridge.ts runJob),
 * counted like one the relay claimed, so the machine does not close, reload or update itself under it.
 */
export async function withActiveRelayJob<T>(run: () => Promise<T>): Promise<T> {
	setActiveJobCount(activeJobCount + 1);
	try {
		return await run();
	} finally {
		setActiveJobCount(activeJobCount - 1);
	}
}

/** Current number of relay jobs running locally in this tab. */
export function getMcpRelayActiveCount(): number {
	return activeJobCount;
}

/** Subscribe to relay activity changes. Returns an unsubscribe fn. */
export function subscribeMcpRelayActivity(
	listener: (count: number) => void,
): () => void {
	activityListeners.add(listener);
	return () => {
		activityListeners.delete(listener);
	};
}

// ─── Current job + pending count (for the global status bar) ──────────────────
// Jobs run one at a time (drain is serial; a job beside it is not shown here),
// so a single "current job" snapshot is enough to drive a live progress
// indicator. `pendingCount` reflects how many
// jobs are waiting (informative when the user is Busy — "N tasks waiting").

export interface McpCurrentJob {
	tool: string;
	phase?: string;
	message?: string;
	progress?: number;
}

let currentJob: McpCurrentJob | null = null;
const currentJobListeners = new Set<(j: McpCurrentJob | null) => void>();

function setCurrentJob(job: McpCurrentJob | null): void {
	currentJob = job;
	for (const l of currentJobListeners) l(currentJob);
}

/** The relay job currently running in this tab (null when idle). */
export function getMcpCurrentJob(): McpCurrentJob | null {
	return currentJob;
}

/** Subscribe to current-job changes. Returns an unsubscribe fn. */
export function subscribeMcpCurrentJob(
	listener: (j: McpCurrentJob | null) => void,
): () => void {
	currentJobListeners.add(listener);
	return () => {
		currentJobListeners.delete(listener);
	};
}

let pendingCount = 0;
const pendingListeners = new Set<(n: number) => void>();

function setPendingCount(n: number): void {
	const next = Math.max(0, n);
	if (next === pendingCount) return;
	pendingCount = next;
	for (const l of pendingListeners) l(pendingCount);
}

/** Number of jobs waiting to run (from the last drain fetch). */
export function getMcpPendingCount(): number {
	return pendingCount;
}

/** Subscribe to pending-count changes. Returns an unsubscribe fn. */
export function subscribeMcpPending(listener: (n: number) => void): () => void {
	pendingListeners.add(listener);
	return () => {
		pendingListeners.delete(listener);
	};
}

let defaultsPromise: Promise<void> | null = null;
/** The default handler bundle is registered here (isRunnableHere reads it). */
let defaultHandlersLoaded = false;

/**
 * The default handlers, for the tools that have none yet. They can load after a
 * panel registered its own, and Generate's clip_generate_ideas also puts the
 * ideas in the plan.
 */
function registerDefaultHandlers(map: Record<string, McpRelayHandler>): void {
	registerMcpRelayHandlers(ownUndoSteps(Object.entries(map).filter(([name]) => !handlers.has(name))));
	defaultHandlersLoaded = true;
}

/** Load the editor and account handlers once, so an in-app edit can run in this tab. */
export function ensureDefaultMcpRelayHandlers(): Promise<void> {
	if (!defaultsPromise) {
		defaultsPromise = import("./mcp-relay-handlers")
			.then(({ defaultMcpRelayHandlers }) => registerDefaultHandlers(defaultMcpRelayHandlers))
			.catch((err) => {
				defaultsPromise = null;
				throw err;
			});
	}
	return defaultsPromise;
}

/** Register a handler for a browser-runtime tool (e.g. the Generate section). */
export function registerMcpRelayHandler(
	name: string,
	fn: McpRelayHandler,
): void {
	handlers.set(name, fn);
}

export function registerMcpRelayHandlers(
	map: Record<string, McpRelayHandler>,
): void {
	for (const [name, fn] of Object.entries(map)) handlers.set(name, fn);
}

/**
 * Take a handler out again: a desktop plugin's tool, when its plugin stops
 * (services/plugins/handlers-ai.ts). With `fn`, only when that is still the
 * handler in place.
 */
export function unregisterMcpRelayHandler(name: string, fn?: McpRelayHandler): void {
	if (fn && handlers.get(name) !== fn) return;
	handlers.delete(name);
}

/**
 * Look up a registered browser-tool handler. Used by the in-app AI chat to run
 * browser-runtime tools locally (no relay round-trip) through the same handler
 * the remote MCP relay uses. Lazily loads the default handlers on first miss.
 */
export function getMcpRelayHandler(name: string): McpRelayHandler | undefined {
	const found = handlers.get(name);
	if (found) return found;
	void ensureDefaultMcpRelayHandlers();
	return handlers.get(name);
}

// How often a page asks for work. The server holds a job meant for a tab
// for 15 s before a machine may take it (lib/mcp/job-lanes.ts
// BOX_GRACE_MS) and gives a page 15 s to pick up a save before a render
// (lib/mcp/save-first.ts SAVE_FIRST_CLAIM_MS), so the poll stays inside those.
// A drain also runs on start.
const POLL_INTERVAL_MS = 10_000;
// While jobs are arriving (an agent driving the editor sends one call after
// another) the page asks this often, for ACTIVE_WINDOW_MS after the last one.
const ACTIVE_POLL_MS = 3_000;
const ACTIVE_WINDOW_MS = 120_000;
// A box session page parks after a quiet minute.
const BOX_SESSION_POLL_MS = 10_000;

// Minimum spacing between progress PATCH writes for a running job. Fine-grained
// sub-step updates are coalesced to this cadence (latest wins) so a long render
// still heartbeats often enough for the server relay without a write storm.
const PROGRESS_MIN_INTERVAL_MS = 2_000;

let started = false;
let draining = false;
let pollTimer: BackgroundTimer | null = null;
let idlePollMs = POLL_INTERVAL_MS;
/** When a poll last returned a job, and the ids it returned. */
let lastJobSeenAt = 0;
let knownJobIds = new Set<string>();
/** Set on the realm that tells the others about new jobs (the top window); null on a realm that only listens. */
let relayUserId: string | null = null;
let availabilityUnsub: (() => void) | null = null;
/**
 * Pipeline whose Generate section is currently mounted in this tab. Used to
 * auto-switch before claiming a job that targets a different pipeline so a
 * full-editor tab can run any of the user's pipelines (cross-experience).
 */
let relayPipelineId: string | null = null;
type McpPipelineSwitchHandler = (
	pipelineId: string,
) => boolean | Promise<boolean>;
let pipelineSwitchHandler: McpPipelineSwitchHandler | null = null;
let nudgeUnsub: (() => void) | null = null;

/** Record which pipeline's Generate planner is mounted (or null when none). */
export function setMcpRelayPipelineId(pipelineId: string | null): void {
	relayPipelineId = pipelineId;
	if (typeof window !== "undefined") {
		(
			window as unknown as { __relayPipelineId?: string | null }
		).__relayPipelineId = pipelineId;
	}
}

export function getMcpRelayPipelineId(): string | null {
	return relayPipelineId;
}

/** Part of this page did not load outside a job: when it is a chunk a publish took away, the page stops claiming. */
export function noteLoadFailure(err: unknown): void {
	if (isStaleBundleError(err)) markBundleStale(err);
}

/**
 * EditorInterface registers this so the relay can select the job's pipeline
 * (and open its Generate tab) before claiming — experience tab must not block.
 */
export function setMcpPipelineSwitchHandler(
	handler: McpPipelineSwitchHandler | null,
): void {
	pipelineSwitchHandler = handler;
}

async function requestMcpPipelineSwitch(pipelineId: string): Promise<boolean> {
	if (!pipelineSwitchHandler) return false;
	try {
		return !!(await pipelineSwitchHandler(pipelineId));
	} catch (err) {
		console.warn("[mcp-relay] pipeline switch failed:", err);
		return false;
	}
}

/** Ensure this tab's Generate planner matches the job's pipelineId. */
async function ensurePipelineForJob(job: PendingJob): Promise<boolean> {
	const jobPipeline = jobPipelineId(job);
	if (!jobPipeline) return true;
	if (relayPipelineId === jobPipeline) return true;

	const switched = await requestMcpPipelineSwitch(jobPipeline);
	if (!switched) return false;

	const deadline = Date.now() + 8_000;
	while (Date.now() < deadline) {
		if (relayPipelineId === jobPipeline) return true;
		await new Promise((r) => setTimeout(r, 50));
	}
	return relayPipelineId === jobPipeline;
}

function jobPipelineId(job: PendingJob): string {
	return typeof job.args?.pipelineId === "string" ? job.args.pipelineId.trim() : "";
}

/** Pipelines that did not open here lately, and when: their jobs do not hold up the others of a machine. */
const pipelineNotOpened = new Map<string, number>();
const PIPELINE_AGAIN_MS = 60_000;

/**
 * A pipeline's own render, on a machine's main page: the page opens that pipeline where it stands
 * (app/(embeds)/worker/worker-planner-host.tsx) and takes the job. Until 2026-12-27 it turned the
 * job down until the machine had loaded the page again for that pipeline, which waits for whatever
 * the page is doing: a video run sat out a whole transcription.
 */
function opensPipelineHere(job: PendingJob): boolean {
	if (!isSaladWorker() || pipelineSwitchHandler === null || !runsInPlanner(job.tool)) return false;
	const pipelineId = jobPipelineId(job);
	return !!pipelineId && !(Date.now() - (pipelineNotOpened.get(pipelineId) ?? 0) < PIPELINE_AGAIN_MS);
}

/** Have a machine's main page hold this pipeline's planner. Asked before every run: a job such as template_author sets the page's pipeline without opening it. */
async function openPlanner(pipelineId: string): Promise<boolean> {
	const opened = await requestMcpPipelineSwitch(pipelineId);
	if (opened) setMcpRelayPipelineId(pipelineId);
	else pipelineNotOpened.set(pipelineId, Date.now());
	return opened;
}

/**
 * Open a pipeline's Generate tab in this editor and wait until its Generate
 * section has mounted, for work started in the page itself (the Claude
 * artifact's tab-open Auto schedule) rather than claimed from the server.
 */
export async function openPipelineGenerateTab(pipelineId: string): Promise<boolean> {
	if (relayPipelineId === pipelineId) return true;
	const switched = await requestMcpPipelineSwitch(pipelineId);
	if (!switched) return false;
	const deadline = Date.now() + 8_000;
	while (Date.now() < deadline) {
		if (relayPipelineId === pipelineId) return true;
		await new Promise((r) => setTimeout(r, 50));
	}
	return relayPipelineId === pipelineId;
}

// ─── Stale bundle (tab left open across a deploy) ─────────────────────────────
/**
 * A tab holds the chunk manifest of the deploy it loaded. After a new deploy the
 * old chunks stop being served, so every lazily-imported handler in the tab
 * throws `Failed to load chunk …` — and because this tab keeps claiming jobs, an
 * agent sees each of its tool calls fail in turn against a tab that can no longer
 * run any of them. (That is what made `ai_preview_voice` and
 * `ai_create_cloned_voice` look broken while the same calls worked on the
 * worker.)
 *
 * Two halves: stop claiming, so the server can place the work somewhere that
 * works, and reload once so this tab becomes useful again.
 */
let staleBundle = false;

const STALE_BUNDLE_PATTERNS = [
	/failed to load chunk/i,
	/chunkloaderror/i,
	/loading chunk \d+ failed/i,
	/error loading dynamically imported module/i,
	/failed to fetch dynamically imported module/i,
];

function isStaleBundleError(err: unknown): boolean {
	const message =
		err instanceof Error
			? `${err.name}: ${err.message}`
			: typeof err === "string"
				? err
				: "";
	return !!message && STALE_BUNDLE_PATTERNS.some((re) => re.test(message));
}

/** True once this tab's code is known to be out of date. Exported for the UI. */
export function isMcpRelayBundleStale(): boolean {
	return staleBundle;
}

/**
 * The reload is one-shot per tab: if the new deploy *also* fails to load a chunk
 * the cause is not staleness, and reloading on every failure would trap the user
 * in a refresh loop.
 */
const RELOAD_ONCE_KEY = "mcp-relay-stale-bundle-reloaded";

/** Reload as soon as the jobs still running in this tab finish. */
function reloadWhenIdle(): void {
	if (activeJobCount === 0) {
		reloadOnce();
		return;
	}
	const stop = subscribeMcpRelayActivity((count) => {
		if (count > 0) return;
		stop();
		reloadOnce();
	});
}

function reloadOnce(): void {
	try {
		if (window.sessionStorage.getItem(RELOAD_ONCE_KEY)) return;
		window.sessionStorage.setItem(RELOAD_ONCE_KEY, String(Date.now()));
	} catch {
		// Private mode / storage disabled: skip the reload rather than risk a loop.
		return;
	}
	window.location.reload();
}

function markBundleStale(err: unknown): void {
	if (staleBundle) return;
	staleBundle = true;
	console.warn(
		"[mcp-relay] This tab's code is out of date (a chunk it needs is no longer served), " +
			"so it has stopped claiming MCP jobs. Reload the page to run them here again.",
		err,
	);
	if (typeof window === "undefined") return;

	// Also stop *looking* available. The server dispatches to a browser whenever
	// any presence row is live, so a stale tab that merely declined to claim would
	// leave the job pending until the idle watchdog errored it — slower than the
	// chunk error it replaced. Dropping presence sends the next call down the
	// no-browser-session path, which queues it on the worker.
	void fetch("/api/presence", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			action: "disconnect",
			deviceId: getPersistentDeviceId(),
		}),
	}).catch(() => {});
	void fetch("/api/presence", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			action: "disconnect",
			deviceId: getDeviceId(),
		}),
	}).catch(() => {});

	// Say so on the window as well. On the headless worker this page is the only
	// thing that knows its own code is broken: the container supervising it sees
	// a page that still answers pings and a pool slot that never frees, and has
	// no other way to tell "wedged" from "idle".
	(
		window as unknown as { __mcpRelayBundleStale?: number }
	).__mcpRelayBundleStale = Date.now();

	// An MCP editor session lives in this tab's memory, and a reload would take
	// unsaved authoring with it. The session is already stuck — but losing it
	// silently is worse than leaving the tab up with a warning, so let the person
	// (or a save) decide.
	//
	// There is nobody to decide on the headless worker, and nothing there to
	// lose: its session belongs to whichever call is already failing. Waiting for
	// a human is what turned one bad chunk into a container that heartbeated
	// happily for ten minutes while every job queued behind it stayed pending.
	const ownsEditorSession = (() => {
		if (isSaladWorker()) return false;
		const claimedAt = (window as unknown as { __mcpEditorOwnsStore?: number })
			.__mcpEditorOwnsStore;
		// Same window as the server's legacy device pin. A registry session is not
		// bounded by it — this only decides whether a stale bundle may reload out
		// from under an editor the agent still holds.
		return (
			typeof claimedAt === "number" &&
			Date.now() - claimedAt < EDITOR_SESSION_WINDOW_MS
		);
	})();
	if (ownsEditorSession) return;

	// Deferring used to mean never: a chunk error raised while a job was in
	// flight skipped the reload, and nothing looked again once that job ended.
	reloadWhenIdle();
}

/**
 * Watch for chunk failures anywhere in the tab, not only inside a relay handler.
 * The first one is usually a lazily-loaded panel or the handler bundle itself,
 * and it tells us the tab is stale before an agent's call has to discover it.
 */
function watchForStaleBundle(): void {
	if (typeof window === "undefined") return;
	window.addEventListener("error", (event) => {
		if (isStaleBundleError(event.error ?? event.message)) {
			markBundleStale(event.error ?? event.message);
		}
	});
	window.addEventListener("unhandledrejection", (event) => {
		if (isStaleBundleError(event.reason)) markBundleStale(event.reason);
	});
}

/**
 * What PATCH /api/mcp/jobs answers: `cancelled` when the row was cancelled
 * under this tab; for a renew, the row's `state` and the new `leaseUntil`.
 */
type PatchJobReply = {
	ok?: boolean;
	written?: boolean;
	cancelled?: boolean;
	state?: string;
	leaseUntil?: string | null;
};

/**
 * The leases this page holds, by job (a v2 claim, lib/mcp/page-claim-v2.ts).
 * Every write to a held row carries its lease, and `onLost` stops the work
 * when a renew says the row is no longer this page's.
 */
type HeldLease = { lease: JobLease; onLost: () => void };
const heldLeases = new Map<string, HeldLease>();

/** The abort reason when the row went to another holder, finished or vanished under this page. */
const LEASE_LOST = "This page no longer holds the job";

/** One write to a job's row. `status` is 0 when no answer came. */
async function sendPatch(jobId: string, body: Record<string, unknown>): Promise<{ status: number; reply: PatchJobReply | null }> {
	try {
		const res = await fetch("/api/mcp/jobs", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({ jobId, ...withLeaseFence(body, heldLeases.get(jobId)?.lease) }),
		});
		return { status: res.status, reply: (await res.json().catch(() => null)) as PatchJobReply | null };
	} catch {
		return { status: 0, reply: null };
	}
}

/** A write that may be lost: another progress line or renew follows it. */
async function patchJob(jobId: string, body: Record<string, unknown>): Promise<PatchJobReply | null> {
	return (await sendPatch(jobId, body)).reply;
}

/**
 * The write that ends a job, sent again while the site does not answer. Lost, the work was done for nothing and the job
 * runs again or fails. One that landed without its answer finds the row already over, and changes nothing.
 */
async function finishJob(jobId: string, body: Record<string, unknown>, tookMs: number): Promise<void> {
	for (const wait of [...finishAgainMs(tookMs), null]) {
		const { status } = await sendPatch(jobId, body);
		if (wait === null || !siteDidNotAnswer(status)) return;
		await new Promise((resolve) => setTimeout(resolve, wait));
	}
}

/** How often a running job asks whether its row was cancelled, when nothing else tells it sooner. */
export const CANCEL_WATCH_INTERVAL_MS = 5_000;

/** True once the row is error "Cancelled by caller" (lib/mcp/job-cancel.ts). */
async function jobRowCancelled(jobId: string): Promise<boolean> {
	try {
		const res = await fetch(`/api/mcp/jobs/${encodeURIComponent(jobId)}`, { credentials: "include" });
		if (!res.ok) return false;
		const data = (await res.json().catch(() => null)) as { status?: string; error?: string | null } | null;
		return data?.status === "error" && isMcpJobCancelled(data.error);
	} catch {
		return false;
	}
}

/**
 * Keep mcp_jobs.updated_at moving while inference blocks the main thread
 * (Whisper WASM/WebGPU, or Qwen SVG completion). A dedicated Worker PATCHes an
 * elapsed-seconds suffix every 12s (same cadence as withSynthHeartbeat); a
 * main-thread interval is the fallback when Worker construction is blocked.
 */
/** Decode / list steps that can block Chrome without a progress PATCH. */
const EDITOR_DECODE_HEARTBEAT_TOOLS = new Set([
	"editor_add_svg",
	"editor_add_captions",
	"editor_add_sound",
	"editor_add_object3d",
]);

/**
 * Rooms, bakes and product models held for this tab (studio-space-blender.md 3c,
 * lib/object/mesh-route.ts) wait on the person, such as unlocking their keys, and
 * on the Studio Space's queue.
 */
const HELD_STUDIO_HEARTBEAT_TOOLS = new Set(["studio_set_room", "studio_object_bake", "studio_product_mesh"]);

function needsOffThreadHeartbeat(tool: string): boolean {
	return (
		isTranscribeJobTool(tool) ||
		isLlmLongJobTool(tool) ||
		EDITOR_DECODE_HEARTBEAT_TOOLS.has(tool) ||
		HELD_STUDIO_HEARTBEAT_TOOLS.has(tool)
	);
}

function defaultHeartbeatProgress(tool: string): Parameters<McpProgress>[0] {
	if (isLlmLongJobTool(tool)) {
		return { phase: "generating", message: "Drawing…", progress: 10 };
	}
	if (tool === "editor_add_captions") {
		return { phase: "captions", message: "Adding captions…", progress: 20 };
	}
	if (tool === "editor_add_sound") {
		return { phase: "sound", message: "Loading sounds…", progress: 20 };
	}
	if (tool === "editor_add_object3d") {
		return { phase: "object3d", message: "Adding 3D object…", progress: 20 };
	}
	if (HELD_STUDIO_HEARTBEAT_TOOLS.has(tool)) {
		return { phase: "starting", message: "Starting on your Hugging Face…", progress: 5 };
	}
	if (tool === "editor_add_svg") {
		return { phase: "decode", message: "Adding SVG…", progress: 20 };
	}
	if (isTranscribeJobTool(tool)) {
		return {
			phase: "transcribing",
			message: "Local Browser · Transcribing",
			progress: 20,
		};
	}
	return { phase: "running", message: "Working in the browser tab…", progress: 20 };
}

/**
 * When a light tool (an edit, a list) sends its first heartbeat. Such a call
 * finishes in a moment and writes nothing; in a background tab Chrome runs the
 * page's own timers about once a minute after five minutes hidden, and an edit
 * that waited on a few of them sent nothing for two minutes. The stall sweep
 * then failed it while it went on to finish, and the caller retried an edit
 * that had been made (a second copy of it on the timeline).
 */
export const LIGHT_JOB_HEARTBEAT_AFTER_MS = 20_000;

/**
 * Renew a held lease from this thread: a light tool (no Worker), a page
 * whose Worker would not start, or a Worker script cached from before
 * leases. The reply's state says cancelled or lost, as the row GET did.
 */
function renewOnThisThread(jobId: string, held: HeldLease, onCancelled: () => void): { stop: () => void } {
	const timer = setInterval(() => {
		void patchJob(jobId, { renew: leaseRef(held.lease) }).then((reply) => {
			const verdict = renewVerdict(reply);
			if (verdict === "cancelled") onCancelled();
			else if (verdict === "lost") held.onLost();
		});
	}, leaseRenewIntervalMs(held.lease));
	return { stop: () => clearInterval(timer) };
}

/** How long the Worker has to say it renews before this thread takes the renew over. */
const RENEW_ACK_MS = 5_000;

function startOffThreadHeartbeat(
	jobId: string,
	tool: string,
	onProgress: McpProgress,
	/** Called when the server says the row was cancelled; the job's signal aborts. */
	onCancelled: () => void,
	/** Poll for a cancel even when the tool needs no heartbeat (every gated tool). */
	watch: boolean,
): { onProgress: McpProgress; stop: () => void } {
	const heartbeat = needsOffThreadHeartbeat(tool);
	// A v2 claim's lease: renewed once a minute, and the renew reply replaces
	// the 5 s row GET as the cancel watch.
	const held = heldLeases.get(jobId) ?? null;
	// Every job gets the Worker's heartbeat; a light one only after
	// LIGHT_JOB_HEARTBEAT_AFTER_MS, so a quick edit writes nothing extra.
	if (typeof window === "undefined" || typeof Worker === "undefined") {
		const renew = held && typeof window !== "undefined" ? renewOnThisThread(jobId, held, onCancelled) : null;
		return { onProgress, stop: () => renew?.stop() };
	}
	const startedAt = Date.now();
	let latest: Parameters<McpProgress>[0] = defaultHeartbeatProgress(tool);
	let worker: Worker | null = null;
	let renewHere: { stop: () => void } | null = null;
	let renewAck: ReturnType<typeof setTimeout> | null = null;
	try {
		worker = new Worker(
			`${window.location.origin}/mcp/job-heartbeat-worker.js`,
		);
		worker.onmessage = (event: MessageEvent<{ event?: string }>) => {
			if (event.data?.event === "cancelled") onCancelled();
			else if (event.data?.event === "lost") held?.onLost();
			else if (event.data?.event === "renewing") {
				if (renewAck) clearTimeout(renewAck);
				renewAck = null;
				renewHere?.stop();
				renewHere = null;
			}
		};
		worker.postMessage({
			event: "start",
			jobId,
			interval: 12_000,
			firstAfter: heartbeat ? 0 : LIGHT_JOB_HEARTBEAT_AFTER_MS,
			watchInterval: heartbeat || watch ? CANCEL_WATCH_INTERVAL_MS : 0,
			progress: latest,
			...(held ? { renew: { ...leaseRef(held.lease), interval: leaseRenewIntervalMs(held.lease) } } : {}),
		});
		if (held) {
			renewAck = setTimeout(() => {
				renewAck = null;
				renewHere = renewOnThisThread(jobId, held, onCancelled);
			}, RENEW_ACK_MS);
		}
	} catch {
		worker = null;
	}
	if (worker === null && held) renewHere = renewOnThisThread(jobId, held, onCancelled);
	const watchFallback =
		worker === null && !held && (heartbeat || watch)
			? setInterval(() => {
					void jobRowCancelled(jobId).then((cancelled) => {
						if (cancelled) onCancelled();
					});
				}, CANCEL_WATCH_INTERVAL_MS)
			: null;
	const fallback =
		worker === null && heartbeat
			? setInterval(() => {
					const secs = Math.round((Date.now() - startedAt) / 1000);
					const message = (latest.message ?? "Working…").replace(
						/\s*\(\d+s elapsed\)\s*$/,
						"",
					);
					void patchJob(jobId, {
						progress: {
							phase: latest.phase ?? "running",
							message: `${message} (${secs}s elapsed)`,
							progress: latest.progress ?? 20,
							...(typeof latest.chunksDone === "number"
								? { chunksDone: latest.chunksDone }
								: {}),
							...(typeof latest.chunksTotal === "number"
								? { chunksTotal: latest.chunksTotal }
								: {}),
						},
					}).then((reply) => {
						if (reply?.cancelled) onCancelled();
					});
				}, 12_000)
			: null;
	return {
		onProgress: (p) => {
			latest = p;
			worker?.postMessage({ event: "progress", progress: p });
			onProgress(p);
		},
		stop: () => {
			if (fallback) clearInterval(fallback);
			if (watchFallback) clearInterval(watchFallback);
			if (renewAck) clearTimeout(renewAck);
			renewAck = null;
			renewHere?.stop();
			renewHere = null;
			if (worker) {
				worker.postMessage({ event: "stop" });
				worker.terminate();
			}
		},
	};
}

/**
 * Tell the job's caller while this page asks the person about a model
 * download (lib/browser-ai/download-consent.ts). The load waits for a click,
 * and the job's progress went on saying "Synthesizing narration…" for minutes:
 * the agent had no way to know someone had to answer in the tab. `report`
 * gets the progress line while the question is up, then null once answered.
 */
async function watchDownloadAsk(
	report: (progress: Parameters<McpProgress>[0] | null) => void,
): Promise<() => void> {
	try {
		const consent = await import("@/lib/browser-ai/download-consent");
		let shown: number | null = null;
		const check = () => {
			const ask = consent.currentDownloadAsk();
			if (ask && ask.id !== shown) {
				shown = ask.id;
				report(consent.downloadAskJobProgress(ask));
			} else if (!ask && shown !== null) {
				shown = null;
				report(null);
			}
		};
		check();
		return consent.subscribeDownloadAsks(check);
	} catch {
		return () => {};
	}
}

async function runJob(
	job: {
		id: string;
		tool: string;
		args: Record<string, unknown>;
	},
	/** `beside`: started by startBeside while the page's line goes on with its own jobs. */
	{ beside = false }: { beside?: boolean } = {},
): Promise<void> {
	// Atomically claim the job (pending → running).
	let claimed = false;
	let lease: JobLease | null = null;
	// The owner's own AI key for this job, as a pass (lib/llm/own-keys/job-key.ts), on a box page.
	let ownKey: unknown = null;
	try {
		const res = await fetch("/api/mcp/jobs", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({
				jobId: job.id,
				deviceId: getDeviceId(),
				// Lets the server refuse a cloud-only job to a user's own tab.
				worker: isSaladWorker(),
				instanceId:
					typeof window !== "undefined"
						? ((window as unknown as { __workerInstanceId?: string })
								.__workerInstanceId ?? undefined)
						: undefined,
				// What this realm holds, so the server can refuse a job pinned to a
				// different editor session even if this realm asked for it.
				sessionIds: heldEditorSessionIds(),
				// A hidden iframe must not be asked to render: it shares the user's
				// Chrome thread and refuses. Recording the surface sends the next
				// preview or export to the worker instead.
				...(isSessionOnlyRealm() ? { surface: "iframe" as const } : {}),
				// This relay holds a v2 lease (lib/mcp/page-claim-v2.ts). The server
				// claims through the RPC only when it has this page on v2.
				claimV2: true,
			}),
		});
		if (res.ok) {
			const data = (await res.json()) as { claimed?: boolean; lease?: unknown; ownKey?: unknown };
			claimed = !!data.claimed;
			lease = claimed ? parseJobLease(data.lease) : null;
			ownKey = claimed ? (data.ownKey ?? null) : null;
		}
	} catch {
		return;
	}
	if (!claimed) return; // Another tab took it.
	const claimedAt = Date.now();
	const finish = (body: Record<string, unknown>) => finishJob(job.id, body, Date.now() - claimedAt);

	// Keep the tab exempt from background throttling for the whole job: heavy
	// renders / LLM work otherwise stall (and the server marks the job stale)
	// when the tab isn't foregrounded. Released in `finally`.
	const releaseKeepAlive = acquireKeepAlive();
	noteEditorCall(job);
	setActiveJobCount(activeJobCount + 1);
	// The job shown and the session edits are checked against are the line's. A
	// job beside it has no session and changes no project.
	if (!beside) {
		setCurrentJob({ tool: job.tool });
		// Record which editor session this job belongs to before any handler runs:
		// mutations assert against it rather than trusting that the right realm
		// claimed the job. See editor-session-realm.ts.
		setActiveJobSession({ tool: job.tool, sessionId: jobSessionId(job.args) });
	}

	// Progress can fire very frequently (per reframe/render tick). Throttle the
	// PATCH writes — always keep the latest, emit at most once per interval, and
	// flush the final snapshot after the handler settles. Each write also serves
	// as the server relay's heartbeat, so we keep the cadence brisk (not too
	// sparse) while avoiding a write storm.
	let latestProgress: Parameters<McpProgress>[0] | null = null;
	let lastSentAt = 0;
	let flushTimer: ReturnType<typeof setTimeout> | null = null;

	// Cancel: the X on the job's row marks it error "Cancelled by caller" on the
	// server; this tab hears of it on a progress write, a heartbeat, or the
	// cancel poll, and aborts the handler's signal. The X on the "On this
	// computer" list aborts the gate's signal directly. Either way the handler
	// stops and the row is left cancelled (lib/mcp/job-cancel.ts).
	const cancel = new AbortController();
	let jobSignal: AbortSignal = cancel.signal;
	const onCancelled = () => {
		if (!cancel.signal.aborted) cancel.abort(new Error(MCP_JOB_CANCELLED));
	};
	// A v2 claim's lease. When a renew says the row is no longer this page's
	// (another holder took it, it finished or failed, it is gone), the work
	// stops and this page writes nothing more: the row is not its to write.
	let leaseLost = false;
	if (lease) {
		heldLeases.set(job.id, {
			lease,
			onLost: () => {
				leaseLost = true;
				if (!cancel.signal.aborted) cancel.abort(new Error(LEASE_LOST));
			},
		});
	}

	const flushProgress = () => {
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = null;
		}
		if (!latestProgress) return;
		lastSentAt = Date.now();
		const p = latestProgress;
		latestProgress = null;
		void patchJob(job.id, { progress: p }).then((reply) => {
			if (reply?.cancelled) onCancelled();
		});
	};

	const onProgress: McpProgress = (p) => {
		latestProgress = p;
		// Update the live UI snapshot immediately (unthrottled — local only); the
		// server PATCH below stays throttled to avoid a write storm.
		if (!beside) {
			setCurrentJob({
				tool: job.tool,
				phase: p.phase,
				message: p.message,
				progress: p.progress,
			});
		}
		const since = Date.now() - lastSentAt;
		if (since >= PROGRESS_MIN_INTERVAL_MS) {
			flushProgress();
		} else if (!flushTimer) {
			flushTimer = setTimeout(flushProgress, PROGRESS_MIN_INTERVAL_MS - since);
		}
	};
	// The gate import stays inside the try: a stale bundle fails it, and that
	// has to reach markBundleStale below rather than leave the row running.
	let heartbeat: { onProgress: McpProgress; stop: () => void } = { onProgress, stop: () => {} };
	// One spoken summary of what the job changed on the timeline,
	// said as the job ends.
	let remoteEditsDone: (() => void) | null = null;
	let stopAskWatch: () => void = () => {};

	try {
		const { runExclusive, toolWorkClass } = await import("@/lib/browser-ai/work-gate");
		// Sent on to the person's Hugging Face studio, a generation is nothing heavy here: it takes
		// no slot, so it neither waits for a model running in this browser nor holds one up.
		const sentOn = isOwnMachineStudioJob(job.tool, job.args);
		const workClass = sentOn ? null : toolWorkClass(job.tool, job.args);
		heartbeat = startOffThreadHeartbeat(job.id, job.tool, onProgress, onCancelled, workClass !== null || sentOn);
		const jobProgress = heartbeat.onProgress;
		let lastToolProgress: Parameters<McpProgress>[0] | null = null;
		let asking = false;
		// The handler reports through this, so a download question on screen
		// (watchDownloadAsk) is not overwritten by a progress line from behind it.
		const toolProgress: McpProgress = (p) => {
			lastToolProgress = p;
			if (!asking) jobProgress(p);
		};
		stopAskWatch = await watchDownloadAsk((ask) => {
			asking = ask != null;
			if (ask) jobProgress(ask);
			else if (lastToolProgress) jobProgress(lastToolProgress);
		});
		const handler = handlers.get(job.tool);
		if (!handler) {
			// Phrased so lib/mcp/retryable.ts classifies it as environmental: the
			// request is fine, this tab just has no planner mounted, and the server
			// re-dispatches it to the worker rather than handing the caller a dead end.
			throw new Error(
				`This browser session can't run "${job.tool}". Open the Generate section for this pipeline and try again — or wait, since the job is being re-dispatched to the cloud render worker (poll mcp_job_status for the retry job id).`,
			);
		}
		const args = { ...(job.args ?? {}) };
		if (!beside) remoteEditsDone = (await import("../editor/timeline/remote-edits")).watchRemoteEdits();
		const { prepareSessionJob } = await import("./editor-session-load");
		await prepareSessionJob({
			tool: job.tool,
			args,
			signal: cancel.signal,
		});
		// A picture or scene that finished since the session's last call is on its clip before this
		// one reads, renders or saves the project. Asks nothing when none is being made.
		if (jobSessionId(job.args) && job.tool !== "editor_begin" && job.tool !== "editor_open") {
			await (await import("./ai-recipe-jobs")).landFinishedAiRecipes();
		}
		// One heavy job at a time in this browser: a transcription and an LLM
		// generation no longer run on top of each other, and a render has the
		// machine to itself. Light tools (edits, lists) are not gated. The gate
		// lists the job under its row id so the account's job list can stop it.
		// A HighLevel workflow's job runs only through its key's pass; without one it fails here (W2).
		const keyless = workflowJobWithoutKey(args, ownKey);
		if (keyless) throw new Error(keyless);
		// A machine's page carries a stamped job's save stamp on every upload made while the job
		// runs, and holds a job that saves elsewhere until then (lib/storage/workflow-save-context.ts):
		// outside the work gate, so a held job keeps no slot another job's handler may need. A
		// person's own tab carries none: its one stamped job, a pulled file, passes its stamp to its
		// own upload (source_pull_url), and what the person uploads by hand meanwhile is theirs.
		const withSave = <T>(run: () => Promise<T>): Promise<T> => (workerInstanceId() ? withJobSave(args, run) : run());
		const result = await withSave(() =>
			workClass
				? runExclusive(
						workClass,
						{
							priority: jobPriority(job) > 0 ? "interactive" : "background",
							label: job.tool,
							jobId: job.id,
							signal: cancel.signal,
						},
						(signal) => {
							jobSignal = signal;
							return withRelayJob(job.id, () => withJobKeyRoute(ownKey, () => handler(args, toolProgress, signal)), job.tool);
						},
					)
				: withRelayJob(job.id, () => withJobKeyRoute(ownKey, () => handler(args, toolProgress, cancel.signal)), job.tool),
		);
		flushProgress();
		noteJobSuccess(job.tool);
		// Before the result, so the caller's next call is placed on what this
		// page is now: a session just saved takes a render of its own template.
		await flushPageState();
		await finish({ result: result ?? { ok: true }, status: "done" });
	} catch (err) {
		flushProgress();
		if (leaseLost) return;
		if (jobSignal.aborted || cancel.signal.aborted || isGateStop(err)) {
			// Stopped by a person, not a failure of this device. The row is
			// already cancelled when the X was on its row; this marks it when
			// the X was on the local list.
			await finish({ error: MCP_JOB_CANCELLED, status: "error" });
			return;
		}
		if (isStaleBundleError(err)) markBundleStale(err);
		noteJobFailure(job.tool, err);
		await finish({
			error: err instanceof Error ? err.message : String(err),
			status: "error",
		});
	} finally {
		remoteEditsDone?.();
		stopAskWatch();
		heartbeat.stop();
		heldLeases.delete(job.id);
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = null;
		}
		releaseKeepAlive();
		noteEditorCall(job);
		setActiveJobCount(activeJobCount - 1);
		if (!beside) {
			setCurrentJob(null);
			setActiveJobSession(null);
		}
	}
}

export type PendingJob = {
	id: string;
	tool: string;
	args: Record<string, unknown>;
	created_at?: string;
	queue_position?: number | null;
	/** The row's lane columns, listed when the server has this page on v2. */
	lane?: string | null;
	runner_kinds?: string[] | null;
	/** The list's `claimV2`: the runner kind and lanes the server takes this page for. */
	claim?: PageClaimV2 | null;
};

/** This page's box, when it is a box's Chrome page (set by worker-boot). */
function workerInstanceId(): string | null {
	if (typeof window === "undefined") return null;
	const id = (window as unknown as { __workerInstanceId?: string }).__workerInstanceId;
	return typeof id === "string" && id.trim() ? id.trim() : null;
}

/**
 * This user's pending jobs. The query says who is asking, so a server that
 * has this page on v2 lists each row's lane columns and its `claimV2`,
 * which every job then carries into isRunnableHere.
 */
async function fetchPendingJobs(): Promise<PendingJob[] | null> {
	const res = await fetch(relayJobsUrl({ worker: isSaladWorker(), instanceId: workerInstanceId() }), {
		credentials: "include",
	});
	if (!res.ok) return null;
	const body = (await res.json()) as { jobs?: PendingJob[]; claimV2?: unknown };
	const claim = parsePageClaimV2(body.claimV2);
	return (body.jobs ?? []).map((job) => (claim ? { ...job, claim } : job));
}

/** The work gate's rejection for a queued job dropped from the work list (lib/browser-ai/work-gate.ts). */
function isGateStop(err: unknown): boolean {
	return err instanceof Error && err.message === "Stopped";
}

/** Interactive-first rank: higher `args.__priority` runs before lower. */
function jobPriority(job: PendingJob): number {
	const p = job.args?.__priority;
	return typeof p === "number" && Number.isFinite(p) ? p : 0;
}

function comparePendingDrain(a: PendingJob, b: PendingJob): number {
	const ap = a.queue_position;
	const bp = b.queue_position;
	if (ap == null && bp != null) return 1;
	if (ap != null && bp == null) return -1;
	if (ap != null && bp != null && ap !== bp) return ap - bp;
	const byPriority = jobPriority(b) - jobPriority(a);
	if (byPriority !== 0) return byPriority;
	return (a.created_at ?? "").localeCompare(b.created_at ?? "");
}

/** True when this tab is the SaladCloud headless worker (set by worker-boot). */
function isSaladWorker(): boolean {
	return (
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker ===
			true
	);
}

/** Bulk generate handlers register only while Generate is mounted. */
const GENERATE_TAB_TOOLS = new Set([
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	"generate_social_meta",
]);

/** The ones among them that run in the pipeline's own planner. Social copy reads its pipeline by id. */
function runsInPlanner(tool: string): boolean {
	return GENERATE_TAB_TOOLS.has(tool) && tool !== "generate_social_meta";
}

/**
 * Jobs flagged `__workerOnly` (prefer-container policy, or a retry after a
 * browser-side failure) must run on the always-on worker — which has models
 * baked in and stays foregrounded. Real tabs skip them so they don't re-claim a
 * job that just failed on this device.
 *
 * The Salad worker skips a GENERATE_TAB_TOOLS job whose `pipelineId` doesn't match
 * the planner currently mounted on the page (`window.__workerPipelineId`), unless it
 * opens that pipeline itself first (`opensPipelineHere`) — otherwise a leftover
 * context rejects the job with "different pipeline".
 *
 * Real browser tabs do NOT skip on pipeline mismatch here — `drain` calls
 * `ensurePipelineForJob` first to switch the open editor to the job's pipeline
 * (full editor lists pipelines across experiences).
 */
// ─── This device's own circuit breaker ───────────────────────────────────────

const BREAKER_KEY = "ec_mcp_breaker";
let breaker: BreakerState | null = null;

function readBreaker(): BreakerState {
	if (breaker) return breaker;
	try {
		breaker = parseBreakerState(JSON.parse(sessionStorage.getItem(BREAKER_KEY) ?? "null"));
	} catch {
		breaker = {};
	}
	return breaker;
}

function writeBreaker(next: BreakerState): void {
	breaker = next;
	try {
		sessionStorage.setItem(BREAKER_KEY, JSON.stringify(next));
	} catch {
		/* best effort */
	}
}

/** A heavy job failed here for an environmental reason: count it. */
function noteJobFailure(tool: string, err: unknown): void {
	const demand = toolDemand(tool);
	if (!isBreakerClass(demand)) return;
	// A stale bundle is the deploy's fault, not the device's; markBundleStale
	// already stops this tab claiming anything.
	if (isStaleBundleError(err)) return;
	// Nothing was tried on this device: no liked clip, no rows, settings that could not be read.
	if (err instanceof NothingToRenderError) return;
	writeBreaker(recordFailure(readBreaker(), demand));
}

function noteJobSuccess(tool: string): void {
	const demand = toolDemand(tool);
	if (!isBreakerClass(demand)) return;
	const state = readBreaker();
	if (state[demand]) writeBreaker(recordSuccess(state, demand));
}

function breakerOpen(demand: BreakerClass): boolean {
	const entry = readBreaker()[demand];
	return !!entry && typeof entry.trippedAt === "number" && Date.now() - entry.trippedAt < 30 * 60_000;
}

/**
 * Can this tab take this tool right now? Light tools always. A heavy tool is
 * left for another device (or the worker) when this device has tripped its
 * breaker for the class, and, once the manager enforces, when the tab is at
 * critical memory pressure or its budget cannot hold the tool's models.
 * Observe mode changes nothing here beyond the breaker (lib/browser-ai).
 */
export function canRunToolHere(tool: string): boolean {
	const demand = toolDemand(tool);
	if (demand === "light") return true;
	if (breakerOpen(demand)) return false;
	if (getEnforceMode() === "observe") return true;
	if (getPressure() === "critical") return false;
	for (const family of familiesForTool(tool)) {
		if (!canAfford(family, null, "background").ok) return false;
	}
	return true;
}

/** The eight vision tools the editor box's Chrome answers (lib/fleet/editor-vision-fallback.ts). */
const EDITOR_VISION_TOOLS = new Set([
	"media_understand",
	"queue_qc_render",
	"editor_compare_media",
	"source_index_moments",
	"source_index_vision",
	"source_index_segments",
	"source_search_vision",
	"source_index_speakers",
]);

/** The box a vision job is stamped for: `__editorVision`, or one of the two older names. */
function editorVisionStampOf(args: Record<string, unknown> | undefined): string | null {
	for (const key of ["__editorVision", "__chromeIndex", "__chromeUnderstand"]) {
		const v = args?.[key];
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return null;
}

/**
 * Who may take a row by its routing stamps: every row on v1, and a row the
 * lanes trigger never filled on v2. The lane columns say the same (lib/mcp/
 * job-lanes.ts runnerKindsFor; test/mcp-relay-claim-v2.test.ts compares them).
 */
/** Card meaning vectors held for this page on the person's own machine (lib/fleet/own-machine-index.ts). */
function ownMachineCards(job: PendingJob): boolean {
	if (job.tool !== "source_embed_cards" || job.args?.__ownMachineIndex !== true || !isSaladWorker()) return false;
	const here = (window as unknown as { __workerInstanceId?: string }).__workerInstanceId;
	return typeof here === "string" && here !== "" && job.args?.__instanceId === here;
}

export function stampsAllowJob(job: PendingJob, editorVisionHere: boolean): boolean {
	// Layout QC and the compare are this tab's only when the relay offered
	// them (`__browserIndex`, lib/mcp/understand-route.ts); the box's copies
	// stay unclaimed here.
	if (
		(job.tool === "queue_qc_render" || job.tool === "editor_compare_media") &&
		job.args?.__browserIndex !== true &&
		!editorVisionHere
	) {
		return false;
	}
	// The vision index is this tab's only when the relay offered it
	// (lib/mcp/index-route.ts stamps `__browserIndex`); the box's copies stay
	// unclaimed here even on an older server that forgot the sidecar stamp.
	if (
		job.tool === "source_index_vision" &&
		job.args?.__browserIndex !== true &&
		!editorVisionHere
	) {
		return false;
	}
	// Who is talking: offered here (`__browserIndex`), or stamped for this
	// editor box's Chrome; the vision box's copies stay unclaimed here.
	if (job.tool === "source_index_speakers" && job.args?.__browserIndex !== true && !editorVisionHere) return false;
	// Card meaning vectors are made only in a person's own tab: taken when the
	// relay offered them here (`__browserIndex`); isRunnableHere keeps them off a box's page.
	if (job.tool === "source_embed_cards" && job.args?.__browserIndex !== true && !ownMachineCards(job)) return false;
	// Comfy-only tools throw in Chrome ("claimed by the ComfyUI controller").
	// Skip by tool name so a tab cannot claim them before __comfyJob is stamped.
	// An animation the relay resolved to `provider: "chrome"` is this tab's to
	// make (lib/mcp/image-provider-rule.ts). The relay sends every picture to
	// Comfy; one that still reaches a tab is answered with a clear refusal.
	// Handed to this page on the person's own machine to send to their Hugging Face studio
	// (lib/fleet/own-machine-studio.ts): the handler runs it there, never in this page's GPU.
	if (job.args?.__ownMachineStudio === true && job.args?.__runOn === "hf" && isSaladWorker()) return true;
	// No other interview is a page's: the Interview panel runs its own, and a box runs the rest.
	if (job.tool === "editor_interview") return false;
	if (
		job.tool === "editor_animate_scene" ||
		(job.tool === "editor_animate_image" &&
			String(job.args?.provider ?? "").toLowerCase() !== "chrome") ||
		job.tool === "editor_generate_mesh" ||
		job.tool === "editor_generate_product_mesh" ||
		job.tool === "editor_upscale_video" ||
		job.tool === "editor_compose_image" ||
		(job.tool === "editor_generate_image" &&
			String(job.args?.provider ?? "").toLowerCase() === "comfy")
	) {
		return false;
	}
	if (job.args?.__workerOnly && !isSaladWorker()) return false;
	return true;
}

/**
 * Clip ideas and social copy: a box's controller claims them and hands them to this page
 * (worker-bridge.ts runJob), outside gpuMode "llm", where the page answers them natively. The same
 * two as lib/fleet/features.ts isPageLanguageTool.
 */
export const BOX_LOOP_LANGUAGE_TOOLS: ReadonlySet<string> = new Set([
	"clip_generate_ideas",
	"generate_social_meta",
]);

/**
 * Presence's `sessionSaved`: this page holds an editor session saved as it
 * stands, so the server may send it a render of that session's own template
 * (lib/mcp/page-runner.ts), which isRunnableHere then checks again. False with
 * the editor on screen, which takes no such render whatever it holds.
 */
export function heldSessionSavedHere(): boolean {
	if (visibleEditorOpen()) return false;
	return heldSessionSaved(heldEditorSession(), () => autoSaveManager.hasUnsavedProjectChanges());
}

/**
 * Presence's `heldTemplateId`: the template of the editor session this page
 * holds (the editor on screen holds the one it shows), so a render of that
 * template has this page save it first (lib/mcp/save-first.ts).
 */
export function heldTemplateHere(): string | null {
	return heldEditorSession()?.templateId ?? null;
}

/**
 * Presence's `unsaved`: the editor session this page holds has edits not
 * saved (or autosave cannot tell), on screen or not, so a render that saves
 * its template first waits for this page (lib/mcp/save-first.ts). It hashes
 * the whole project, so presence reads it when it posts, not on its
 * page-state check every few seconds.
 */
export function heldUnsavedHere(): boolean {
	if (!heldEditorSession()?.templateId) return false;
	return autoSaveManager.hasUnsavedProjectChanges() !== false;
}

/**
 * Posts presence when the page's state changed (use-page-presence.ts sets
 * it). A job's result waits for it, up to PAGE_STATE_FLUSH_MS: the watcher
 * posts within seconds, and an agent's next call, a render straight after
 * editor_save_template, comes sooner.
 */
let pageStateFlusher: (() => Promise<void>) | null = null;
const PAGE_STATE_FLUSH_MS = 2_000;

export function setPageStateFlusher(flush: (() => Promise<void>) | null): void {
	pageStateFlusher = flush;
}

async function flushPageState(): Promise<void> {
	const flush = pageStateFlusher;
	if (!flush || !heldEditorSession()) return;
	await Promise.race([
		flush().catch(() => {}),
		new Promise<void>((resolve) => setTimeout(resolve, PAGE_STATE_FLUSH_MS)),
	]);
}

export function isRunnableHere(job: PendingJob): boolean {
	// Nothing is runnable in a tab whose chunks have gone. Claiming anyway would
	// fail the job here and hand the agent a chunk error, when the server can
	// place it on a surface that works. See markBundleStale.
	if (staleBundle) return false;
	// This realm is saving and parking that session. The park looks for a
	// waiting job just before it hibernates and stays up to claim it if there is
	// one (editor-session-idle.ts parkHeldSession).
	if (isParkingSession(jobSessionId(job.args))) return false;
	if (job.tool === "look_plan_ideas") return false;
	// Editor Chrome (including Clore) must not claim generate_* unless
	// BulkGenerateSection mounted a handler — claiming then throwing left
	// generate_run as a session-pinned error with no retryJobId. A machine's
	// main page mounts it before the claim (readyForJob).
	const opensPipeline = opensPipelineHere(job);
	if (GENERATE_TAB_TOOLS.has(job.tool) && !getMcpRelayHandler(job.tool) && !opensPipeline) {
		return false;
	}
	// The same for every tool once this tab's handlers have loaded: a job with
	// no handler here fails the moment runJob looks it up. A tab still on the
	// code from before a publish leaves a new tool's job for a tab that has it
	// rather than failing it.
	if (defaultHandlersLoaded && !handlers.has(job.tool) && !opensPipeline) return false;
	if (job.args?.__comfyJob === true) return false;
	// A vision job the server handed to this box's Chrome after nobody
	// claimed it in 45 s and no vision replica answers it idle
	// (lib/fleet/editor-vision-fallback.ts): a describe, a layout QC, a
	// compare, scene captions, the index, sentence windows or their search,
	// or who is talking.
	// A box page takes no other one: a vision replica, a GPU box, or the
	// user's own tab answers those. The two older stamp names are read for
	// one release.
	const editorVisionTool = EDITOR_VISION_TOOLS.has(job.tool);
	const editorVisionHere =
		editorVisionTool &&
		isSaladWorker() &&
		editorVisionStampOf(job.args) ===
			(window as unknown as { __workerInstanceId?: string }).__workerInstanceId;
	if (editorVisionTool && isSaladWorker() && !editorVisionHere) return false;
	if (job.args?.__sidecarJob === true && !editorVisionHere && !ownMachineCards(job)) return false;
	// Card meaning vectors are never made on a box of ours, in its Chrome either; only on the
	// person's own machine when sent there (lib/fleet/own-machine-index.ts).
	if (job.tool === "source_embed_cards" && isSaladWorker() && !ownMachineCards(job)) return false;
	// Who may take the row. On v2 its lane columns say it (the lanes
	// migration's trigger fills them from the tool and the stamps, and the
	// claim RPC reads the same columns); a row without them, or a page the
	// server keeps on v1, reads the stamps. The four checks above stay for
	// every row: on a box, the language lane's `box_chrome` is the box's
	// controller (a `__comfyJob` row), and only this page knows which box an
	// editor-vision stamp names.
	const byColumns = columnsAllowJob(job, job.claim);
	if (byColumns === false) return false;
	if (byColumns === null && !stampsAllowJob(job, editorVisionHere)) return false;
	// A render of a saved template loads it into this page's one project store
	// (lib/mcp/visible-editor.ts): not over the project a person has open in
	// the editor, nor over an editor session this page holds, unless it is that
	// session's own template and autosave's hash says nothing is unsaved.
	// Here rather than in stampsAllowJob, which v2 rows skip. The server leaves
	// such a job for another page (lib/mcp/page-runner.ts).
	if (renderWouldReplaceOpenEditor(job.tool, visibleEditorOpen(), isSaladWorker())) return false;
	if (
		renderWouldReplaceHeldSession(job.tool, heldEditorSession(), job.args?.templateId, () =>
			autoSaveManager.hasUnsavedProjectChanges(),
		)
	) {
		return false;
	}
	if (isSaladWorker()) {
		const gpuMode =
			typeof window !== "undefined"
				? ((window as unknown as { __workerGpuMode?: string })
						.__workerGpuMode ?? null)
				: null;
		if (gpuMode === "llm") {
			const llmNative = new Set([
				"generate_social_meta",
				"clip_generate_ideas",
				"editor_add_svg",
			]);
			const llmRelay =
				job.tool === "editor_begin" ||
				(job.tool.startsWith("editor_") &&
					job.tool !== "editor_generate_mesh" &&
					job.tool !== "editor_generate_product_mesh" &&
					job.tool !== "editor_animate_scene" &&
					job.tool !== "editor_animate_image" &&
					job.tool !== "editor_generate_image" &&
					job.tool !== "editor_compose_image" &&
					job.tool !== "editor_generate_portrait" &&
					job.tool !== "editor_upscale_video" &&
					job.tool !== "editor_compare_media");
			if (!llmNative.has(job.tool) && !llmRelay) return false;
		} else if (BOX_LOOP_LANGUAGE_TOOLS.has(job.tool)) {
			// The box's controller steps these through /api/worker/text-llm
			// (lib/fleet/qwen38-text-job.ts), which waits on a scene timeline,
			// keeps its answers and writes progress. A page signed in on the box
			// raced it and ran the tab handler instead: no timeline, no wait, and
			// the WebLLM copy of the model (QA 2026-11-09, jobs f18ba38e-11e8ec4d
			// on clore-8f0f90ca2c14). The controller claims them; the page does not.
			// Social copy too: the page of a person's CPU Space took one with no key first and
			// wrote it with the 0.6B it keeps loaded, and the 4B the job was sent there for was
			// never asked (2026-12-25, job 4bd98978).
			return false;
		} else if (
			(job.tool === "clip_generate_ideas" ||
				job.tool === "editor_add_svg") &&
			(window as unknown as { __llmWeightsPresent?: boolean })
				.__llmWeightsPresent === true
		) {
			// GGUF is on disk but llama does not own the card yet — claiming here
			// loads in-Chrome WebLLM/wllama and SVG jobs sit at 40% "Drawing…".
			return false;
		}
	}
	// This device's breaker, pressure and budget. A job pinned to this tab's own
	// editor session has nowhere else to run, so it is still taken here.
	if (
		!isSaladWorker() &&
		!job.args?.__deviceId &&
		!jobSessionId(job.args) &&
		!canRunToolHere(job.tool)
	) {
		return false;
	}
	// A phone (iOS webviews included) cannot hold Whisper or the Qwen LLM:
	// the webview is killed or reloaded mid-load, which looks like a stalled job.
	// Leave those for a desktop tab or the worker. A job pinned to this tab's own
	// editor session has nowhere else to run, so it is still taken here.
	if (
		!isSaladWorker() &&
		mobileCannotRun(job.tool) &&
		!job.args?.__deviceId &&
		!jobSessionId(job.args) &&
		isMobileBrowser()
	) {
		return false;
	}
	// An editor session is pinned to the device that claimed its first call: the
	// project it edits only exists in that tab's memory, so another tab claiming
	// this job would apply the edit to whatever project IT has open.
	// See lib/mcp/editor-session.ts.
	// The session pin is the durable one — a hibernated session has no device at
	// all. A realm holding another session must not take the job; an empty realm
	// may adopt a session start, and the primary realm may wake one into itself.
	const pinnedSession = jobSessionId(job.args);
	const pinned = job.args?.__deviceId;
	if (
		typeof pinned === "string" &&
		pinned &&
		pinned !== getDeviceId() &&
		// The device pin is a fast path stamped while the session's realm was
		// live. When that realm is gone, the realm now holding the session is the
		// only place the job can run; the server lets it claim once the pinned
		// device has no fresh presence.
		!(pinnedSession && heldEditorSessionId() === pinnedSession)
	) {
		return false;
	}
	if (pinnedSession && !canRunSessionJobHere(job.tool, pinnedSession)) {
		return false;
	}
	// A hidden session realm exists to serve one session and nothing else. It must
	// not take unpinned or general work — that belongs to the visible tab (or the
	// worker), which is where the user can see it happen.
	if (isSessionOnlyRealm()) {
		if (!pinnedSession) return false;
		// Nor renders, even its own: an encode in a hidden iframe runs on the same
		// renderer process and main thread as the tab the user is working in. The
		// server sends these to the worker's session page instead.
		if (toolDemand(job.tool) === "render" && !isSaladWorker()) return false;
	}
	const pinInstance = job.args?.__instanceId;
	if (typeof pinInstance === "string" && pinInstance.trim()) {
		const here =
			typeof window !== "undefined"
				? ((window as unknown as { __workerInstanceId?: string })
						.__workerInstanceId ?? null)
				: null;
		if (here !== pinInstance.trim()) return false;
	}
	// A HighLevel workflow's job is for its scope's own machine: the one its stamp names, or any
	// machine of the pool it names (a pool's job carries no pin). This page cannot check the
	// signature; POST /api/mcp/jobs does, and refuses every other page.
	if (hasWorkflowMachineArg(job.args)) {
		const stamp = job.args?.[WORKFLOW_MACHINE_ARG] as { instance?: unknown } | null;
		const target = typeof stamp?.instance === "string" ? stamp.instance : null;
		if (!machineInWorkflowTarget(workerInstanceId() ?? "", target)) return false;
	}
	// Only a job that runs in the pipeline's own planner needs that pipeline open here. Every other
	// job reads its pipeline by id: refused here, a new edit or a render for another pipeline than
	// the open one waited for a page nothing opened (13 minutes and more, 2026-12-26).
	if (isSaladWorker() && GENERATE_TAB_TOOLS.has(job.tool)) {
		const jobPipeline =
			typeof job.args?.pipelineId === "string" ? job.args.pipelineId : null;
		const mounted =
			typeof window !== "undefined"
				? ((window as unknown as { __workerPipelineId?: string | null })
						.__workerPipelineId ?? null)
				: null;
		if (jobPipeline && mounted && jobPipeline !== mounted && !opensPipeline) return false;
	}
	// Busy user tabs skip render jobs entirely (no claim, no heartbeat). The
	// progress PATCH would refresh updated_at and block worker redispatch.
	if (
		!isSaladWorker() &&
		getMcpAvailability() === "busy" &&
		!busyTabHoldsJob(job.tool)
	) {
		return false;
	}
	return true;
}

/**
 * While the user is Busy, don't claim/run interactive work — refresh those
 * jobs' `updated_at` so the idle watchdog doesn't error them out. Render jobs
 * are excluded: they must stay untouched so the worker can claim them.
 */
async function keepDeferredAlive(pending: PendingJob[]): Promise<void> {
	const held = pending.filter((job) => busyTabHoldsJob(job.tool));
	if (held.length === 0) return;
	await Promise.all(
		held.map((job) =>
			patchJob(job.id, {
				progress: {
					phase: "deferred",
					message:
						"Waiting — you're set to Busy. Switch to Available to run this.",
				},
			}),
		),
	);
}

/**
 * A poll's answer: while it carries jobs the page asks more often, and a job
 * not seen before is passed on to this browser's other realms, which ask
 * rarely. A woken session has to get an iframe now, not on the tab bar's 10 s
 * poll, or the edit times out before a realm exists.
 */
function noteJobsSeen(jobs: readonly PendingJob[]): void {
	const ids = new Set(jobs.map((j) => j.id));
	const fresh = jobs.some((j) => !knownJobIds.has(j.id));
	knownJobIds = ids;
	if (jobs.length === 0) return;
	lastJobSeenAt = Date.now();
	pollTimer?.setIntervalMs(Math.min(idlePollMs, ACTIVE_POLL_MS));
	if (!fresh || !relayUserId) return;
	publishMcpJobNudge(relayUserId);
	void import("../stores/editor-tabs-store").then(({ useEditorTabsStore }) => {
		void useEditorTabsStore.getState().refresh();
	});
}

/**
 * Two kinds of job run beside the line of a person's own cloud machine, one of each at a time:
 * `studio`, a job the page only sends on to their Hugging Face studio (lib/fleet/own-machine-studio.ts
 * studioJobRunsBeside; in the line a three-minute clip held up every render, and a slow job on the
 * machine's processor held up the clip), and `quick`, a question that takes a moment and uses no
 * project (a search behind a transcription waited the whole file out, 2026-12-26).
 */
type BesideKind = "studio" | "quick";
const BESIDE_KINDS: readonly BesideKind[] = ["studio", "quick"];
const QUICK_BESIDE_TOOLS: ReadonlySet<string> = new Set(["source_search_vision", "provider_browse"]);

function besideKind(job: PendingJob): BesideKind | null {
	if (!isSaladWorker() || isSessionOnlyRealm()) return null;
	if (studioJobRunsBeside(job.tool, job.args)) return "studio";
	return QUICK_BESIDE_TOOLS.has(job.tool) && isOwnCloudInstanceId(workerInstanceId()) ? "quick" : null;
}

function runsBeside(job: PendingJob): boolean {
	return besideKind(job) !== null;
}

/** The jobs running beside the line, by kind. */
const besideJobs = new Map<BesideKind, string>();
let lastBesideCheck = 0;

/** Starts the first job of each kind waiting to run beside the line, unless one of its kind is running. The line goes on. */
function startBeside(jobs: readonly PendingJob[]): void {
	for (const kind of BESIDE_KINDS) {
		if (besideJobs.has(kind)) continue;
		const next = jobs.filter((job) => besideKind(job) === kind && isRunnableHere(job)).sort(comparePendingDrain)[0];
		if (!next) continue;
		besideJobs.set(kind, next.id);
		void runJob(next, { beside: true })
			.catch(() => {})
			.finally(() => {
				besideJobs.delete(kind);
				// The next one starts on the next poll, whenever the line last looked.
				lastBesideCheck = 0;
			});
	}
}

/**
 * The poll, while the line is busy with a job: a person's own cloud machine still looks for a job
 * to start beside it. No other page is handed one, so no other page asks.
 */
async function lookBesideLine(): Promise<void> {
	if (besideJobs.size === BESIDE_KINDS.length || isSessionOnlyRealm() || !isOwnCloudInstanceId(workerInstanceId())) return;
	const now = Date.now();
	if (now - lastBesideCheck < WAITING_CHECK_MS) return;
	lastBesideCheck = now;
	try {
		const jobs = await fetchPendingJobs();
		if (!jobs) return;
		noteJobsSeen(jobs);
		startBeside(jobs);
	} catch {
		// The next poll asks again.
	}
}

/**
 * Before a claim: the job's pipeline is open in this page, where the job needs that. A tab switches
 * its editor to it, a machine's main page its hidden planner. False: the job is left alone for now.
 */
async function readyForJob(job: PendingJob): Promise<boolean> {
	if (isSaladWorker()) {
		const pipelineId = jobPipelineId(job);
		if (pipelineSwitchHandler === null || !runsInPlanner(job.tool) || !pipelineId) return true;
		// Counted as work, so the machine does not load the page again while the pipeline opens in it.
		if (opensPipelineHere(job) && (await withActiveRelayJob(() => openPlanner(pipelineId)))) return true;
	} else if (await ensurePipelineForJob(job)) return true;
	// A page with no editor rail to switch (the dashboard, a project
	// page) used to skip every job of another pipeline, editor_begin
	// included, while the server waited two minutes for it to claim.
	// Only Generate's tools need their pipeline's planner mounted; the
	// others take the pipeline from their args (rememberDestinationPipeline).
	if (pipelineSwitchHandler === null && !GENERATE_TAB_TOOLS.has(job.tool)) return true;
	console.warn(
		`[mcp-relay] Skipping job ${job.id}: could not activate pipeline ${String(job.args?.pipelineId ?? "")}`,
	);
	return false;
}

async function drain(): Promise<void> {
	if (draining) return lookBesideLine();
	draining = true;
	try {
		const jobs = await fetchPendingJobs();
		if (!jobs) return;
		noteJobsSeen(jobs);
		startBeside(jobs);
		// Drop worker-only jobs on real tabs; the worker context runs those.
		const pending = jobs.filter((job) => isRunnableHere(job) && !runsBeside(job));
		setPendingCount(pending.length);

		// Busy: defer interactive work only. Render jobs were already dropped
		// by isRunnableHere so the worker can claim them.
		if (getMcpAvailability() === "busy") {
			await keepDeferredAlive(pending);
			return;
		}

		// Interactive-first, then FIFO by enqueue time. Run sequentially so a
		// weak device isn't overwhelmed (and so "one event at a time" holds).
		const ordered = [...pending].sort(comparePendingDrain);
		for (const job of ordered) {
			// Stop as soon as the user flips to Busy mid-drain — the current job
			// (if any) finishes, but we don't start the next one.
			if (getMcpAvailability() === "busy") {
				await keepDeferredAlive(ordered.slice(ordered.indexOf(job)));
				break;
			}
			// The visible editor switches its Generate rail onto the job's pipeline
			// before claiming, so a save doesn't land on whatever pipeline was
			// open. A hidden realm has no rail. It was spawned for one session,
			// and that session's start job carries the pipeline. Gating the claim
			// on a switch that can never succeed skips the job, and the idle rule
			// then saves the blank default canvas. Claim first. editor_begin
			// builds the project from these args; the pipeline id is remembered
			// so the later save files on the right pipeline.
			const pinnedSession = jobSessionId(job.args);
			const realmHoldsJob =
				isSessionOnlyRealm() &&
				!!pinnedSession &&
				pinnedSession === heldEditorSessionId();
			if (realmHoldsJob) {
				const pipelineId =
					typeof job.args?.pipelineId === "string"
						? job.args.pipelineId.trim()
						: "";
				if (pipelineId) setMcpRelayPipelineId(pipelineId);
			} else if (!(await readyForJob(job))) {
				continue;
			}
			await runJob(job);
			setPendingCount(Math.max(0, getMcpPendingCount() - 1));
		}
	} catch {
		// Ignore — the next poll will retry.
	} finally {
		draining = false;
	}
}

/** One tick of the poll, for tests. */
export function _pollForTests(): Promise<void> {
	return drain();
}

/** How often a paused background job looks for work waiting behind it. */
const WAITING_CHECK_MS = 5_000;
let lastWaitingCheck = 0;
let runningWaiting = false;

/**
 * A machine's vision index calls this between stills, and its transcription
 * between stretches of the file. Heavy work of an edit's own page (a preview,
 * an export) has its turn first, as one heavy job runs at a time in a browser.
 * Then the jobs waiting for this page (a 9B ask, social copy) run, under the
 * long job's work slot, and it goes on; without this they waited it out.
 * Other transcriptions and indexes are as long, so they still wait their turn.
 * A render has one on a person's own machine, where nothing else could make it
 * meanwhile, one render each time so the long job moves on in between. So does
 * a pipeline's run, on any machine. A machine's Chrome only: in a person's own
 * tab a render takes over the project they have open.
 */
export async function runWaitingJobs(): Promise<number> {
	if (!isSaladWorker() || runningWaiting) return 0;
	const now = Date.now();
	if (now - lastWaitingCheck < WAITING_CHECK_MS) return 0;
	lastWaitingCheck = now;
	runningWaiting = true;
	try {
		const { giveWay, lendWork, toolWorkClass } = await import("@/lib/browser-ai/work-gate");
		await giveWay();
		const jobs = await fetchPendingJobs();
		if (!jobs) return 0;
		startBeside(jobs);
		const own = isOwnCloudInstanceId(workerInstanceId());
		const renders = (job: PendingJob) => runsInPlanner(job.tool) || toolWorkClass(job.tool, job.args) === "render";
		const waiting = jobs
			.filter((job) => {
				const cls = toolWorkClass(job.tool, job.args);
				return (cls !== "render" || own) && cls !== "stt" && cls !== "index" && isRunnableHere(job) && !runsBeside(job);
			})
			.sort(comparePendingDrain);
		if (!waiting.length) return 0;
		let ran = 0;
		let rendered = false;
		await lendWork(async () => {
			for (const job of waiting) {
				if (rendered && renders(job)) continue;
				if (!(await readyForJob(job))) continue;
				rendered ||= renders(job);
				await runJob(job);
				ran += 1;
			}
		});
		return ran;
	} catch {
		return 0;
	} finally {
		runningWaiting = false;
	}
}

/**
 * Start the relay for the signed-in user. Idempotent. Registers the default
 * browser-tool handlers and begins polling.
 */
/** Tell the server this realm took or let go of a session. A guest's editor has no rows. */
function postSessionHolder(body: Record<string, unknown>): void {
	if (!getEditorHost().sync.account) return;
	void fetch("/api/editor/sessions", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		keepalive: true,
		body: JSON.stringify({ ...body, deviceId: getDeviceId() }),
	}).catch(() => {});
}

/**
 * A session this realm let go of stops naming it as the holder, so another copy
 * may take its calls (editor-session-realm.ts onSessionLetGo). Registered once
 * per realm, whether or not its relay is running: a session frame stops its relay
 * before it releases. Fire and forget: a missed one ends when this realm's
 * presence goes stale.
 */
if (typeof window !== "undefined") {
	onSessionLetGo((sessionId) => postSessionHolder({ action: "release", sessionId }));
	// A page load runs no let-go: leaving the editor for the dashboard kept this
	// tab named on its session while the tab stayed online, so the session's
	// calls waited for a page that no longer had it. (Opening another template
	// is cleared by the server: releaseOtherSessionsOf.)
	window.addEventListener("pagehide", () => {
		const held = heldEditorSession();
		if (held) postSessionHolder({ action: "release", sessionId: held.sessionId });
	});
	// Back from the browser's back/forward cache with the session still loaded:
	// this page holds it again.
	window.addEventListener("pageshow", (event) => {
		if (!event.persisted || isSessionOnlyRealm()) return;
		const held = heldEditorSession();
		if (held?.templateId) postSessionHolder({ action: "open", templateId: held.templateId, surface: "tab" });
	});
}

export function startMcpRelay(userId: string): void {
	if (started || typeof window === "undefined" || !userId) return;
	started = true;

	// Arm the background-throttling keepalive so it can engage the instant a job
	// runs (the AudioContext is warmed on the user's next interaction).
	primeKeepAlive();
	watchForStaleBundle();

	// Lazy-load the default handlers so they don't bloat the initial bundle.
	void import("./mcp-relay-handlers").then(
		({ defaultMcpRelayHandlers }) => {
			registerDefaultHandlers(defaultMcpRelayHandlers);
			void drain();
		},
		(err) => {
			// The handler bundle itself is a chunk. Failing to load it means this tab
			// cannot run any browser tool, so say so rather than polling forever with
			// an empty handler map (which surfaced as "can't run <tool>").
			if (isStaleBundleError(err)) markBundleStale(err);
			else
				console.error("[mcp-relay] Failed to load browser tool handlers:", err);
		},
	);

	// A session realm asks rarely: the primary realm (the top window) asks
	// often and tells the others over a BroadcastChannel when it sees a new job.
	// A worker session page is a realm of its own, with a process to itself, and
	// the box's primary page does not reach it by BroadcastChannel, so it asks
	// often too.
	const boxSessionPage = isSessionOnlyRealm() && isSaladWorker();
	const listensOnly = !boxSessionPage && isSessionOnlyRealm();
	relayUserId = listensOnly ? null : userId;
	if (listensOnly) {
		nudgeUnsub = subscribeMcpJobNudges(userId, () => {
			void drain();
		});
	}

	// Resume immediately when the user flips back to Available.
	availabilityUnsub = subscribeMcpAvailability((v) => {
		if (v === "available") void drain();
	});

	// The poll is how this page hears of work (and it re-heartbeats deferred
	// interactive jobs while the user is Busy). Its ticks come from a worker,
	// so a tab in the background keeps the pace.
	idlePollMs = boxSessionPage ? BOX_SESSION_POLL_MS : listensOnly ? SESSION_REALM_POLL_MS : POLL_INTERVAL_MS;
	pollTimer = startBackgroundTimer(() => {
		if (resting) return;
		if (pollTimer && Date.now() - lastJobSeenAt > ACTIVE_WINDOW_MS) pollTimer.setIntervalMs(idlePollMs);
		void drain();
	}, idlePollMs);
}

/** A machine's page asks for no work while the site leaves its machine alone (lib/fleet/quiet.ts). */
let resting = false;

/** When an AI app's editor call last ran here. */
let lastEditorCallAt = 0;

/**
 * Notes an editor call that ran here. An edit that was never begun as a session is in this page's memory alone,
 * and for this long the site sends the next call to the page that took the last one, or refuses it when that page
 * is not online (lib/mcp/editor-session.ts resolveEditorSessionDevice). A HighLevel workflow's job is no part of one.
 */
function noteEditorCall(job: { tool: string; args: Record<string, unknown> }): void {
	if (job.tool.startsWith("editor") && !hasWorkflowMachineArg(job.args)) lastEditorCallAt = Date.now();
}

/**
 * Has this page rest, or go on and look for work at once. Returns whether it rests: a page with a job does not,
 * nor one that an AI app is editing in. Its machine's program says when (app/(embeds)/worker/worker-boot.tsx).
 */
export function setMcpRelayResting(on: boolean): boolean {
	const was = resting;
	resting = on && activeJobCount === 0 && Date.now() - lastEditorCallAt >= EDITOR_SESSION_WINDOW_MS;
	if (was && !resting) void drain();
	return resting;
}

export function stopMcpRelay(): void {
	resting = false;
	if (pollTimer) {
		pollTimer.stop();
		pollTimer = null;
	}
	relayUserId = null;
	knownJobIds = new Set();
	lastJobSeenAt = 0;
	if (nudgeUnsub) {
		nudgeUnsub();
		nudgeUnsub = null;
	}
	if (availabilityUnsub) {
		availabilityUnsub();
		availabilityUnsub = null;
	}
	started = false;
}
