/**
 * lib/mcp/relay.ts — Server side of the browser relay bus.
 *
 * Browser-runtime MCP tools can't run on the serverless MCP endpoint (they need
 * a local LLM / WebCodecs). `dispatchBrowserJob` therefore:
 *   1. verifies the user has a live browser session (device_sessions presence),
 *   2. inserts an mcp_jobs row (status 'pending'),
 *   3. leaves it for the browser's next poll for work (every few seconds:
 *      packages/actioneditor-editor/services/mcp-relay-client.ts),
 *   4. polls the row until it's terminal (done/error) or the dispatch times out,
 *      surfacing progress via `onProgress`.
 */

import { normalizeNudenetLevel } from "@/lib/vision/nudenet-policy";
import {
	editorReplicaUp,
	isBrowserEditorTool,
	isChromeImageGen,
	isChromePageTool,
	isFullEditor,
	isFullEditorOnlyTool,
	readyBrowserEditor,
} from "@/lib/fleet/browser-editor-replica";
import {
	extraRequiredMachineFeatures,
	featurePasses,
	fleetHasComfyFeature,
	isComfyTool,
	isQwen38TextTool,
	isSidecarTool,
	defaultSceneBackend,
	liveInterviewComfyBox,
	liveInterviewComfyBoxes,
	occupancyClassForTool,
	shouldStampComfyJob,
} from "@/lib/fleet/features";
import type { MachineView } from "@/lib/fleet/types";
import { ownersHeldToDedicated } from "@/lib/fleet/dedicated";
import { ownMachinesDown, ownMachineTakes, runnersWaitMessage } from "@/lib/fleet/own-gpu";
import { hasOwnCloud, holdForOwnCloud, wakeOwnCloudOf } from "@/lib/fleet/own-cloud";
import { isOwnCloudInstanceId, OWN_CLOUD_HOSTS, OWN_CLOUD_WAIT_ARG, ownCloudInstanceId } from "@/lib/fleet/own-cloud-hosts";
import { QC_QUICK_ARG } from "@/lib/render/qc";
import { isOwnMachineCardsJob, isOwnMachineJob, OWN_MACHINE_ASK_TOOLS, OWN_MACHINE_INDEX_ARG } from "@/lib/fleet/own-machine-index";
import { isOwnMachineLanguageJob, OWN_MACHINE_LANGUAGE_ARG } from "@/lib/fleet/own-machine-language";
import { isOwnMachineStudioJob, OWN_MACHINE_STUDIO_ARG, OWN_MACHINE_STUDIO_GEN_TOOLS, OWN_MACHINE_STUDIO_TOOLS, studioJobRunsBeside } from "@/lib/fleet/own-machine-studio";
import {
	liveOccupancyForUser,
	loadMachinesFor,
	loadOccupancy,
} from "@/lib/fleet/registry";
import { isSaladTranscribeTool } from "@/lib/fleet/transcribe-replica";
import {
	requestedInstanceId,
	resolveWorkerEnqueuePin,
} from "@/lib/fleet/worker-select";
import {
	assertComposePrompt,
	COMPOSE_LIGHTING_NEGATIVE,
	classifyComposePoseRisk,
	composeKeepsScene,
	composePoseDeferMessage,
	composePromptWithRefs,
	keepSceneComposeFields,
	parseComposeImageUrls,
	shouldDeferComposeForPose,
	shouldSkipComposeBodyLock,
} from "@/lib/image/compose";
import { readComposeImage } from "@/lib/image/compose-read";
import {
	type ImageShape,
	isChildRelatedPrompt,
	isChildRelatedScenePrompt,
	parseImageProvider,
	imageSizeForShape,
	styleIntoPrompt,
} from "@/lib/image/gen";
import { entitlementsEnforced, hasFeatureFor } from "@/lib/plan/entitlements-read";
import { routeAiLoadModel } from "@/lib/mcp/ai-load-plan";
import { accountProviderOf } from "@/lib/mcp/account-provider";
import { IMAGE_EDIT_IS_COMPOSE, providerRefusal, resolveImageProvider, wantsImageEdit } from "@/lib/mcp/image-provider-rule";
import { parseIndexPreference, routeIndexToBrowser, tabCanIndex } from "@/lib/mcp/index-route";
import { TAB_VISION_TOOLS, tabCanUnderstand } from "@/lib/mcp/understand-route";
import { editorVisionCapable, editorVisionLive, segmentBoxLive } from "@/lib/fleet/editor-vision-fallback";
import { isSegmentTool } from "@/lib/source/vision/segments";
import { isEmbedCardsTool } from "@/lib/text-embed/cards-job";
import { parseThreeWay, transcribeRoute } from "@/lib/mcp/where-work-runs";
import { machinePickOff, RUN_ON_ARG, RUN_ON_TAB_MISSING, tabPickMissing, withPickedContainer } from "@/lib/mcp/scheduled-run-on";
import { VOICE_TOOLS, withVoiceRow } from "@/lib/compute/device-rows";
import { parseLanguagePreference, routeLanguageToBrowser } from "@/lib/mcp/language-route";
import { trialAvailable } from "@/lib/plan/trial-credits";
import { isWorkflowPoolId, WORKFLOW_MACHINE_ARG, workflowMachineOf } from "@/lib/fleet/workflow-stamp";
import { ownKeyAnswersTool } from "@/lib/llm/own-keys/job-gate";
import { hasWorkflowKeyArg, WORKFLOW_WRITING_NEEDS_MACHINE } from "@/lib/llm/own-keys/job-tools";
import { desktopOnlyRefusal, isDesktopOnlyTool } from "@/lib/mcp/desktop-only";
import {
	ensureMeshDestinationAvatar,
	ensureMeshDestinationObject,
	parseMeshDestination,
} from "@/lib/object/mesh-destination";
import { EDITOR_REALM_PRESENCE_TOPIC } from "@/lib/editor/realm-presence";
import { visionBatchOf } from "@/lib/source/vision/batch";
import { getServiceSupabase } from "@/lib/supabase/service";
import { onlineDeviceCapabilities } from "./online-devices";
import { studioSessionStamps } from "./studio-session";
import { tabVisionFallbackEligible } from "./vision-fallback";
import { browserAiPreferenceField, browserAiPreferenceFields, lacksCloudCompute, tabVisionArgs } from "./vision-tab-route";
import {
	type GenerationKind,
	generationKindForTool,
	ROW_MODEL_FIELDS,
	RUN_ORDER_FIELDS,
	runOrderFor,
	stampOwnMachines,
	WHEN_DOWN_FIELDS,
	whenDownFor,
	withRowModel,
} from "../compute/work-routes";
export { type BrowserAiRouteField, userBrowserAiPreference } from "./vision-tab-route";
import { isClonedVoiceId } from "@/lib/tts/cloned-voice-ids";
import {
	capabilityRouteReason,
	deviceCanHandle,
	shouldRouteForCapability,
	toolDemand,
} from "./device-capability-routing";
import {
	bindEditorSessionTemplate,
	type EditorSession,
	editorSessionLostMessage,
	editorSessionWakeUnavailableMessage,
	followsEditorSession,
	getDevicePresence,
	isEditorSessionOnWorker,
	isEditorSessionTool,
	isWorkerDevice,
	openEditorSession,
	requestEditorSessionWake,
	resolveEditorSession,
	resolveEditorSessionDevice,
	startsEditorSession,
	touchEditorSession,
	pendingSessionJobShouldReleaseDevice,
	unclaimedSessionStartNeedsWorker,
	unclaimedSessionWakeNeedsWorker,
} from "./editor-session";
import {
	CONTAINER_MAX_RETRIES,
	isContainerFallbackEnabled,
	shouldPreferContainer,
	shouldUseContainerFallback,
} from "./fallback-policy";
import { assertFileJob } from "./file-job-reach";
import { nothingCanWrite, noWriterMessage, ownMachineModelAnswers } from "./own-machine-writing";
import { isRenderLaneTool } from "./job-queue";
import { isLlmLongJobTool, LLM_STALE_AFTER_MS } from "./llm-job-tools";
import { finalizeGenerateImageResult } from "./persist-generated";
import { answerWithinClientWindow } from "./client-window";
import { retryJobIdOf, runsAgainSoon } from "./retry-chain";
import { declinedDownloadEndsJob, isRetryableBrowserError } from "./retryable";
import {
	cloudRetryRefusal,
	type HeldSession,
	machinePageTaking,
	NEVER_CLAIMED_BY_CLOUD_ERROR,
	NEVER_CLAIMED_ERROR,
	noPageRefusal,
	PAGE_RUNNER_COLUMNS,
	type PageQuery,
	type PageRow,
	type PageWait,
	pagesSharingWorkWith,
	pageRuleApplies,
	pageWait,
	pageWaitSentence,
	unclaimedNote,
} from "./page-runner";
import { markRenderedFromSaved, TEMPLATE_LOADING_RENDER_TOOLS } from "./visible-editor";
import {
	GENERATE_RUN_TOOLS,
	notParkedNote,
	type ParkedSessionStamp,
	parkedSessionStamp,
	runSaveFirstVerdict,
	savedFirstRefusalNote,
	saveFirstVerdict,
	withParkedSession,
	withRunSavedFirst,
} from "./save-first";
import {
	parkSessionForRender,
	saveOnScreenOthers,
	saveRunTemplatesFirst,
	saveSessionHoldersFirst,
} from "./save-first-relay";
import { ensureSaladWorker } from "./salad-trigger";
import { refuseExcludedToolInputs } from "./training-inputs";
import { McpToolError } from "./types";
import { enrichToolResult, type McpNextStep, nextStepPollJob } from "./workflow";
import { machinesStillThere, offerJob } from "@/lib/fleet/job-offer";
import { isUserOwnedMachine, machineOwnedOrShared } from "@/lib/fleet/machine-owner";

/** A session seen within this window is considered online. */
const PRESENCE_WINDOW_MS = 90_000;
const POLL_INTERVAL_MS = 1_500;
// Max wall-clock we hold the HTTP request open. Kept safely under the MCP
// route's `maxDuration` (300s) so we can return a graceful "still running"
// handle instead of the platform hard-killing the function.
const HARD_CAP_MS = 285_000;
// If a claimed job produces no progress heartbeat for this long, we treat the
// browser as stalled (tab closed/backgrounded/crashed) and fail fast. Healthy
// renders heartbeat every couple seconds via onProgress, so this is generous.
const IDLE_TIMEOUT_MS = 120_000;
// Handle-first dispatch: how long we wait for the browser to *claim* a long job
// (status pending → running) before returning a polling handle regardless.
const CLAIM_TIMEOUT_MS = 20_000;

export interface JobProgress {
	phase?: string;
	message?: string;
	progress?: number;
}

export interface DispatchOptions {
	userId: string;
	tool: string;
	args: Record<string, unknown>;
	onProgress?: (p: JobProgress) => void;
	/** Max no-heartbeat window before the job is considered stalled. */
	idleTimeoutMs?: number;
	/** Max wall-clock hold before returning a "still running" handle. */
	hardCapMs?: number;
	/**
	 * Handle-first dispatch for long renders: don't hold the HTTP connection to
	 * completion. Enqueue, wait only until the browser claims the job
	 * (status → running) — or it finishes/errors fast — then return a
	 * `{ status: "running", jobId }` handle. The browser keeps rendering in the
	 * background and the caller polls `mcp_job_status`. This sidesteps the idle
	 * watchdog and the serverless time cap entirely for multi-minute jobs.
	 */
	handoff?: boolean;
	/** Max time to wait for the browser to claim a handoff job before giving up. */
	claimTimeoutMs?: number;
	/** Told the job id as soon as the row exists (dispatchWithinClientWindow). */
	onEnqueued?: (jobId: string) => void;
	/** The id its row is to have, for a caller that notes it before the row is there. */
	jobId?: string;
	/**
	 * Which MCP connection sent this call (lib/mcp/mcp-client.ts). Editor routing
	 * binds sessions per connection, so without this two agents on one API key
	 * fall back to "the only open session" and collide. Absent for in-app callers,
	 * which have a single session by construction.
	 */
	mcpClientId?: string | null;
	/**
	 * A product 3D model whose caller already chose where it runs (lib/object/generate-mesh.ts): it
	 * goes to a box or the person's machine, and is not looked at again for their Hugging Face.
	 */
	meshRouted?: boolean;
	/** The caller made sure of the file itself (assertFileJob, or a social plan's own editor check). */
	fileChecked?: boolean;
}

/** Returned when a long render is still progressing past the hold window. */
export interface RunningJobHandle {
	status: "running";
	jobId: string;
	/** The job row's own status when the handle was written ("pending" = no one has taken it yet). */
	jobStatus?: string;
	progress: JobProgress | null;
	note: string;
	nextStep?: McpNextStep;
}

/** Whether a page of this user's is open. One on a HighLevel workflow machine is not theirs to use (page-runner.ts). */
async function hasOnlineSession(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
): Promise<boolean> {
	const since = new Date(Date.now() - PRESENCE_WINDOW_MS).toISOString();
	const { data } = await supabase
		.from("device_sessions")
		.select("capabilities")
		.eq("user_id", userId)
		.is("disconnected_at", null)
		.gte("last_seen_at", since);
	return pagesSharingWorkWith(null, data ?? []).length > 0;
}

/**
 * A page of this user's that could take this job (lib/mcp/page-runner.ts): for
 * editor and render work a hidden realm, a box's session page or a phone that
 * cannot run it does not count, so the call goes to a cloud editor now instead
 * of waiting two minutes for a tab that is not there.
 */
async function hasPageRunner(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	tool: string,
	args: Record<string, unknown> | undefined,
): Promise<boolean> {
	const wait = await pageWaitFor(supabase, userId, tool, args);
	return wait === "page" || wait === "busy";
}

/**
 * What a job of this user's would wait on in their pages (lib/mcp/page-runner.ts
 * pageWait). A failed read answers as the old rule did rather than sending work
 * away: "page" when any row is online.
 */
async function pageWaitFor(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	tool: string,
	args: Record<string, unknown> | undefined,
): Promise<PageWait> {
	const query = await pageQueryFor(supabase, userId, tool, args);
	if (!query) return (await hasOnlineSession(supabase, userId)) ? "page" : "no-tab";
	return pageWait(query);
}

/** The pages the rule reads for one job (lib/mcp/page-runner.ts); null when they could not be read. */
async function pageQueryFor(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	tool: string,
	args: Record<string, unknown> | undefined,
): Promise<PageQuery | null> {
	const since = new Date(Date.now() - PRESENCE_WINDOW_MS).toISOString();
	const [{ data, error }, held] = await Promise.all([
		supabase
			.from("device_sessions")
			.select(PAGE_RUNNER_COLUMNS)
			.eq("user_id", userId)
			.is("disconnected_at", null)
			.gte("last_seen_at", since),
		heldSessionsFor(supabase, userId, tool),
	]);
	if (error) return null;
	return { tool, args, rows: (data ?? []) as unknown as PageRow[], userId, now: Date.now(), held };
}

/**
 * The live editor sessions and the page holding each, for a render that loads
 * a saved template (lib/mcp/visible-editor.ts): a tab holding a session
 * refuses it unless it is that session's own template and the tab says the
 * session is saved as it stands. Empty for every other tool, and on a failed
 * read.
 */
async function heldSessionsFor(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	tool: string,
): Promise<HeldSession[]> {
	if (!TEMPLATE_LOADING_RENDER_TOOLS.has(tool)) return [];
	try {
		const { data } = await supabase
			.from("editor_sessions")
			.select("device_id, template_id")
			.eq("user_id", userId)
			.eq("status", "live");
		return (data ?? []).map((row) => ({
			deviceId: typeof row.device_id === "string" ? row.device_id : null,
			templateId: typeof row.template_id === "string" ? row.template_id : null,
		}));
	} catch {
		return [];
	}
}

/**
 * Where the live editor session of this template runs ("tab", "iframe",
 * "worker"), or null when none is live. A render of a template follows that
 * template's own session: it used to follow whichever editor job of the user's
 * was claimed last, so one template rendered on a cloud editor on one call and
 * in the tab on the next while its session never moved.
 */
async function templateSessionSurface(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	templateId: string | null,
): Promise<{ id: string; surface: string; deviceId: string | null } | null> {
	if (!templateId) return null;
	try {
		const { data } = await supabase
			.from("editor_sessions")
			.select("id, surface, device_id")
			.eq("user_id", userId)
			.eq("template_id", templateId)
			.eq("status", "live")
			.order("last_edit_at", { ascending: false })
			.limit(1)
			.maybeSingle();
		if (!data || typeof data.surface !== "string") return null;
		return {
			id: String(data.id),
			surface: data.surface,
			deviceId: typeof data.device_id === "string" ? data.device_id : null,
		};
	} catch {
		return null;
	}
}

/**
 * A finished saved-template render, as the caller reads it: marked as the
 * saved copy (`fromSaved`), with what saving the template's session first came
 * to (`savedFirst`, from the stamp saveTemplateSessionFirst put on the args),
 * or, with no stamp while a live session has that template open,
 * `savedCopyNote` saying the edits it has not saved are not in the render
 * (lib/mcp/visible-editor.ts), and `parkedSession` when a tab's session of
 * another template was saved and parked for it. A Generate run gets its own
 * `savedFirst` fields. Used wherever the result reaches the caller: a tab's or
 * a cloud editor's quick result, and mcp_job_status for a handle.
 */
export async function markSavedTemplateRender(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	tool: string,
	args: Record<string, unknown> | undefined,
	result: unknown,
): Promise<unknown> {
	// A Generate run says what saving its templates' sessions first came to.
	if (!TEMPLATE_LOADING_RENDER_TOOLS.has(tool)) return withRunSavedFirst(tool, result, args?.__savedFirst);
	const stamp = args?.__savedFirst;
	const open = stamp ? null : await templateSessionSurface(supabase, userId, readArg(args, "templateId"));
	// And a render a tab's session of another template was parked for, which (`parkedSession`).
	return withParkedSession(markRenderedFromSaved(tool, result, open?.id ?? null, stamp), args?.__parkedSession);
}

/**
 * Before a saved-template render is queued, the pages holding a session of
 * that template save it (lib/mcp/save-first.ts), so the render is the
 * template as its session holds it. The outcome rides the render's args as
 * `__savedFirst` (once: a call that already carries it is not saved again). A
 * save refused because the template was saved elsewhere since stops the
 * render, with what to do.
 */
async function saveTemplateSessionFirst(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<DispatchOptions> {
	if (GENERATE_RUN_TOOLS.has(opts.tool) && opts.args?.__savedFirst === undefined) return saveRunSessionsFirst(supabase, opts);
	if (!TEMPLATE_LOADING_RENDER_TOOLS.has(opts.tool) || opts.args?.__savedFirst !== undefined) return opts;
	const templateId = readArg(opts.args, "templateId");
	if (!templateId) return opts;
	// The editor on screen showing another template saves it too, unwaited:
	// the render goes elsewhere, and the screen stays as it is (save-first.ts).
	void saveOnScreenOthers({ supabase, userId: opts.userId, templateId });
	const outcomes = await saveSessionHoldersFirst({
		supabase,
		userId: opts.userId,
		templateId,
	});
	const verdict = saveFirstVerdict(opts.tool, templateId, outcomes);
	if (verdict.kind === "as-before") return opts;
	if (verdict.kind === "refused") throw new McpToolError(verdict.message, 409);
	return { ...opts, args: { ...opts.args, __savedFirst: verdict.stamp } };
}

/**
 * A Generate run renders saved templates too (lib/bulk-generate/run-merge.ts),
 * so before it is queued the pages holding a session of any template it
 * renders save it, as for a render; a conflict on any stops the run.
 */
async function saveRunSessionsFirst(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<DispatchOptions> {
	const outcomes = await saveRunTemplatesFirst({
		supabase,
		userId: opts.userId,
		tool: opts.tool,
		args: opts.args ?? {},
	});
	const verdict = runSaveFirstVerdict(opts.tool, outcomes);
	if (verdict.kind === "as-before") return opts;
	if (verdict.kind === "refused") throw new McpToolError(verdict.message, 409);
	return { ...opts, args: { ...opts.args, __savedFirst: verdict.stamp } };
}

/** What parking a tab's session for a render came to (parkedForRender). */
interface RenderParking {
	/** The session parked: rides the render's args as `__parkedSession`. */
	stamp: ParkedSessionStamp | null;
	/** Why the tab asked did not park, for a refusal. */
	note: string;
}

/**
 * No page of the user's could take a saved-template render: a tab whose one
 * objection is the editor session it holds of another template saves that
 * session and parks it (lib/mcp/save-first-relay.ts parkSessionForRender).
 * True when one parked: the render is queued for the user's pages, and that tab
 * takes it. After a free page and a page holding this template saved (both
 * counted before this is asked), and before a cloud editor.
 */
async function parkedForRender(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
	parking: RenderParking,
): Promise<boolean> {
	if (!TEMPLATE_LOADING_RENDER_TOOLS.has(opts.tool) || !readArg(opts.args, "templateId")) return false;
	const outcome = await parkSessionForRender({
		supabase,
		userId: opts.userId,
		tool: opts.tool,
		args: opts.args ?? {},
	});
	if (!outcome) return false;
	if (outcome.kind === "not-parked") {
		parking.note = notParkedNote(outcome);
		return false;
	}
	// The page hibernated the session's row before it answered, so the server
	// already sees the tab free, and the tab claims the render once it is queued.
	parking.stamp = parkedSessionStamp(outcome);
	return true;
}

/**
 * For a saved-template render: whether that template's live session is on a
 * box that is still up; null when the template has no live session (the
 * user's newest editor claim decides, as before).
 */
async function templateSessionOnWorker(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<boolean | null> {
	if (!TEMPLATE_LOADING_RENDER_TOOLS.has(opts.tool)) return null;
	const own = await templateSessionSurface(supabase, opts.userId, readArg(opts.args, "templateId"));
	if (!own) return null;
	if (own.surface !== "worker") return false;
	return own.deviceId ? isWorkerDevice(supabase, opts.userId, own.deviceId) : false;
}

/**
 * Resolve the device id a remote MCP caller most likely means: the persistent id
 * of their most recently-seen tab. `device_sessions.device_id` and
 * `device_ai_preferences.device_id` are both that same persistent id.
 *
 * Per-device AI model preferences are keyed on it, and a remote agent has no way
 * to learn an opaque local id, so without this default those tools could only be
 * called by someone reading it out of their own browser storage.
 *
 * Never a page on a HighLevel workflow machine: it is newer than their own tab
 * while a step runs, and it takes only that step's work (page-runner.ts).
 */
export async function getActiveDeviceForUser(
	userId: string,
): Promise<string | null> {
	if (!userId) return null;
	try {
		const supabase = getServiceSupabase();
		const since = new Date(Date.now() - PRESENCE_WINDOW_MS).toISOString();
		const newest = (rows: Array<{ device_id: string | null; capabilities: unknown }> | null) =>
			pagesSharingWorkWith(null, rows ?? [])[0]?.device_id ?? null;
		const online = await supabase
			.from("device_sessions")
			.select("device_id, last_seen_at, capabilities")
			.eq("user_id", userId)
			.is("disconnected_at", null)
			// Never a background realm: its device id is per-realm and ephemeral, so
			// per-device preferences keyed on it would belong to nothing.
			.or(`topic.is.null,topic.neq.${EDITOR_REALM_PRESENCE_TOPIC}`)
			.gte("last_seen_at", since)
			.order("last_seen_at", { ascending: false })
			.limit(20);
		const open = newest(online.data);
		if (open) return open;
		// No tab open right now — the newest known device is still the right guess,
		// and the preference applies whenever that device next loads the editor.
		const recent = await supabase
			.from("device_sessions")
			.select("device_id, last_seen_at, capabilities")
			.eq("user_id", userId)
			.order("last_seen_at", { ascending: false })
			.limit(20);
		return newest(recent.data);
	} catch {
		return null;
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Presence can briefly look offline mid-session — a heartbeat is only every
 * 60s and a hidden tab can lag a beat, or two quick calls can race a write.
 * Poll a few times before declaring the browser gone so a transient gap doesn't
 * 503 an otherwise-connected session.
 *
 * With `job`, the question is whether a page could take that job, not whether
 * any row exists (hasPageRunner).
 */
async function waitForOnlineSession(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	attempts = 6,
	delayMs = 1_000,
	job?: { tool: string; args: Record<string, unknown> | undefined },
): Promise<boolean> {
	for (let i = 0; i < attempts; i++) {
		if (
			job
				? await hasPageRunner(supabase, userId, job.tool, job.args)
				: await hasOnlineSession(supabase, userId)
		)
			return true;
		if (i < attempts - 1) await sleep(delayMs);
	}
	return false;
}

/**
 * Best-effort: ask the SaladCloud container to open a headless context for this
 * user so it comes online and starts draining their jobs. Fire-and-forget — we
 * do NOT wait for boot here; the durable mcp_jobs queue + the worker's global
 * drain loop guarantee the job runs once a GPU slot frees. Never throws.
 */
async function nudgeWorkerOnline(
	opts: DispatchOptions,
	/** The session this job belongs to, whose scope beats the user's newest. */
	session?: EditorSession | null,
): Promise<void> {
	try {
		// Planner tools need the pipeline mounted: from the job args, else from the
		// session (a session carries the pipeline it was authored in).
		const pipelineId =
			(typeof opts.args?.pipelineId === "string" ? opts.args.pipelineId : null) ??
			session?.pipelineId ??
			null;
		await ensureSaladWorker({ userId: opts.userId, pipelineId });
	} catch {
		// Best-effort — the global drain loop still picks the job up on a later tick.
	}
}

/**
 * Durable queue path: enqueue a worker-only job and return promptly.
 *
 * A warm/already-online worker may claim and finish it within the claim window
 * (we return the inline result then). Otherwise we hand back a `running` poll
 * handle — the mcp_jobs row is durable and the worker's global drain loop runs it
 * when a GPU slot frees, so a busy/cold worker never 503s or drops the job.
 */
async function enqueueForWorker(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
	queueNote: string,
): Promise<unknown> {
	const { jobId, args: queued } = await enqueueJob(supabase, opts, { workerOnly: true, attempt: 0 });
	// Held for the person's own cloud machine (holdForOwnCloud): no worker of ours comes for it.
	const ownMachine = queued[OWN_CLOUD_WAIT_ARG] !== undefined;
	opts.onProgress?.({
		phase: "fallback",
		message: ownMachine ? "Queued on your own cloud machine…" : "Queued on the cloud render worker…",
		progress: 1,
	});

	const claimDeadline = Date.now() + (opts.claimTimeoutMs ?? CLAIM_TIMEOUT_MS);
	let lastProgress: JobProgress | null = null;
	let started = false;
	while (Date.now() < claimDeadline) {
		await sleep(POLL_INTERVAL_MS);
		const { data: row } = await supabase
			.from("mcp_jobs")
			.select("status, progress, result, error, args, attempts, instance_id, updated_at")
			.eq("id", jobId)
			.maybeSingle();
		if (!row) continue;
		started = row.status === "running";
		if (row.progress) {
			lastProgress = row.progress as JobProgress;
			opts.onProgress?.(lastProgress);
		}
		if (row.status === "done") {
			return markSavedTemplateRender(
				supabase,
				opts.userId,
				opts.tool,
				opts.args,
				await finalizeGenerateImageResult({
					supabase,
					userId: opts.userId,
					tool: opts.tool,
					args: opts.args,
					result: row.result ?? { ok: true },
					jobId,
				}),
			);
		}
		if (row.status === "error") {
			// A machine's page of an older build, a dropped connection: the queue runs such a job once
			// more, and its caller goes on. An index call that heard "failed" here never started the passes
			// after this one, while the second try finished.
			if (retryJobIdOf(row) || runsAgainSoon({ ...row, tool: opts.tool })) return retriedElsewhereHandle(jobId, opts.tool);
			throw new McpToolError((row.error as string) || "Browser tool failed", 500);
		}
		// pending/running → keep waiting until the claim window elapses.
	}

	return {
		status: "running",
		jobId,
		progress: lastProgress,
		note: ownMachine
			? ownMachineNote(opts.tool, queued, started)
			: !started && waitsForAnyLooker(opts.tool, queued)
				? unclaimedNote({ hasPage: false, workerOnly: true, anyLooker: true })
				: `Queued on the cloud render worker (${queueNote}). It will run as soon as the worker is available (starting up, or finishing another job) — poll mcp_job_status with this jobId for the result. It stays queued even if you close this chat.`,
		nextStep: nextStepPollJob(jobId, opts.tool),
	} satisfies RunningJobHandle;
}

/** Terminal outcome of waiting on a single enqueued job. */
type JobOutcome =
	| { kind: "done"; result: unknown }
	| { kind: "error"; error: string }
	| { kind: "running"; handle: RunningJobHandle };

/** Insert one browser-runtime job row (optionally worker-only) and offer it to the machines that can run it. Returns its id, and its args as queued. */
async function enqueueJob(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
	{
		workerOnly,
		attempt,
	}: { workerOnly: boolean; attempt: number },
): Promise<{ jobId: string; args: Record<string, unknown> }> {
	const args: Record<string, unknown> = { ...opts.args };
	// A HighLevel workflow's writing (its key answers) with no machine of its scope's own to run
	// on is not queued at all: never one of this site's boxes, never the linked person's machine.
	if (hasWorkflowKeyArg(args) && !workflowMachineOf(args, opts.userId)) {
		throw new McpToolError(WORKFLOW_WRITING_NEEDS_MACHINE, 409);
	}
	// A HighLevel workflow's job already says where it runs (its stamp, and a pin for one Space): never
	// pinned to one of our boxes nor held for the person's own cloud, which the stamp refuses anyway.
	const workflowJob = args[WORKFLOW_MACHINE_ARG] !== undefined;
	if (workerOnly && workflowJob) args.__workerOnly = true;
	if (workerOnly && !workflowJob) {
		args.__workerOnly = true;
		const cls = occupancyClassForTool(opts.tool, args);
		const clientPin = requestedInstanceId(args);
		const now = Date.now();
		// Sent to the person's own cloud machine: the box their last job ran on has no say in it.
		const sentToOwn =
			isOwnMachineJob(opts.tool, args) || isOwnMachineLanguageJob(opts.tool, args) || isOwnMachineStudioJob(opts.tool, args);
		const occupancy =
			!sentToOwn && (cls === "comfy_interactive" || !clientPin)
				? await loadOccupancy(supabase, now)
				: [];
		const resolved = resolveWorkerEnqueuePin({
			tool: opts.tool,
			args,
			occupancy,
			userId: opts.userId,
			now,
		});
		Object.assign(args, resolved.args);
		// Tied to the person's own cloud machine only because their last job ran there: held for that
		// machine like any job sent to it, or not tied to it when it cannot do this one. The tie alone
		// told them it was on our worker, left a picture job without the stamp the machine's page
		// looks for, and nothing gave the job back when the machine went away.
		const leasedOwn = !clientPin && isOwnCloudInstanceId(resolved.pin) ? resolved.pin : null;
		if (!resolved.pin || leasedOwn) {
			delete args.instanceId;
			delete args.__instanceId;
			// The user's own RunPod / Hugging Face / Modal machine takes it when it
			// can (woken if asleep); lib/fleet/own-cloud.ts. No connection = no change.
			// Never a HighLevel workflow's job: holdForOwnCloud answers null for one.
			const held = await holdForOwnCloud(supabase, {
				userId: opts.userId,
				tool: opts.tool,
				args,
				on: leasedOwn,
			}).catch(() => null);
			if (held) Object.assign(args, held.args);
		}
	}
	// A vision index routed to the user's tab (lib/mcp/index-route.ts) carries
	// `__browserIndex` and no sidecar stamp, so the tab may claim it and a box
	// takes it only after the grace window (app/api/worker/pending/route.ts).
	if (isSidecarTool(opts.tool, args) && args.__browserIndex !== true) {
		args.__sidecarJob = true;
	}
	if (shouldStampComfyJob(opts.tool, args)) {
		args.__comfyJob = true;
	}
	if (opts.tool === "editor_generate_mesh") {
		const avatarId =
			typeof args.avatarId === "string" && args.avatarId.trim()
				? args.avatarId.trim()
				: null;
		const name =
			typeof args.name === "string" && args.name.trim() ? args.name.trim() : null;
		if (avatarId || name) {
			const image =
				typeof args.image === "string"
					? args.image
					: typeof args.imageUrl === "string"
						? args.imageUrl
						: null;
			const ensured = await ensureMeshDestinationAvatar({
				supabase,
				userId: opts.userId,
				avatarId,
				name,
				photoUrl: image,
			});
			args.avatarId = ensured.avatarId;
		}
	}
	if (opts.tool === "editor_generate_product_mesh") {
		const dest = parseMeshDestination(args);
		if (dest.objectId || dest.name) {
			const image =
				typeof args.image === "string"
					? args.image
					: typeof args.imageUrl === "string"
						? args.imageUrl
						: null;
			const ensured = await ensureMeshDestinationObject({
				supabase,
				userId: opts.userId,
				objectId: dest.objectId,
				name: dest.name,
				photoUrl: image,
			});
			args.objectId = ensured.objectId;
		}
	}
	const { data: job, error } = await supabase
		.from("mcp_jobs")
		.insert({
			user_id: opts.userId,
			tool: opts.tool,
			args,
			status: "pending",
			attempts: attempt,
			instance_id:
				typeof args.__instanceId === "string" ? args.__instanceId : null,
			...(opts.jobId ? { id: opts.jobId } : {}),
		})
		.select("id")
		.single();
	if (error || !job) {
		throw new McpToolError(error?.message ?? "Failed to enqueue job", 500);
	}
	const jobId = job.id as string;
	// Machines that run this kind of job hear of it now, not at their next poll.
	offerJob({ id: jobId, tool: opts.tool, userId: opts.userId, args });
	return { jobId, args };
}

/** Handle-first wait: return a polling handle once the job is claimed. */
async function awaitHandoff(
	supabase: ReturnType<typeof getServiceSupabase>,
	jobId: string,
	opts: DispatchOptions,
): Promise<JobOutcome> {
	const claimDeadline = Date.now() + (opts.claimTimeoutMs ?? CLAIM_TIMEOUT_MS);
	let lastProgress: JobProgress | null = null;
	while (Date.now() < claimDeadline) {
		await sleep(POLL_INTERVAL_MS);
		const { data: row } = await supabase
			.from("mcp_jobs")
			.select("status, progress, result, error")
			.eq("id", jobId)
			.maybeSingle();
		if (!row) continue;
		if (row.progress) {
			lastProgress = row.progress as JobProgress;
			opts.onProgress?.(lastProgress);
		}
		if (row.status === "done") return { kind: "done", result: row.result ?? { ok: true } };
		if (row.status === "error") {
			return { kind: "error", error: (row.error as string) || "Browser tool failed" };
		}
		if (row.status === "running") {
			return {
				kind: "running",
				handle: {
					status: "running",
					jobId,
					progress: lastProgress,
					note: "Started where it was claimed (your tab or a cloud editor). Poll mcp_job_status with this jobId until done; it keeps working in the background.",
					nextStep: nextStepPollJob(jobId, opts.tool),
				},
			};
		}
	}
	// Not claimed yet: say what it is waiting for (no tab, a Busy tab, a cloud
	// editor…), not "the connected browser" whether or not one is there.
	const handle = await runningHandleFor(jobId, opts);
	return { kind: "running", handle: { ...handle, progress: handle.progress ?? lastProgress } };
}

/**
 * After an editor-session stall the in-memory project is gone. Recycle that
 * box's Chrome (idle / not livestreaming) so later pinned ops do not 503
 * against a dead device. Failures are ignored — livestream and Comfy-busy
 * recycle as 409.
 */
async function recyclePinnedWorkerAfterStall(opts: DispatchOptions): Promise<void> {
	if (!isEditorSessionTool(opts.tool)) return;
	try {
		const now = Date.now();
		const occupancy = await loadOccupancy(getServiceSupabase(), now);
		const instanceId =
			requestedInstanceId(opts.args) ??
			liveOccupancyForUser(occupancy, opts.userId, now)?.instanceId ??
			null;
		if (!instanceId) return;
		// Dynamic import keeps lib/fleet/ops off this module's load path.
		const { recycleMachine } = await import("@/lib/fleet/ops");
		await recycleMachine(instanceId, false);
	} catch {
		// 409 livestream / comfy / occupying — occupancy drop is enough.
	}
}

/** Poll a job to a terminal state (or a still-running handle at the hard cap). */
async function waitForTerminal(
	supabase: ReturnType<typeof getServiceSupabase>,
	jobId: string,
	opts: DispatchOptions,
	idleMs: number,
	hardCapMs: number,
): Promise<JobOutcome> {
	const startedAt = Date.now();
	const hardDeadline = startedAt + hardCapMs;
	let lastProgressJson = "";
	let lastStatus = "pending";
	let lastActivityAt = startedAt;
	let handedToWorker = false;
	let releasedDevicePin = false;

	while (Date.now() < hardDeadline) {
		await sleep(POLL_INTERVAL_MS);
		const { data: row } = await supabase
			.from("mcp_jobs")
			.select("status, progress, result, error, args")
			.eq("id", jobId)
			.maybeSingle();
		if (!row) continue;

		if (row.progress) {
			const pj = JSON.stringify(row.progress);
			if (pj !== lastProgressJson) {
				lastProgressJson = pj;
				lastActivityAt = Date.now();
				opts.onProgress?.(row.progress as JobProgress);
			}
		}
		if (row.status !== lastStatus) {
			lastStatus = row.status as string;
			lastActivityAt = Date.now();
		}

		if (row.status === "done") return { kind: "done", result: row.result ?? { ok: true } };
		if (row.status === "error") {
			return { kind: "error", error: (row.error as string) || "Browser tool failed" };
		}

		// Still pending: the device pin points at a realm that is not claiming
		// (it is parked, or mid-save and about to close). Drop the pin and mark
		// the session live so the open editor mounts a realm and takes the job.
		// The wake, preview, and merge-row calls after a quiet minute all died
		// here — unclaimed for two minutes, then "browser stopped responding".
		const pendingSessionId =
			typeof opts.args?.__sessionId === "string" ? opts.args.__sessionId : null;
		if (
			pendingSessionJobShouldReleaseDevice({
				status: row.status as string,
				sessionId: pendingSessionId,
				alreadyReleased: releasedDevicePin,
			}) &&
			Date.now() - lastActivityAt > idleMs
		) {
			releasedDevicePin = true;
			lastActivityAt = Date.now();
			const args =
				row.args && typeof row.args === "object" && !Array.isArray(row.args)
					? { ...(row.args as Record<string, unknown>) }
					: { ...opts.args };
			delete args.__deviceId;
			await supabase
				.from("mcp_jobs")
				.update({
					args,
					updated_at: new Date().toISOString(),
				})
				.eq("id", jobId)
				.eq("status", "pending");
			if (pendingSessionId) await requestEditorSessionWake(supabase, pendingSessionId);
			continue;
		}

		// Nobody has claimed a session start. The project does not exist yet, so
		// hand this same job to the worker instead of calling the browser dead.
		// The browser copy stops claiming once `__workerOnly` is set. A second
		// handoff is not attempted: if the worker also stays silent, the stall
		// below is the real failure.
		if (
			(unclaimedSessionStartNeedsWorker({
				status: row.status as string,
				tool: opts.tool,
				alreadyHandedOff: handedToWorker,
			}) ||
				// A saved session no browser woke: a page on the box can load it.
				unclaimedSessionWakeNeedsWorker({
					status: row.status as string,
					wakeTemplateId: opts.args?.__wakeTemplateId,
					devicePinReleased: releasedDevicePin,
					alreadyHandedOff: handedToWorker,
				})) &&
			Date.now() - lastActivityAt > idleMs
		) {
			handedToWorker = true;
			lastActivityAt = Date.now();
			const args =
				row.args && typeof row.args === "object" && !Array.isArray(row.args)
					? (row.args as Record<string, unknown>)
					: { ...opts.args };
			await supabase
				.from("mcp_jobs")
				.update({
					args: { ...args, __workerOnly: true },
					updated_at: new Date().toISOString(),
				})
				.eq("id", jobId)
				.eq("status", "pending");
			void nudgeWorkerOnline(opts);
			continue;
		}

		// Stall detection: a claimed job that stops heartbeating (tab closed /
		// crashed) is marked errored so it can be retried on the worker.
		if (Date.now() - lastActivityAt > idleMs) {
			// A job nobody claimed is not a browser that stopped: saying so sent
			// people looking for a crash in a tab that was never open. The write
			// is limited to the status this loop last read, so a tab that claimed
			// the job a moment ago is not failed under it.
			const neverClaimed = row.status === "pending";
			const rowArgs =
				row.args && typeof row.args === "object" && !Array.isArray(row.args)
					? (row.args as Record<string, unknown>)
					: (opts.args ?? {});
			const error = neverClaimed
				? rowArgs.__workerOnly === true
					? NEVER_CLAIMED_BY_CLOUD_ERROR
					: tabPickMissing(rowArgs[RUN_ON_ARG]) ?? NEVER_CLAIMED_ERROR
				: "Browser stopped responding (no progress).";
			const { data: failed } = await supabase
				.from("mcp_jobs")
				.update({
					status: "error",
					error,
					updated_at: new Date().toISOString(),
				})
				.eq("id", jobId)
				.eq("status", row.status as string)
				.select("id");
			if (!failed || failed.length === 0) {
				// It moved on while this was deciding (claimed, finished or
				// failed): read it again on the next pass.
				lastActivityAt = Date.now();
				continue;
			}
			if (!neverClaimed) void recyclePinnedWorkerAfterStall(opts);
			return { kind: "error", error };
		}
	}

	// Hard cap reached but still progressing: hand back a polling handle.
	return {
		kind: "running",
		handle: {
			status: "running",
			jobId,
			progress: lastProgressJson
				? (JSON.parse(lastProgressJson) as JobProgress)
				: null,
			note: "Still running and reporting progress where it was claimed (your tab or a cloud editor). Poll mcp_job_status with this jobId to get the final result; it keeps working in the background.",
			nextStep: nextStepPollJob(jobId, opts.tool),
		},
	};
}

/**
 * The reason string for routing this job to the container on capability grounds, or
 * null to leave it in the browser.
 *
 * Without this, a device that cannot possibly finish a job still receives it, spends
 * minutes on it, and is rescued only by the retry path — which the user experiences as
 * the tool being slow and unreliable rather than as work being placed well. Only tools
 * whose demands the device cannot meet move; transcription and the LLM tools stay local
 * on weak hardware, because slower and free beats faster and billed.
 */
async function resolveCapabilityRoute(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<string | null> {
	const devices = await onlineDeviceCapabilities(supabase, opts.userId);
	// The args matter, not just the tool: the same render on the same machine is
	// fine at 1080p and impossible at 4K.
	if (!shouldRouteForCapability(opts.tool, devices, opts.args)) return null;
	const reason = capabilityRouteReason(opts.tool, devices, opts.args);
	console.log(`[mcp] routing ${opts.tool} to the container: ${reason}`);
	return `device-capability: ${reason}`;
}

/**
 * Enqueue a browser-runtime job and await its result.
 *
 * Resilience:
 *   - Prefer-container tools (or `args.preferContainer`) run on the always-on
 *     worker even if a tab is open.
 *   - If the target is the worker but it isn't online yet, we nudge it awake and
 *     hand the job to the durable mcp_jobs queue, returning a poll handle
 *     immediately — we never block on container boot or 503 a queued job. The
 *     worker (on-demand context or global drain loop) runs it when a GPU slot
 *     frees; the caller polls mcp_job_status.
 *   - If a browser attempt fails with a *retryable* error (blocked model
 *     download, flaky network, tab closed mid-render), it re-runs on the worker
 *     — which has models baked in — up to CONTAINER_MAX_RETRIES times.
 *
 * Throws McpToolError only when nothing can run the job (no tab and fallback not
 * configured → 503) or a live attempt ultimately fails.
 */
const LANGUAGE_WITHOUT_MODEL = new Set([
	"generate_social_meta",
	"clip_generate_ideas",
]);

function voiceIdsInArgs(args: Record<string, unknown> | undefined): string[] {
	if (!args) return [];
	const ids: string[] = [];
	if (typeof args.voiceId === "string") ids.push(args.voiceId);
	if (Array.isArray(args.voiceIds)) {
		for (const id of args.voiceIds) {
			if (typeof id === "string") ids.push(id);
		}
	}
	if (Array.isArray(args.cast)) {
		for (const member of args.cast) {
			if (member && typeof member === "object" && "voiceId" in member) {
				const voiceId = (member as { voiceId?: unknown }).voiceId;
				if (typeof voiceId === "string") ids.push(voiceId);
			}
		}
	}
	return ids;
}

async function enqueueOnBrowserEditor(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
	/** Why it is not the user's tab, for the caller's handle (page-runner.ts pageWaitSentence). */
	why?: string,
): Promise<unknown | null> {
	if (!isBrowserEditorTool(opts.tool, opts.args)) return null;
	const now = Date.now();
	// What the job needs beyond the image itself: a narrated render wants a
	// box that proved Kokoro. A box that has not is not a candidate, and when
	// none has, the caller keeps the job for the user's own tab.
	const extras = extraRequiredMachineFeatures(opts.tool, opts.args ?? {});
	const proven = (m: MachineView) => extras.every((f) => featurePasses(m, f));
	const pick = (machines: MachineView[]) =>
		isFullEditorOnlyTool(opts.tool, opts.args)
			? (machines.find(
					(m) => editorReplicaUp(m, now) && isFullEditor(m) && proven(m),
				) ?? null)
			: readyBrowserEditor(machines.filter(proven), now);
	const machines = await loadMachinesFor(supabase, opts.userId);
	// Held for the person's own cloud machine, which is woken (lib/fleet/own-cloud.ts), as a transcript or an index is.
	const holdForOwn = (on?: string) => holdForOwnCloud(supabase, { userId: opts.userId, tool: opts.tool, args: opts.args ?? {}, on }).catch(() => null);
	// Without cloud processing on their plan that machine comes first, if it can: ours would refuse the job, or take a credit for it.
	const theirs = machines.find((m) => isUserOwnedMachine(m) && machineOwnedOrShared(m, opts.userId) && proven(m));
	const ownCan = extras.length === 0 || theirs !== undefined;
	const ownFirst = ownCan && (await lacksCloudCompute(opts.userId, opts.args)) ? await holdForOwn(extras.length > 0 ? theirs?.instanceId : undefined) : null;
	// The job is given to it by name, so one that only rests is made sure of.
	const editor = ownFirst ? null : pick(await machinesStillThere(supabase, machines, pick));
	if (!editor) {
		const own = ownFirst ?? (await holdForOwn());
		if (!own || typeof own.args.__instanceId !== "string") return null;
		const whose = own.borrowed ? "the Space shared with you" : "your own cloud machine";
		const where = own.up ? whose : `${whose}, which is waking up`;
		return enqueueForWorker(supabase, { ...opts, args: own.args }, why ? `${where}, because ${why}` : "own-cloud");
	}
	const pinned: DispatchOptions = {
		...opts,
		args: { ...opts.args, __instanceId: editor.instanceId },
	};
	await nudgeWorkerOnline(pinned);
	const queued = await enqueueForWorker(supabase, pinned, why ? `a cloud editor, because ${why}` : "browser-editor");
	// A result that finished inside the claim window says where it ran too, as
	// the running handle's note does: work the user's tab did not take ran as
	// cloud processing, and the caller should not learn that from the bill.
	if (!why || !queued || typeof queued !== "object" || (queued as { status?: unknown }).status === "running") {
		return queued;
	}
	return { ...(queued as Record<string, unknown>), ranOn: "cloud editor", ranOnNote: `Ran on a cloud editor, because ${why}.` };
}

/**
 * Where an off-Clore job goes when the user's devices cannot run it: the
 * transcription workers, then a browser-editor box. Null when
 * none is up, so the caller falls back to the tab rather than failing outright.
 */
async function routeOffCloreForCapability(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
	reason: string,
): Promise<unknown | null> {
	if (isSaladTranscribeTool(opts.tool)) {
		await nudgeWorkerOnline(opts);
		return enqueueForWorker(supabase, opts, reason);
	}
	return enqueueOnBrowserEditor(supabase, opts);
}

/**
 * Take the one retry an errored job gets. False when another path already has it.
 */
async function claimRetry(
	supabase: ReturnType<typeof getServiceSupabase>,
	jobId: string,
): Promise<boolean> {
	const { data } = await supabase
		.from("mcp_jobs")
		.select("args, updated_at")
		.eq("id", jobId)
		.maybeSingle();
	const args = (data?.args as Record<string, unknown> | null) ?? {};
	if (!data || args.__retried === true) return false;
	// `updated_at` is the claim, as in redispatchFailedJob: the first writer moves
	// it and every other retry path then matches nothing.
	const { data: claimed } = await supabase
		.from("mcp_jobs")
		.update({ args: { ...args, __retried: true }, updated_at: new Date().toISOString() })
		.eq("id", jobId)
		.eq("status", "error")
		.eq("updated_at", data.updated_at)
		.select("id")
		.maybeSingle();
	return Boolean(claimed);
}

/** Poll handle for a failed job another path runs once more; polls follow __retryJobId. */
function retriedElsewhereHandle(jobId: string, tool: string): RunningJobHandle {
	return {
		status: "running",
		jobId,
		progress: null,
		note: "The first attempt failed; the job is being run once more. Poll mcp_job_status with this jobId: it names the new job to follow.",
		nextStep: nextStepPollJob(jobId, tool),
	};
}

/**
 * Stamp an errored job as retried, and with the retry's id once there is one,
 * so a client polling the original id can follow it (see lib/mcp/retry-chain.ts).
 * Reads the row's own args: the dispatch copy carries none of the server stamps.
 */
async function markRetried(
	supabase: ReturnType<typeof getServiceSupabase>,
	jobId: string,
	retry?: unknown,
): Promise<void> {
	const { data } = await supabase
		.from("mcp_jobs")
		.select("args")
		.eq("id", jobId)
		.maybeSingle();
	const args: Record<string, unknown> = {
		...((data?.args as Record<string, unknown> | null) ?? {}),
		__retried: true,
	};
	const retryJobId =
		retry && typeof retry === "object" && typeof (retry as { jobId?: unknown }).jobId === "string"
			? (retry as { jobId: string }).jobId
			: null;
	if (retryJobId && retryJobId !== jobId) args.__retryJobId = retryJobId;
	await supabase
		.from("mcp_jobs")
		.update({ args, updated_at: new Date().toISOString() })
		.eq("id", jobId)
		.eq("status", "error");
}

/**
 * Box an editor session start must run on, or null to let any realm take it.
 * `instanceId` (from worker_use) wins. `preferContainer` picks a ready
 * browser-editor box, and refuses when neither is up rather than handing
 * the session to the tab that asked to be spared.
 */
async function sessionStartHost(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<{ host: string; args?: Record<string, unknown> } | null> {
	const named = readArg(opts.args, "instanceId");
	if (named) return { host: named };
	if (opts.args?.preferContainer !== true) return null;
	// The user's own cloud machine before ours (lib/fleet/own-cloud.ts).
	const own = await holdForOwnCloud(supabase, {
		userId: opts.userId,
		tool: opts.tool,
		args: opts.args ?? {},
	}).catch(() => null);
	if (own && typeof own.args.__instanceId === "string") {
		return { host: own.args.__instanceId, args: own.args };
	}
	const pick = (machines: MachineView[]) => readyBrowserEditor(machines, Date.now());
	const editor = pick(await machinesStillThere(supabase, await loadMachinesFor(supabase, opts.userId), pick));
	if (editor) return { host: editor.instanceId };
	throw new McpToolError(
		"No cloud editor is online to open this session. Try again in a few minutes.",
		503,
	);
}

/**
 * A session start (editor_begin, editor_open) with no named box: null when a
 * page of the user's could open it, and the start is queued for that page as
 * before. Otherwise it goes to a cloud editor now, and the returned sentence
 * tells the caller so, or it is refused with the reason and what to do.
 *
 * A start no page could claim used to sit two silent minutes, move to the
 * worker, and, on a plan without cloud processing (the box scheduler drops
 * those editor sessions: gateFleetUsers), sit two more before failing as if a
 * browser had crashed.
 */
async function sessionStartWithoutPage(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<{ note: string; host?: string; args?: Record<string, unknown> } | null> {
	// A beat of presence lag is normal (60 s heartbeats), so look a few times.
	let wait: PageWait = "no-tab";
	for (let i = 0; i < 4; i++) {
		wait = await pageWaitFor(supabase, opts.userId, opts.tool, opts.args);
		if (wait === "page" || wait === "busy") return null;
		if (i < 3) await sleep(1_000);
	}
	if (opts.args?.preferContainer === false) {
		throw new McpToolError(noPageRefusal(wait, "opted-out"), 503);
	}
	const sentence = pageWaitSentence(wait);
	const said = `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`;
	// The person's own cloud machine before ours, woken when it sleeps (lib/fleet/own-cloud.ts).
	const own = await holdForOwnCloud(supabase, { userId: opts.userId, tool: opts.tool, args: opts.args ?? {} }).catch(() => null);
	if (own && typeof own.args.__instanceId === "string") {
		return {
			note: `${said}, so this session opens on ${own.borrowed ? "the Space shared with you" : "your own cloud machine"}${own.up ? "" : ", which is waking up (a few minutes)"}, and its later editor_* calls run there.`,
			host: own.args.__instanceId,
			args: own.args,
		};
	}
	if (!isContainerFallbackEnabled()) throw new McpToolError(noPageRefusal(wait, "none"), 503);
	if (await cloudEditorRefusesUser(supabase, opts)) {
		throw new McpToolError(noPageRefusal(wait, "plan"), 402);
	}
	return { note: `${said}, so this session opened on a cloud editor, and its later editor_* calls run there.` };
}

/**
 * The box gate would refuse this user's job on a cloud editor
 * (lib/fleet/entitlement-gate.ts fleetJobAllowed): a plan without cloud
 * processing, and no dedicated box of their own up (their own box is allowed
 * on any plan). The callers refuse at once instead of queueing for that refusal.
 */
async function cloudEditorRefusesUser(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<boolean> {
	if (!(await lacksCloudCompute(opts.userId, opts.args))) return false;
	// A connected own cloud machine is theirs even while it sleeps: it is woken.
	if (await hasOwnCloud(supabase, opts.userId).catch(() => false)) return false;
	return !ownersHeldToDedicated(await loadMachinesFor(supabase, opts.userId)).has(opts.userId);
}

/** Chrome editor work tries the user's tab, then a box running
 * the browser-editor image. It is the *image* that qualifies, not the provider:
 * a Comfy box (`clore-sha-*`) has no Chrome to run this in, while a Clore box
 * running browser-editor is as eligible as a Salad one. A clone voice inside a
 * Comfy talking scene is synthesized on that Clore box with the lip-sync. */
function staysOffClore(tool: string, args: Record<string, unknown> | undefined): boolean {
	if (tool === "editor_interview") return true;
	if (isDesktopOnlyTool(tool)) return true;
	if (isChromeImageGen(tool, args)) return true;
	if (isComfyTool(tool)) return false;
	if (tool === "ai_create_cloned_voice") return true;
	if (voiceIdsInArgs(args).some((id) => isClonedVoiceId(id))) return true;
	if (isBrowserEditorTool(tool, args)) return true;
	return isChromePageTool(tool);
}

function callerWritesLanguage(tool: string): Record<string, unknown> {
	if (tool === "generate_social_meta") {
		return {
			ok: true,
			deferredToCaller: true,
			nextStep: {
				workflow: "template-publish",
				step: 6,
				label: "Write the social copy yourself and save it",
				tool: "queue_set_social_meta",
				args: {},
				remaining: "queue_approve",
				askUser:
					"No language model is online for this. Write the title, description, and hashtags yourself, then queue_set_social_meta.",
			},
		};
	}
	return {
		ok: true,
		deferredToCaller: true,
		nextStep: {
			workflow: "clip-pipeline",
			step: 2,
			label: "Write the clip ideas yourself",
			tool: "clip_add_idea",
			args: {},
			remaining: "clip_choose_ideas",
			askUser:
				"No language model is online for this. Write the clip ideas yourself, then clip_add_idea.",
		},
	};
}

/**
 * The account's cloud nudity setting as the box reads it: `__nudenetStrict`
 * on a still job (workers/ai-image-video/src/still-job.mjs → gate-still.mjs). The
 * default policy is the most permissive the cloud runs, so only `strict`
 * changes anything; a missing or unreadable preference is the default.
 */
async function stampNudenetStrict(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<DispatchOptions> {
	const level = normalizeNudenetLevel(await browserAiPreferenceField(supabase, opts.userId, "nudenetCloud"), { allowOff: false });
	if (level !== "strict") return opts;
	return { ...opts, args: { ...opts.args, __nudenetStrict: true } };
}

async function languagePreference(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
): Promise<ReturnType<typeof parseLanguagePreference>> {
	return parseLanguagePreference(await browserAiPreferenceField(supabase, userId, "languageInBrowser"));
}

/**
 * Whether one of the user's connected desktops could run this vision tool
 * right now, for a route deciding between the tab and an upgrade prompt.
 */
export async function userTabCanRun(userId: string, tool: string): Promise<boolean> {
	const devices = await onlineDeviceCapabilities(getServiceSupabase(), userId);
	if (TAB_VISION_TOOLS.includes(tool)) {
		return devices.some((d) => tabCanUnderstand(d, tool));
	}
	return devices.some((d) => tabCanIndex(tool, d));
}

/** The rows a picture, an edit, a clip and a talking scene belong to (lib/compute/work-routes.ts). */
const NO_RUNNER_KINDS: ReadonlySet<string> = new Set(["imageGen", "imageEdit", "video", "talking"]);

export const NO_GENERATION_RUNNER =
	"Nothing that can make this is on. This site runs no cloud GPU, and none of your own is reachable right now. Open Action Editor in a browser tab (it sends the job to your Hugging Face, Settings → AI Models), or turn on your GPU machine or the desktop app, and run it again. Nothing was started.";

/**
 * True when a generation call has no runner at all: the call picked none, it is not pinned,
 * the site offers its cloud GPU to nobody (lib/site/site-gpu.ts), no machine of the person's
 * takes it and no tab of theirs is open. A failed read answers false: the call goes on as before.
 */
async function nothingCanGenerate(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<boolean> {
	const args = opts.args ?? {};
	if (args[RUN_ON_ARG] !== undefined || args[WORKFLOW_MACHINE_ARG] !== undefined || args.__cloudGpu === true) return false;
	if ([args.instanceId, args.__instanceId].some((pin) => typeof pin === "string" && pin.trim() !== "")) return false;
	try {
		const { refreshSiteSettings, siteGpuOfferNow } = await import("@/lib/site/settings");
		await refreshSiteSettings();
		if (siteGpuOfferNow() !== "nobody") return false;
		const [machines, devices] = await Promise.all([loadMachinesFor(supabase, opts.userId), onlineDeviceCapabilities(supabase, opts.userId)]);
		if (ownMachineTakes(machines, { userId: opts.userId, tool: opts.tool, args }, "", Date.now())) return false;
		return !devices.some((caps) => caps?.headless !== true);
	} catch {
		return false;
	}
}

/**
 * A job for the person's Hugging Face studio when no tab of theirs is open and they have a cloud
 * machine of their own and a Hugging Face sign-in kept on the account: the opts that hand it to
 * that machine's page (lib/fleet/own-machine-studio.ts), else null and the call goes on as before.
 * Any open tab comes first: it is there already.
 *
 * Two ways in. A job already held for a tab (`__tabOnly` with `__runOn: "hf"`: the call's own
 * `runOn: "hf"`, or a room, bake or product model whose row puts Hugging Face first). And, with
 * `autoKind`, a generation call that picked nowhere and that nothing else can run
 * (nothingCanGenerate, checked by the caller), when its "Where work runs" row lists Hugging Face.
 */
async function studioOnOwnMachine(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
	autoKind?: GenerationKind,
): Promise<DispatchOptions | null> {
	const args = opts.args ?? {};
	if (!OWN_MACHINE_STUDIO_TOOLS.includes(opts.tool) || args[OWN_MACHINE_STUDIO_ARG] === true) return null;
	const held = args.__tabOnly === true && args[RUN_ON_ARG] === "hf";
	if (!held) {
		if (!autoKind || !OWN_MACHINE_STUDIO_GEN_TOOLS.includes(opts.tool)) return null;
		const pref = await browserAiPreferenceFields(supabase, opts.userId, [...RUN_ORDER_FIELDS]).catch(() => null);
		if (!runOrderFor(autoKind, pref).includes("huggingface")) return null;
	} else {
		const devices = await onlineDeviceCapabilities(supabase, opts.userId);
		if (devices.some((caps) => caps?.headless !== true)) return null;
	}
	if (!(await hasOwnCloud(supabase, opts.userId).catch(() => false))) return null;
	const { hfWorkConnection } = await import("@/lib/compute/hf-studio-call");
	if (!(await hfWorkConnection(opts.userId).catch(() => null))) return null;
	const { __tabOnly: _tab, ...rest } = args;
	console.log(`[mcp] ${opts.tool} is sent to the person's Hugging Face from their own cloud machine: no tab of theirs is open`);
	const generation = OWN_MACHINE_STUDIO_GEN_TOOLS.includes(opts.tool);
	// A clip made for an edit goes in that edit: the page that holds it runs the job (lib/mcp/studio-session.ts).
	const edit = generation
		? await studioSessionStamps({ supabase, userId: opts.userId, mcpClientId: opts.mcpClientId ?? null, tool: opts.tool, args: rest })
		: null;
	return {
		...opts,
		args: { ...rest, ...edit, [RUN_ON_ARG]: "hf", [OWN_MACHINE_STUDIO_ARG]: true, __workerOnly: true },
		// The machine may first have to wake, and the studio queues behind other people's jobs.
		...(generation
			? { idleTimeoutMs: Math.max(opts.idleTimeoutMs ?? 0, 20 * 60_000), hardCapMs: Math.max(opts.hardCapMs ?? 0, 90 * 60_000) }
			: {}),
	};
}

/**
 * A search of the sentence windows, a compare, a describe or a layout check with nowhere else
 * to run: this site has no cloud worker and no tab of the person's that could run it is open,
 * so their own cloud machine's page answers it with the models its index loads
 * (lib/fleet/own-machine-index.ts). The opts to enqueue (held and woken by holdForOwnCloud),
 * or null to leave the call as it was. A call pinned to a box or kept to a tab stays as asked.
 */
async function ownMachineAsk(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<DispatchOptions | null> {
	if (!OWN_MACHINE_ASK_TOOLS.includes(opts.tool) || isContainerFallbackEnabled()) return null;
	const args = opts.args ?? {};
	if (args.__workerOnly === true || args.__tabOnly === true || args[RUN_ON_ARG] !== undefined) return null;
	const pinned = [args.instanceId, args.__instanceId].some((pin) => typeof pin === "string" && pin.trim() !== "");
	if (pinned || !editorVisionCapable({ tool: opts.tool, args })) return null;
	if (await userTabCanRun(opts.userId, opts.tool).catch(() => true)) return null;
	if (!(await hasOwnCloud(supabase, opts.userId).catch(() => false))) return null;
	console.log(`[mcp] ${opts.tool} runs on the person's own cloud machine: no cloud worker here and no tab that could run it`);
	return {
		...opts,
		args: { ...args, [OWN_MACHINE_INDEX_ARG]: true, __workerOnly: true },
		// A processor answers slowly, and the machine may first have to wake.
		idleTimeoutMs: Math.max(opts.idleTimeoutMs ?? 0, 12 * 60_000),
		hardCapMs: Math.max(opts.hardCapMs ?? 0, opts.tool === "source_search_vision" ? 15 * 60_000 : 30 * 60_000),
	};
}

/**
 * A job that looks at pictures, queued for a cloud worker on a site that starts none, as neither a
 * tab nor a cloud machine of the person's could be given it: a desktop tab takes it once it has
 * waited two minutes (app/api/mcp/jobs/route.ts, which leaves out an index's per-file rows), so
 * that is what its caller is told.
 */
function waitsForAnyLooker(tool: string, args: Record<string, unknown>): boolean {
	if (isContainerFallbackEnabled() || args[WORKFLOW_MACHINE_ARG] !== undefined || visionBatchOf(args)) return false;
	return tabVisionFallbackEligible({ tool, args });
}

/**
 * Card meaning vectors with no tab of the person's open that could make them, and a cloud machine
 * of their own: its page makes them (lib/fleet/own-machine-index.ts). Null leaves the job to a
 * tab, as embedCardsTabRoute has it. A search's own words are not sent this way: they are wanted
 * in seconds, and a sleeping machine takes minutes to wake (the caller's short wait says which).
 */
async function ownMachineCards(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<DispatchOptions | null> {
	if (!isEmbedCardsTool(opts.tool) || isOwnMachineCardsJob(opts.tool, opts.args)) return null;
	if (opts.idleTimeoutMs !== undefined && opts.idleTimeoutMs < 60_000) return null;
	if (await userTabCanRun(opts.userId, opts.tool).catch(() => true)) return null;
	if (!(await hasOwnCloud(supabase, opts.userId).catch(() => false))) return null;
	const { __tabOnly: _tab, __browserIndex: _offered, instanceId: _named, __instanceId: _pin, ...rest } = opts.args ?? {};
	console.log("[mcp] source_embed_cards runs on the person's own cloud machine: no tab of theirs that could make the vectors is open");
	return {
		...opts,
		args: { ...rest, [OWN_MACHINE_INDEX_ARG]: true, __workerOnly: true },
		idleTimeoutMs: Math.max(opts.idleTimeoutMs ?? 0, 20 * 60_000),
		hardCapMs: Math.max(opts.hardCapMs ?? 0, 2 * 60 * 60_000),
	};
}

/**
 * Card meaning vectors (`source_embed_cards`, lib/text-embed/cards-job.ts)
 * run only in a tab of the person's own: our boxes make no vectors and the
 * server makes none. Whatever the fleet, the preference and the caller's
 * stamps say, the job is stamped `__tabOnly`, so no box and no editor box's
 * Chrome is shown it (lib/mcp/job-lanes.ts runnerKindsFor, the pending
 * route), and a box pin or `__workerOnly` is dropped. With no tab open it
 * waits its window and fails; it never falls back to a machine of ours.
 */
export function embedCardsTabRoute(opts: DispatchOptions): DispatchOptions {
	const args: Record<string, unknown> = {
		...opts.args,
		__browserIndex: true,
		__tabOnly: true,
		preferContainer: false,
	};
	delete args.__instanceId;
	delete args.instanceId;
	delete args.__workerOnly;
	return {
		...opts,
		args,
		// The caller's own waits stand: a search waits a few seconds for its words (lib/text-embed/own-query.ts), not the index's minutes.
		idleTimeoutMs: opts.idleTimeoutMs ?? 12 * 60_000,
		hardCapMs: opts.hardCapMs ?? 60 * 60_000,
	};
}

/**
 * The vision index in the user's own tab (lib/mcp/index-route.ts): the opts
 * to enqueue for the tab, or null to keep the sidecar box path. The tab job
 * gets the hour a wasm index of a long file can take; a box that claims it
 * after the grace window finishes well inside that.
 *
 * Sentence windows and their search take the same route: CLIP, the same in
 * a tab, an editor box's Chrome and a vision box. With no box that has the
 * CLIP files and no editor's Chrome live, the job is tab-only (`__tabOnly`).
 */
async function browserIndexRoute(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<DispatchOptions | null> {
	if (opts.args?.__workerOnly === true) return null;
	if (typeof opts.args?.instanceId === "string" && opts.args.instanceId.trim()) return null;
	const [devices, machines, preference, free] = await Promise.all([
		onlineDeviceCapabilities(supabase, opts.userId),
		loadMachinesFor(supabase, opts.userId),
		browserAiPreferenceField(supabase, opts.userId, "indexInBrowser"),
		lacksCloudCompute(opts.userId, opts.args),
	]);
	// A segment job with no box holding the CLIP files and no editor's Chrome
	// up has only the tab to run it (lib/fleet/editor-vision-fallback.ts).
	const now = Date.now();
	const segmentJob = isSegmentTool(opts.tool);
	const segmentRunnerLive =
		segmentBoxLive(machines, now) || editorVisionLive(machines, now);
	const tabOnly =
		opts.args?.__tabOnly === true || (segmentJob && !segmentRunnerLive) || free;
	// Who is talking: a vision replica with the voice models, or an editor's Chrome.
	const speakersJob = opts.tool === "source_index_speakers";
	const route = routeIndexToBrowser({
		tool: opts.tool,
		devices,
		preference: parseIndexPreference(preference),
		boxLive: segmentJob
			? segmentRunnerLive
			: speakersJob
				? fleetHasComfyFeature(machines, "speakers") || editorVisionLive(machines, now)
				: fleetHasComfyFeature(machines, "vision_index"),
		tabOnly,
	});
	if (!route.browser) return null;
	console.log(`[mcp] ${opts.tool} runs in the user's tab: ${route.reason}`);
	const args: Record<string, unknown> = {
		...opts.args,
		__browserIndex: true,
		preferContainer: false,
		...(tabOnly ? { __tabOnly: true } : {}),
	};
	delete args.__instanceId;
	if (opts.tool === "source_search_vision") return { ...opts, args };
	return {
		...opts,
		args,
		idleTimeoutMs: Math.max(opts.idleTimeoutMs ?? 0, 12 * 60_000),
		// One thread separates voices at about 3.5 times real time, so an
		// hour of talk is some 20 minutes before the faces are matched.
		hardCapMs: Math.max(opts.hardCapMs ?? 0, speakersJob ? 3 * 60 * 60_000 : 60 * 60_000),
	};
}

/**
 * media_understand in the user's own tab (lib/mcp/understand-route.ts):
 * the opts to enqueue for the tab, or null to keep the Qwen3-VL box path.
 * The job carries the index stamp, so a box may still take it after the
 * grace window when the tab does not claim it.
 */
async function browserUnderstandRoute(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<DispatchOptions | null> {
	// The rule lives in lib/mcp/vision-tab-route.ts so the QC rows written
	// after a render, outside the relay, follow the same setting.
	const routed = await tabVisionArgs(supabase, { userId: opts.userId, tool: opts.tool, args: opts.args });
	if (!routed) return null;
	console.log(`[mcp] ${opts.tool} runs in the user's tab: ${routed.reason}`);
	return {
		...opts,
		args: routed.args,
		idleTimeoutMs: Math.max(opts.idleTimeoutMs ?? 0, 8 * 60_000),
		hardCapMs: Math.max(opts.hardCapMs ?? 0, 15 * 60_000),
	};
}

/**
 * Social copy and clip ideas in the user's own tab (lib/mcp/language-route.ts):
 * the opts to enqueue for the tab, or null to keep today's box path.
 */
async function browserLanguageRoute(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<DispatchOptions | null> {
	if (opts.args?.__workerOnly === true) return null;
	// A Run later call set to the person's browser: the tab or nothing.
	const tabPick = opts.args?.[RUN_ON_ARG] === "tab";
	const [devices, machines, preference, ownKey] = await Promise.all([
		onlineDeviceCapabilities(supabase, opts.userId),
		loadMachinesFor(supabase, opts.userId),
		tabPick ? Promise.resolve("browser-first" as const) : languagePreference(supabase, opts.userId),
		// A HighLevel workflow's job has nobody at a tab; a failed read is "no key", as before keys existed.
		hasWorkflowKeyArg(opts.args ?? {}) ? Promise.resolve(false) : ownKeyAnswersTool(supabase, opts.userId, opts.tool).catch(() => false),
	]);
	const now = Date.now();
	const routeWith = (machines: MachineView[]) =>
		routeLanguageToBrowser({
			tool: opts.tool,
			devices,
			preference,
			boxLive: readyBrowserEditor(machines, now) !== null,
			ownKey,
		});
	// Only an editor that is up keeps it from the tab: one that rests is made sure of.
	const tabCould = routeWith([]).browser;
	const route = routeWith(await machinesStillThere(supabase, machines, (up) => (tabCould && !routeWith(up).browser ? readyBrowserEditor(up, now) : null)));
	if (!route.browser && tabPick) throw new McpToolError(RUN_ON_TAB_MISSING, 503);
	if (!route.browser) return null;
	console.log(`[mcp] ${opts.tool} runs in the user's tab: ${route.reason}`);
	const args = { ...opts.args };
	delete args.instanceId;
	delete args.__instanceId;
	return { ...opts, args };
}

/**
 * Does one of this user's connected desktops report it can run `tool` right
 * now? Server tools with a tab path (translate) ask this before dispatching to
 * the browser instead of a fleet box. Headless Chrome on a box does not count.
 */
export async function tabCanRunTool(userId: string, tool: string): Promise<boolean> {
	if (!userId) return false;
	const devices = await onlineDeviceCapabilities(getServiceSupabase(), userId);
	return devices.some(
		(caps) => caps !== null && caps.headless !== true && caps.isMobile !== true && deviceCanHandle(toolDemand(tool), caps, tool),
	);
}

/**
 * Comfy or the tab for a picture (lib/mcp/image-provider-rule.ts). Returns the
 * opts with `provider` resolved and, for Comfy, the queue note to enqueue with.
 * A plan without Comfy and no capable tab is a 402 once gates enforce.
 */
async function applyImageProviderRule(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
): Promise<{ opts: DispatchOptions; toWorker: string | null }> {
	let requested: ReturnType<typeof parseImageProvider>;
	try {
		requested = parseImageProvider(opts.args?.provider);
	} catch (e) {
		throw new McpToolError(e instanceof Error ? e.message : "Invalid provider", 400);
	}
	const enforced = entitlementsEnforced();
	// The user's own linked GPU machine runs it on any plan, with no credit spent.
	const now = Date.now();
	const ownMachine = ownMachineTakes(
		await loadMachinesFor(supabase, opts.userId),
		{ userId: opts.userId, tool: opts.tool, args: opts.args },
		"",
		now,
	);
	let entitled = true;
	let trialLeft = false;
	if (!ownMachine) {
		try {
			entitled = await hasFeatureFor(opts.userId, "comfy", {
				pipelineId: readArg(opts.args, "pipelineId"),
			});
		} catch (err) {
			// An outage must not turn a paying user away: the box, as for every gate.
			console.warn("[mcp] entitlement read failed; treating as entitled", opts.userId, err);
			entitled = true;
		}
	}
	if (!entitled && enforced && !ownMachine) {
		// Known not to have Comfy: a credit read that fails is no credit.
		trialLeft = await trialAvailable(opts.userId, "comfy_generation").catch((err: unknown) => {
			console.warn("[mcp] trial read failed; no credit", opts.userId, err);
			return false;
		});
	}
	const devices = await onlineDeviceCapabilities(supabase, opts.userId);
	const decision = resolveImageProvider({ tool: opts.tool, requested, entitled, trialLeft, enforced, devices, ownMachine });
	if (decision.provider === "refuse") {
		throw new McpToolError(providerRefusal(opts.tool, decision.reason), 402);
	}
	if (decision.reason !== "asked for") {
		console.log(`[mcp] ${opts.tool} provider ${decision.provider}: ${decision.reason}`);
	}
	return {
		opts: { ...opts, args: { ...opts.args, provider: decision.provider } },
		toWorker: decision.provider === "comfy" ? `provider:comfy (${decision.reason})` : null,
	};
}

function readArg(
	args: Record<string, unknown> | undefined,
	key: string,
): string | null {
	const value = args?.[key];
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Make sure *something* can wake a session whose realm is not live.
 *
 * The job is pinned to the session, so nobody else may claim it; the realm that
 * adopts it has to be spun up by the host holding that session's surface. All we
 * can do here is confirm such a host exists and refuse with a useful message when
 * it doesn't, instead of leaving the job pending forever.
 */
const SESSION_RESUMED_NOTE =
	"This session had gone idle and was reloaded from its last save. Clip and track ids are kept, except caption and soundtrack tracks, and everything in a template last saved by an older build (its ids change once, on this reload). Call editor_state before reusing ids.";

async function requireSessionWake(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: DispatchOptions,
	session: EditorSession,
): Promise<void> {
	if (!session.templateId) {
		// Unsaved project whose realm is gone: there is nothing to reload. (The
		// sweep closes these, so this is the race where it hasn't run yet.)
		throw new McpToolError(
			editorSessionLostMessage({ deviceId: session.deviceId }),
			503,
		);
	}
	// Put the row back in the live set first, for both surfaces: that list is what
	// a host polls to decide which realms to run, so this is the signal that makes
	// one spin up for this session (and, by moving the LRU key, the signal that
	// parks whichever session was oldest to make room for it).
	await requestEditorSessionWake(supabase, session.id);
	if (session.surface === "worker") {
		await nudgeWorkerOnline(opts, session);
		// A session on the person's own cloud machine: that machine is asked to start.
		await wakeOwnCloudOf(supabase, opts.userId).catch(() => {});
		return;
	}
	// A page that can start a realm for it: a hidden realm or a box's session
	// page holds its own session and starts none (lib/mcp/page-runner.ts). Asked
	// for a light edit, not this tool: what matters is a page to host the realm,
	// and the woken session's jobs are pinned to it, which a tab takes even with
	// its breaker open (they have nowhere else to run).
	if (
		!(await waitForOnlineSession(supabase, opts.userId, 6, 1_000, {
			tool: "editor_state",
			args: {},
		}))
	) {
		throw new McpToolError(editorSessionWakeUnavailableMessage(session), 503);
	}
}

/** Keep the session registry in step with what the tool just did. */
async function recordEditorSessionOutcome(opts: {
	supabase: ReturnType<typeof getServiceSupabase>;
	userId: string;
	tool: string;
	session: EditorSession;
	result: unknown;
}): Promise<void> {
	const { supabase, userId, tool, session } = opts;
	const saved =
		opts.result && typeof opts.result === "object"
			? (opts.result as { templateId?: unknown; name?: unknown })
			: null;
	const templateId =
		typeof saved?.templateId === "string" && saved.templateId.trim()
			? saved.templateId
			: null;
	// A save is what turns an unnamed session into "the tab for template X", and
	// it also follows a Save-As onto a new template id.
	if (templateId && templateId !== session.templateId) {
		await bindEditorSessionTemplate({
			supabase,
			userId,
			sessionId: session.id,
			templateId,
			title: typeof saved?.name === "string" ? saved.name : null,
		});
		return;
	}
	if (tool !== "editor_state" && tool !== "editor_history") {
		// Not every editor_* call mutates, but close enough: this is the LRU key,
		// and a session an agent is actively reading should not be evicted either.
		await touchEditorSession({ supabase, sessionId: session.id });
	}
}

/**
 * The 45-second answer. It always said "Still running", for a job no browser
 * had taken as well, so a call made with no tab open read as work in progress.
 * `status` stays "running" (the contract: poll this job); `jobStatus` is the
 * row's own status and the note says what a pending job is waiting for.
 */
async function runningHandleFor(jobId: string, opts: DispatchOptions): Promise<RunningJobHandle> {
	const handle: RunningJobHandle = {
		status: "running",
		jobId,
		progress: null,
		note: "Still running. Poll mcp_job_status with this jobId for the result; do not call the tool again.",
		nextStep: nextStepPollJob(jobId, opts.tool),
	};
	try {
		const supabase = getServiceSupabase();
		const { data: row } = await supabase
			.from("mcp_jobs")
			.select("status, progress, args")
			.eq("id", jobId)
			.maybeSingle();
		if (!row) return handle;
		handle.jobStatus = row.status as string;
		if (row.progress) handle.progress = row.progress as JobProgress;
		const args =
			row.args && typeof row.args === "object" && !Array.isArray(row.args)
				? (row.args as Record<string, unknown>)
				: (opts.args ?? {});
		const workerOnly =
			args.__workerOnly === true ||
			(typeof args.__instanceId === "string" && args.__instanceId.length > 0);
		if (row.status === "pending") {
			handle.note = await pendingJobWaitNote(supabase, opts.userId, opts.tool, args);
		} else if (row.status === "running" && startsEditorSession(opts.tool)) {
			// S9: a start that finds its editor running answers in seconds; one that
			// has to start a page (a hidden editor in the tab, or a cloud editor)
			// takes up to a minute, more on a cloud editor that is itself starting.
			handle.note = workerOnly
				? "Opening the editor on a cloud editor; a first start there takes a minute or two. Poll mcp_job_status with this jobId; do not call the tool again."
				: "Opening the editor in your browser tab; when it has to start a new editor page this takes up to a minute. Poll mcp_job_status with this jobId; do not call the tool again.";
		}
	} catch {
		// The plain handle is still a correct answer.
	}
	return handle;
}

/** The note of a job held for the person's own cloud machine, before it starts there and after. */
function ownMachineNote(tool: string, args: Record<string, unknown>, started: boolean): string {
	return unclaimedNote({
		hasPage: false,
		workerOnly: true,
		ownMachine: true,
		started,
		looksAtPictures: tool === "media_understand" || (tool === "queue_qc_render" && args[QC_QUICK_ARG] !== true),
		writesItself: isOwnMachineLanguageJob(tool, args),
		besideOthers: studioJobRunsBeside(tool, args),
	});
}

/**
 * What a job nobody has claimed is waiting for, for the 45 s handle and for
 * mcp_job_status: a session's own page, a cloud editor, or a page of the
 * user's, and when no page of theirs can take it, why not (lib/mcp/page-runner.ts).
 */
export async function pendingJobWaitNote(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	tool: string,
	args: Record<string, unknown>,
): Promise<string> {
	if (!startsEditorSession(tool) && typeof args.__sessionId === "string" && args.__sessionId) {
		// Pinned to a session: only the page holding it (or the one a wake
		// starts for it) takes it, whatever else is open.
		return `Not started yet: waiting for the page that holds editor session ${args.__sessionId} (a hidden editor in your tab, or a cloud editor; one that went idle is reloaded from its last save first). Poll mcp_job_status with this jobId; do not call the tool again.`;
	}
	const workerOnly =
		args.__workerOnly === true || (typeof args.__instanceId === "string" && args.__instanceId.length > 0);
	if (args[OWN_CLOUD_WAIT_ARG] !== undefined) return ownMachineNote(tool, args, false);
	if (waitsForAnyLooker(tool, args)) return unclaimedNote({ hasPage: false, workerOnly: true, anyLooker: true });
	if (!workerOnly && !pageRuleApplies(tool, args)) {
		// Vision, index and language work have their own offers to tabs and boxes.
		return "Not started yet: queued until your tab or a machine that runs this kind of work takes it (mcp_job_list shows what is ahead of it). Poll mcp_job_status with this jobId; do not call the tool again.";
	}
	const query = workerOnly ? null : await pageQueryFor(supabase, userId, tool, args);
	const wait = workerOnly ? "no-tab" : query ? pageWait(query) : await pageWaitFor(supabase, userId, tool, args);
	// With no tab open the page that takes it can be the one on their own Space, or on a cloud editor.
	const machine = query ? machinePageTaking(query) : null;
	const own = machine !== null && OWN_CLOUD_HOSTS.some((host) => ownCloudInstanceId(host, userId) === machine);
	return unclaimedNote({
		workerOnly,
		hasPage: wait === "page",
		wait,
		machinePage: machine === null ? null : own ? "own" : "cloud",
	});
}

/** A client's own call: a poll handle inside the client's timeout, the dispatch running on. */
export function dispatchWithinClientWindow(
	opts: DispatchOptions,
	keepRunning: (work: Promise<unknown>) => void,
): Promise<unknown> {
	return answerWithinClientWindow({
		start: (announce) =>
			dispatchBrowserJob({
				...opts,
				onEnqueued: (jobId) => {
					opts.onEnqueued?.(jobId);
					announce(jobId);
				},
			}),
		keepRunning,
		handle: (jobId) => runningHandleFor(jobId, opts),
		onLateError: (jobId, err) => {
			console.warn(`[mcp] ${opts.tool} ${jobId} failed after its poll handle went out:`, err);
		},
	});
}

export async function dispatchBrowserJob(opts: DispatchOptions): Promise<unknown> {
	if (opts.tool === "ai_load_model" && opts.args?.__aiLoadRouted !== true) {
		const routed = await routeAiLoadModel(opts.userId, opts.args ?? {});
		if (routed.kind === "report") return routed.body;
		const warmed = await dispatchBrowserJob({ ...opts, args: routed.args });
		if (warmed && typeof warmed === "object") {
			return { ...(warmed as Record<string, unknown>), ...routed.placement };
		}
		return warmed;
	}
	// Pointed at the person's own AI account (provider heygen / higgsfield): their key and
	// balance, no box, no tab and no credits (lib/mcp/account-provider.ts).
	const account = accountProviderOf(opts.tool, opts.args);
	if (account) {
		const { runToolOnAccount } = await import("./tools/ai-accounts");
		return runToolOnAccount(opts.tool, account, opts.args ?? {}, { userId: opts.userId, supabase: getServiceSupabase() });
	}
	const supabase = getServiceSupabase();
	// Work that reads or saves what is kept under a file's id: not on somebody else's file (lib/mcp/file-job-reach.ts).
	if (!opts.fileChecked) await assertFileJob(supabase, opts.userId, opts.tool, opts.args);
	// A cloned voice or a mesh is never built from a third-party provider's output (lib/media/provenance.ts).
	await refuseExcludedToolInputs(supabase, opts.userId, opts.tool, opts.args);
	// What a picture or a talking scene may not be asked to show, and how strictly a picture is checked
	// for nudity: before anything is queued, wherever it runs, a HighLevel workflow's too. A call on the
	// person's own AI account was answered above and has its own check (lib/generators/external-job.ts).
	if (opts.tool === "editor_animate_scene") {
		if (isChildRelatedScenePrompt(opts.args)) {
			throw new McpToolError("Child-related prompts are not allowed for video generation.", 400);
		}
	}
	if (opts.tool === "editor_generate_image" || opts.tool === "editor_compose_image") {
		if (isChildRelatedPrompt(String(opts.args?.prompt ?? ""))) {
			throw new McpToolError("Child-related prompts are not allowed for image generation.", 400);
		}
		opts = await stampNudenetStrict(supabase, opts);
	}
	// A HighLevel workflow's voice, render, transcription or AI media: its scope's own Hugging Face Space,
	// or a machine of its Clore or SaladCloud pool, by a stamp signed for this user
	// (lib/fleet/workflow-stamp.ts). Never a tab or our boxes. A pool is not one machine: not pinned.
	if (opts.args?.[WORKFLOW_MACHINE_ARG] !== undefined) {
		const target = workflowMachineOf(opts.args, opts.userId);
		if (!target) throw new McpToolError("This HighLevel workflow step's backend could not be confirmed. Run the step again.", 400);
		const args: Record<string, unknown> = { ...opts.args, __workerOnly: true };
		if (isWorkflowPoolId(target)) delete args.__instanceId;
		else args.__instanceId = target;
		delete args.instanceId;
		return enqueueForWorker(supabase, { ...opts, args }, "workflow-space");
	}
	// A workflow's writing that names its scope's key but no machine of that scope's own: refused
	// here, before anything is queued. It used to wait for the person's own Space or one of our
	// boxes; a workflow run never uses either (enqueueJob refuses it too).
	if (hasWorkflowKeyArg(opts.args)) throw new McpToolError(WORKFLOW_WRITING_NEEDS_MACHINE, 409);
	// The index or who-is-talking sent by name to the person's own cloud machine
	// (lib/fleet/own-machine-index.ts): held for it at enqueue (holdForOwnCloud), never a tab or our boxes.
	if (isOwnMachineJob(opts.tool, opts.args)) {
		return enqueueForWorker(supabase, { ...opts, args: { ...opts.args, __workerOnly: true } }, "own-machine-index");
	}
	// A room, bake or product model held for a tab to run on the person's Hugging Face, with no tab
	// of theirs open: their own cloud machine's page sends it instead (lib/fleet/own-machine-studio.ts).
	const studioHere = await studioOnOwnMachine(supabase, opts);
	if (studioHere) return enqueueForWorker(supabase, studioHere, "own-machine-studio");
	// A Run later call that carries where it runs (lib/mcp/scheduled-run-on.ts).
	if (opts.args?.[RUN_ON_ARG] !== undefined) opts = { ...opts, args: withPickedContainer(opts.args ?? {}) };
	// "Where work runs" (lib/compute/work-routes.ts): the row's model when the call names none, and
	// which of the person's own machines may take it, ahead of the site's backend.
	const genKind = generationKindForTool(opts.tool, opts.args);
	if (genKind) {
		const pref = await browserAiPreferenceFields(supabase, opts.userId, [...RUN_ORDER_FIELDS, ...ROW_MODEL_FIELDS, ...WHEN_DOWN_FIELDS]);
		opts = { ...opts, args: stampOwnMachines(opts.tool, withRowModel(opts.tool, opts.args ?? {}, pref), pref) };
		// D4: the row waits for the person's own machines (their choice, or the site is not in the
		// row) and none of those set up for this job is on. The server cannot hold the job for them
		// yet: it says so, and nothing runs on the site's backend. A row with no choice goes to the
		// site here, as before: the question is asked in the editor, where someone can answer it.
		if (whenDownFor(genKind, pref) === "wait" && opts.args?.__cloudGpu !== true && opts.args?.[RUN_ON_ARG] === undefined) {
			const down = ownMachinesDown(await loadMachinesFor(supabase, opts.userId), { userId: opts.userId, tool: opts.tool, args: opts.args }, Date.now());
			if (down) throw new McpToolError(runnersWaitMessage(down), 503);
		}
	}
	// A product's 3D model whose row (or the call's own `runOn: "hf"`) sends it to the person's Hugging
	// Face: held for a tab of theirs, which runs it on the studio Space with their sign-in and saves
	// the model to their own folder (lib/object/mesh-route.ts). With no tab open it waits its window.
	if (opts.tool === "editor_generate_product_mesh" && opts.meshRouted !== true && opts.args?.__instanceId === undefined) {
		const { heldMeshArgs, STUDIO_PRODUCT_MESH_TOOL } = await import("@/lib/object/mesh-route");
		const { productMeshRunner } = await import("@/lib/object/generate-mesh");
		const image = typeof opts.args?.image === "string" ? opts.args.image : typeof opts.args?.imageUrl === "string" ? opts.args.imageUrl : "";
		if ((await productMeshRunner(opts.userId, opts.args?.[RUN_ON_ARG], image)) === "tab") {
			const args = heldMeshArgs(opts.args ?? {});
			const dest = parseMeshDestination(args);
			if (dest.objectId || dest.name) {
				const ensured = await ensureMeshDestinationObject({ supabase, userId: opts.userId, objectId: dest.objectId, name: dest.name, photoUrl: /^https?:/i.test(image) ? image : null });
				args.objectId = ensured.objectId;
				delete args.name;
			}
			return dispatchBrowserJob({ ...opts, tool: STUDIO_PRODUCT_MESH_TOOL, args });
		}
	}
	// Set to the person's own GPU machine (any, the desktop app's or My GPU, lib/mcp/run-on-arg.ts):
	// it runs there or not at all, so a machine that is off is said now instead of the job going to
	// a cloud GPU on credits. A desktop or GPU pick carries `__ownMachines`, so only that kind counts.
	const machineOff = machinePickOff(opts.args?.[RUN_ON_ARG]);
	if (
		machineOff &&
		!ownMachineTakes(await loadMachinesFor(supabase, opts.userId), { userId: opts.userId, tool: opts.tool, args: opts.args }, "", Date.now())
	) {
		throw new McpToolError(machineOff, 503);
	}
	// A picture, an edit, a clip or a talking scene that nothing can make right now: this site runs
	// no cloud GPU for anyone, no machine of the person's is on for it and no tab of theirs is open
	// to send it to their Hugging Face. Said at once, where it used to wait an hour for a box that
	// this site does not have.
	// With a cloud machine of their own and a Hugging Face sign-in on the account, that machine's
	// page sends it to their Hugging Face studio instead (lib/fleet/own-machine-studio.ts).
	if (genKind && (await nothingCanGenerate(supabase, opts))) {
		const handed = await studioOnOwnMachine(supabase, opts, genKind);
		if (handed) return enqueueForWorker(supabase, handed, "own-machine-studio");
		if (NO_RUNNER_KINDS.has(genKind)) throw new McpToolError(NO_GENERATION_RUNNER, 503);
	}
	// Voiceovers (Where work runs → Voice, lib/compute/device-rows.ts): set to the cloud first, a cloud
	// editor runs it even when a tab of the person's is open; only on a plan with cloud processing.
	if (VOICE_TOOLS.has(opts.tool) && !(await lacksCloudCompute(opts.userId, opts.args))) {
		opts = { ...opts, args: withVoiceRow(opts.tool, opts.args ?? {}, await browserAiPreferenceField(supabase, opts.userId, "voiceInBrowser")) };
	}
	// A street interview goes to an interview box unless the call picked one of the person's own
	// runners (lib/mcp/run-on-arg.ts): those take it from a tab or their machine, or nothing does.
	const interviewPick = opts.args?.[RUN_ON_ARG];
	if (opts.tool === "editor_interview" && (interviewPick === undefined || interviewPick === "cloud")) {
		const machines = await machinesStillThere(supabase, await loadMachinesFor(supabase, opts.userId), (up) => liveInterviewComfyBox(up));
		const comfy = liveInterviewComfyBox(machines);
		if (!comfy) {
			throw new McpToolError(
				"Street Interview needs an interview 3090, and none is online.",
				503,
			);
		}
		opts = {
			...opts,
			args: {
				...opts.args,
				__instanceId: comfy.instanceId,
				// How many boxes could take a line: the worker fans the lines
				// out across them once the plate exists (interview-job.mjs).
				__parallelBoxes: liveInterviewComfyBoxes(machines).length,
			},
		};
		await nudgeWorkerOnline(opts);
		return enqueueForWorker(supabase, opts, "comfy-interview");
	}
	if (isDesktopOnlyTool(opts.tool)) {
		const devices = await onlineDeviceCapabilities(supabase, opts.userId);
		const desktop = devices.filter(
			(d) => d && d.headless !== true && d.isMobile !== true,
		);
		if (desktop.length === 0) {
			throw new McpToolError(desktopOnlyRefusal(opts.tool), 503);
		}
		opts = { ...opts, args: { ...opts.args, preferContainer: false } };
	}
	const offClore = staysOffClore(opts.tool, opts.args);
	const needsLanguageBox = LANGUAGE_WITHOUT_MODEL.has(opts.tool);
	// Where a transcription runs is the user's call (Settings → AI Models,
	// lib/mcp/where-work-runs.ts): box-first stamps it worker-only, and
	// browser-first and auto leave the tab its grace.
	const transcribeWhere = isSaladTranscribeTool(opts.tool)
		? transcribeRoute({
				preference: parseThreeWay(
					await browserAiPreferenceField(supabase, opts.userId, "transcribeInBrowser"),
				),
				workerOnly: opts.args?.__workerOnly === true,
			})
		: "tab";
	if (isSaladTranscribeTool(opts.tool) && transcribeWhere === "worker") {
		// A transcribe box takes it. The tab does not claim it.
		if (opts.args?.__workerOnly !== true) {
			opts = {
				...opts,
				args: { ...opts.args, __workerOnly: true },
			};
		}
		await nudgeWorkerOnline(opts);
		return enqueueForWorker(supabase, opts, "transcribe-box-first");
	}
	// (A HighLevel workflow's clip ideas and social copy never reach here: with its scope's own
	// editor machine they took the workflow branch above, and without one they were refused there.)
	// Social copy and clip ideas may run in the user's own tab when it holds a
	// suitable model and the preference (or an idle fleet) says so; the job then
	// takes the ordinary tab path below. See lib/mcp/language-route.ts.
	const languageInTab =
		needsLanguageBox && isQwen38TextTool(opts.tool)
			? await browserLanguageRoute(supabase, opts)
			: null;
	if (languageInTab) {
		opts = languageInTab;
	} else if (needsLanguageBox) {
		// Clip ideas and social copy have no local model. Left unpinned, so
		// whichever 9B editor polls next takes them and runs them in the person's
		// page there; with none up, the job waits, and where none can come it is
		// refused. An account's own AI key goes with the job as a one-job pass:
		// no prompt is answered here.
		if (isQwen38TextTool(opts.tool)) {
			const args: Record<string, unknown> = { ...opts.args };
			delete args.instanceId;
			delete args.__instanceId;
			opts = { ...opts, args };
			// No key of their own, no cloud worker on this site and no tab that could write it: the
			// person's own cloud machine answers with the 4B on its processor (own-machine-writing.ts).
			if (await ownMachineModelAnswers(supabase, opts.userId, opts.tool, args)) {
				console.log(`[mcp] ${opts.tool} is answered by the person's own cloud machine's own model`);
				opts = {
					...opts,
					args: { ...args, [OWN_MACHINE_LANGUAGE_ARG]: true, __workerOnly: true },
					idleTimeoutMs: Math.max(opts.idleTimeoutMs ?? 0, 30 * 60_000),
					hardCapMs: Math.max(opts.hardCapMs ?? 0, 3 * 60 * 60_000),
				};
			} else if (await nothingCanWrite(supabase, opts.userId, opts.tool, args)) {
				throw new McpToolError(noWriterMessage(opts.tool), 503);
			}
			await nudgeWorkerOnline(opts);
			return enqueueForWorker(supabase, opts, "browser-editor-9b");
		}
		if (isBrowserEditorTool(opts.tool)) {
			const editor = readyBrowserEditor(await loadMachinesFor(supabase, opts.userId), Date.now());
			if (editor) {
				opts = {
					...opts,
					args: { ...opts.args, __instanceId: editor.instanceId },
				};
				await nudgeWorkerOnline(opts);
				return enqueueForWorker(supabase, opts, "browser-editor-9b");
			}
		}
		return callerWritesLanguage(opts.tool);
	}
	if (opts.tool === "editor_animate_scene") {
		// Written on the job, so routing and the box's bundle check read the same
		// backend: s2v for every speaking scene (the box's runner has no other).
		const backend = defaultSceneBackend(opts.args ?? {});
		if (backend && backend !== String(opts.args?.backend ?? "").trim().toLowerCase()) {
			opts = { ...opts, args: { ...opts.args, backend } };
		}
	}
	if (opts.tool === "editor_generate_image") {
		const prompt = String(opts.args?.prompt ?? "");
		try {
			parseImageProvider(opts.args?.provider);
		} catch (e) {
			throw new McpToolError(
				e instanceof Error ? e.message : "Invalid provider",
				400,
			);
		}
		// Refused before a box spends anything: this tool draws from the prompt
		// alone, and a box that ignored the picture would pass for an edit.
		if (wantsImageEdit(opts.args)) throw new McpToolError(IMAGE_EDIT_IS_COMPOSE, 400);
		const style = typeof opts.args?.style === "string" ? opts.args.style : "";
		const shapeRaw = String(opts.args?.shape ?? "").trim().toLowerCase();
		const shape = (
			shapeRaw === "portrait" || shapeRaw === "landscape" || shapeRaw === "square"
				? shapeRaw
				: undefined
		) as ImageShape | undefined;
		const size = imageSizeForShape(shape);
		opts = {
			...opts,
			args: {
				...opts.args,
				...(style.trim() ? { prompt: styleIntoPrompt(prompt, style) } : {}),
				width: opts.args?.width ?? size.width,
				height: opts.args?.height ?? size.height,
			},
		};
		if (opts.args?.removeBackground === true) {
			opts = {
				...opts,
				args: { ...opts.args, provider: "comfy", removeBackground: true },
			};
		}
		// Always Comfy (it waits for a box); a plan without it is refused once its
		// free credits are spent. See lib/mcp/image-provider-rule.ts.
		const ruled = await applyImageProviderRule(supabase, opts);
		opts = ruled.opts;
		if (ruled.toWorker) {
			await nudgeWorkerOnline(opts);
			return enqueueForWorker(supabase, opts, ruled.toWorker);
		}
	}
	if (opts.tool === "editor_animate_image") {
		// Same rule: Wan on a box for an AI-generation plan, the tab's I2V or
		// parallax for a plan without one. `provider: "chrome"` keeps the tab
		// claim open (shouldStampComfyJob, isRunnableHere).
		const ruled = await applyImageProviderRule(supabase, opts);
		opts = ruled.opts;
		if (ruled.toWorker) {
			await nudgeWorkerOnline(opts);
			return enqueueForWorker(supabase, opts, ruled.toWorker);
		}
	}
	if (opts.tool === "editor_compose_image") {
		const backgroundImage =
			parseComposeImageUrls(
				typeof opts.args?.backgroundImage === "string"
					? [opts.args.backgroundImage]
					: [],
			)[0] ?? "";
		const images = parseComposeImageUrls(opts.args?.images).filter(
			(url) => url !== backgroundImage,
		);
		if (images.length < 1) {
			throw new McpToolError(
				backgroundImage
					? "Add at least one photo to pull onto the background."
					: "Pick at least one reference image.",
				400,
			);
		}
		const userPrompt = assertComposePrompt(String(opts.args?.prompt ?? ""));
		const poseRisk = classifyComposePoseRisk(userPrompt);
		const forceCompose = Boolean(opts.args?.forceCompose);
		// One photo is edited at its own size by default. Two or more people's
		// photos are one full-frame edit by default: kept at their own size they
		// are pasted whole onto a drawn background (job 021fb93a: two photos
		// floating on the wall of an empty hall), while the full-frame edit seats
		// both people in one scene (job bc34ba94). A background photo is the
		// place to put people on, so it keeps the same-size route.
		const keepScene = composeKeepsScene(opts.args?.keepScene, images.length, Boolean(backgroundImage));
		// The pose deferral is about one person re-posed from one photo.
		if (shouldDeferComposeForPose(poseRisk) && !forceCompose && !keepScene && images.length < 2) {
			return enrichToolResult("editor_compose_image", {
				ok: false,
				skipped: "pose-change",
				error: composePoseDeferMessage(poseRisk),
				composePoseRisk: poseRisk,
			});
		}
		const skipBodyLock =
			keepScene ||
			Boolean(opts.args?.skipComposeBodyLock) ||
			shouldSkipComposeBodyLock(userPrompt);
		const prompt = composePromptWithRefs(userPrompt, images.length || 1, {
			skipBodyLock,
			keepScene,
		});
		const explicitW = Number(opts.args?.width) || 0;
		const explicitH = Number(opts.args?.height) || 0;
		const reframeBackground = Boolean(backgroundImage) && explicitW > 0 && explicitH > 0;
		const sceneFields = keepScene
			? await keepSceneComposeFields({
					read: readComposeImage,
					prompt: userPrompt,
					imageUrl: (backgroundImage || images[0]) ?? "",
					targetWidth: reframeBackground
						? explicitW
						: backgroundImage
							? undefined
							: Number(opts.args?.width) || undefined,
					targetHeight: reframeBackground
						? explicitH
						: backgroundImage
							? undefined
							: Number(opts.args?.height) || undefined,
				})
			: null;
		if (sceneFields && backgroundImage && !reframeBackground) {
			delete sceneFields.extendFrame;
		}
		const removeBackground = opts.args?.removeBackground === true;
		const skipLightning = Boolean(opts.args?.skipLightning);
		const negative = String(opts.args?.negativePrompt ?? "").trim();
		const lightingNeg = negative.includes("sepia")
			? negative
			: negative
				? `${negative}, ${COMPOSE_LIGHTING_NEGATIVE}`
				: COMPOSE_LIGHTING_NEGATIVE;
		opts = {
			...opts,
			args: {
				...opts.args,
				images,
				prompt: sceneFields?.prompt ?? prompt,
				...(sceneFields ?? {}),
				...(backgroundImage
					? { backgroundImage, reframePlate: reframeBackground }
					: {}),
				...(removeBackground ? { removeBackground: true } : {}),
				negativePrompt: lightingNeg,
				skipComposeBodyLock: skipBodyLock,
				composePoseRisk: poseRisk,
				// Do not stamp denoise/steps/cfg. klein ignores cfg/denoise and caps
				// steps at 8; skipLightning is forwarded only for old recipes.
				...(skipLightning ? { skipLightning: true } : {}),
			},
		};
		await nudgeWorkerOnline(opts);
		return enqueueForWorker(supabase, opts, "compose");
	}
	if (opts.tool === "set_generate_room") {
		opts = {
			...opts,
			idleTimeoutMs: opts.idleTimeoutMs ?? 20 * 60_000,
			hardCapMs: opts.hardCapMs ?? 22 * 60_000,
		};
		await nudgeWorkerOnline(opts);
		return enqueueForWorker(supabase, opts, "sidecar");
	}
	if (opts.tool === "object_bake_blender" || opts.tool === "object_edit_mesh") {
		opts = {
			...opts,
			idleTimeoutMs: opts.idleTimeoutMs ?? 3 * 60_000,
			hardCapMs: opts.hardCapMs ?? 4 * 60_000,
		};
		await nudgeWorkerOnline(opts);
		return enqueueForWorker(supabase, opts, "sidecar");
	}
	// Card meaning vectors go to a tab of the person's own and nowhere else
	// (embedCardsTabRoute). The face/object/text index, sentence windows and their search (CLIP),
	// a media_understand (the scene timeline too) and scene captions may run in
	// a strong desktop tab when the preference (or an idle fleet, or a plan
	// without cloud processing) says so; they then take the ordinary tab path below.
	const onOwnMachine = (await ownMachineAsk(supabase, opts)) ?? (await ownMachineCards(supabase, opts));
	if (onOwnMachine) return enqueueForWorker(supabase, onOwnMachine, "own-machine-ask");
	const indexInTab = isEmbedCardsTool(opts.tool)
		? embedCardsTabRoute(opts)
		: opts.tool === "source_index_vision" ||
				opts.tool === "source_index_segments" ||
				opts.tool === "source_search_vision" ||
				opts.tool === "source_index_speakers"
			? await browserIndexRoute(supabase, opts)
			: opts.tool === "source_index_moments" || opts.tool === "media_understand" || opts.tool === "queue_qc_render" || opts.tool === "editor_compare_media"
				? await browserUnderstandRoute(supabase, opts)
				: null;
	if (indexInTab) {
		opts = indexInTab;
	} else if (
		opts.tool === "queue_qc_render" ||
		opts.tool === "editor_compare_media" ||
		opts.tool === "media_understand" ||
		opts.tool === "source_index_moments" ||
		opts.tool === "source_index_vision" ||
		opts.tool === "source_index_segments" ||
		opts.tool === "source_search_vision" ||
		// Who is talking: CPU on a vision box, unless the tab was offered it above.
		opts.tool === "source_index_speakers"
	) {
		opts = {
			...opts,
			idleTimeoutMs: opts.idleTimeoutMs ?? 8 * 60_000,
			hardCapMs: opts.hardCapMs ?? 10 * 60_000,
		};
		await nudgeWorkerOnline(opts);
		return enqueueForWorker(supabase, opts, "sidecar");
	}
	if (isLlmLongJobTool(opts.tool)) {
		opts = {
			...opts,
			idleTimeoutMs: opts.idleTimeoutMs ?? LLM_STALE_AFTER_MS,
			hardCapMs: opts.hardCapMs ?? LLM_STALE_AFTER_MS + 60_000,
		};
	}
	// A batch add (items[], up to 60 files fetched and imported one after the
	// other) outlasts the 285 s default; it reports progress per item, so the
	// idle limit still catches a tab that stopped.
	if (opts.tool === "editor_add_media" && Array.isArray(opts.args?.items)) {
		opts = { ...opts, hardCapMs: opts.hardCapMs ?? 12 * 60_000 };
	}
	// A render of a saved template: its session's pages save it first, before
	// any routing, so wherever the render then runs it is the up-to-date copy.
	opts = await saveTemplateSessionFirst(supabase, opts);
	const idleMs = opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
	const hardCapMs = opts.hardCapMs ?? HARD_CAP_MS;

	// An editor session lives in ONE realm's memory, so every call after the first
	// goes to the realm holding *that template*. See lib/mcp/editor-session.ts.
	let pinnedSession: EditorSession | null = null;
	let pinnedDevice: string | null = null;
	// This call reloads a parked session from its saved template, so whatever the
	// client remembers from before (clip and track ids, unsaved edits) may be gone.
	let wokeFromSave = false;
	// Said in a session start's result when it opened on a cloud editor because
	// no page of the user's could (the caller learns where its session lives).
	let startedOnCloudNote: string | null = null;
	if (startsEditorSession(opts.tool)) {
		// A start that names a box (worker_use) or asks for the container must not
		// fall to the user's tab: the pin below skips the prefer-container branch.
		// Both are decided before the session row exists, so a refusal leaves no
		// session behind for the sweep.
		const named = await sessionStartHost(supabase, opts);
		const pageless = named?.host ? null : await sessionStartWithoutPage(supabase, opts);
		const start = named?.host ? named : pageless?.host ? { host: pageless.host, args: pageless.args } : null;
		const host = start?.host ?? null;
		startedOnCloudNote = pageless?.note ?? null;
		pinnedSession = await openEditorSession({
			supabase,
			userId: opts.userId,
			templateId: readArg(opts.args, "templateId"),
			pipelineId: readArg(opts.args, "pipelineId"),
			mcpClientId: opts.mcpClientId ?? null,
		});
		if (pinnedSession) {
			// Deliberately no __deviceId: any realm may take the open, and whichever
			// claims it records itself on the session row (see /api/mcp/jobs).
			opts = { ...opts, args: { ...opts.args, __sessionId: pinnedSession.id } };
		}
		if (host) {
			opts = {
				...opts,
				args: { ...opts.args, ...(start?.args ?? {}), __instanceId: host, __workerOnly: true },
			};
		} else if (startedOnCloudNote) {
			// No page of this user's can open the session. waitForTerminal hands
			// an unclaimed start to the worker after two silent minutes; with
			// nobody there to claim it, that wait buys nothing, so hand it over
			// now, the same way (`__workerOnly`, then wake a worker).
			opts = { ...opts, args: { ...opts.args, __workerOnly: true } };
			void nudgeWorkerOnline(opts);
		}
	} else if (isEditorSessionTool(opts.tool)) {
		const resolved = await resolveEditorSession({
			supabase,
			userId: opts.userId,
			mcpClientId: opts.mcpClientId ?? null,
			sessionId: readArg(opts.args, "sessionId"),
			templateId: readArg(opts.args, "templateId"),
		});
		pinnedSession = resolved.session;
		if (pinnedSession) {
			// The session id is the *durable* pin: a hibernated session wakes in a
			// different realm, so a device stamped now could never be claimed. The
			// device rides along only while the session is live, as a fast path.
			pinnedDevice = pinnedSession.realmOnline ? pinnedSession.deviceId : null;
			if (!pinnedSession.realmOnline) {
				await requireSessionWake(supabase, opts, pinnedSession);
				wokeFromSave = !startsEditorSession(opts.tool);
			}
			opts = {
				...opts,
				args: {
					...opts.args,
					__sessionId: pinnedSession.id,
					...(pinnedDevice ? { __deviceId: pinnedDevice } : {}),
					...(pinnedSession.templateId
						? { __wakeTemplateId: pinnedSession.templateId }
						: {}),
				},
			};
		} else {
			// No session registry row yet (a tab from before this shipped, or a flow
			// that never called editor_begin). Fall back to the device that claimed
			// the last editor call — the pre-registry behavior.
			pinnedDevice = await resolveEditorSessionDevice(supabase, opts.userId);
			if (pinnedDevice) {
				const presence = await getDevicePresence(
					supabase,
					opts.userId,
					pinnedDevice,
				);
				if (!presence.online) {
					throw new McpToolError(
						editorSessionLostMessage({
							deviceId: pinnedDevice,
							lastSeenAt: presence.lastSeenAt,
						}),
						503,
					);
				}
				opts = { ...opts, args: { ...opts.args, __deviceId: pinnedDevice } };
			}
		}
	}
	// A render belonging to a *background* session does not run in that session's
	// realm. Hidden session realms are same-origin iframes: they share one renderer
	// process (and its main thread) with the tab the user is looking at, so a
	// minutes-long encode there would stall the visible editor. The worker has a
	// page per session and a process to itself, so that is where it goes.
	if (
		pinnedSession &&
		pinnedSession.surface === "iframe" &&
		isRenderLaneTool(opts.tool)
	) {
		if (!pinnedSession.templateId) {
			throw new McpToolError(
				`This editor session has never been saved, so there is no template for the worker to render. Call editor_save_template first, then retry ${opts.tool}.`,
				409,
			);
		}
		// The device pin is the iframe; keeping it would stop the worker claiming the
		// job. The session pin stays so the worker opens the right template.
		const workerArgs = { ...opts.args };
		delete workerArgs.__deviceId;
		opts = { ...opts, args: workerArgs };
		await nudgeWorkerOnline(opts, pinnedSession);
		return enqueueForWorker(
			supabase,
			opts,
			"a background editor session renders on the worker",
		);
	}

	// Either kind of pin means "this call belongs to one realm's memory".
	const pinned = pinnedSession != null || pinnedDevice != null;

	// Decide the initial execution surface. A pinned session skips this entirely:
	// the worker has its own empty store, so routing the edit there would apply it
	// to the wrong project — and we already know the pinned device is online.
	const workerOnly = false;
	// A tab being open is not the same as a tab being able. Resolved before the
	// branch below so the condition stays readable; skipped entirely for a pinned
	// session, whose project only exists in its own tab, and when the caller has
	// explicitly opted out of the container.
	const capabilityRoute =
		!pinned && isContainerFallbackEnabled() && opts.args?.preferContainer !== false
			? await resolveCapabilityRoute(supabase, opts)
			: null;

	// A session that authored on the worker exports on the worker. Checked only
	// for the handful of tools that follow a session — everything else is either
	// pinned already or genuinely device-independent. See followsEditorSession.
	// Checked ahead of the capability route below: a session that lives on the
	// worker has to export there whatever the asking device can do.
	// A render of a saved template follows that template's own live session
	// when it has one, and otherwise the user's newest editor claim as before.
	const sessionOnWorker =
		!pinned &&
		followsEditorSession(opts.tool) &&
		isContainerFallbackEnabled() &&
		opts.args?.preferContainer !== false &&
		((await templateSessionOnWorker(supabase, opts)) ??
			(await isEditorSessionOnWorker(supabase, opts.userId)));

	// The capability route used to apply only to Clore tools, and every render
	// and editor tool is off Clore, so a weak or mobile device kept getting them.
	// When no capable box exists this stays null and the tab still gets a try.
	const capableElsewhere =
		!pinned &&
		!sessionOnWorker &&
		offClore &&
		capabilityRoute &&
		!shouldPreferContainer({ userId: opts.userId, tool: opts.tool, args: opts.args })
			? await routeOffCloreForCapability(supabase, opts, capabilityRoute)
			: null;

	// A tab holding another template's session, saved and parked for this render
	// when no other page of theirs could take it (parkedForRender).
	const parking: RenderParking = { stamp: null, note: "" };
	if (pinned) {
		// Falls through to the enqueue loop below, stamped with __sessionId
		// (and __deviceId when the holding realm is live right now).
	} else if (shouldPreferContainer({ userId: opts.userId, tool: opts.tool, args: opts.args })) {
		// Chrome prefers the user's tab. This branch is the explicit container
		// opt-in: a browser video editor image. Not Clore.
		const alreadyPinned =
			typeof opts.args?.__instanceId === "string" &&
			opts.args.__instanceId.trim().length > 0;
		if (offClore && !alreadyPinned) {
			const onEditor = await enqueueOnBrowserEditor(supabase, opts);
			if (onEditor) return onEditor;
			// The caller ruled the tab out (its encoder or model came up short), so
			// falling through to it would claim the job on the device that asked
			// for help. Say nothing can run it instead.
			if (opts.args?.__workerOnly === true) {
				throw new McpToolError(
					"No cloud editor is online to run this.",
					503,
				);
			}
			if (!(await waitForOnlineSession(supabase, opts.userId))) {
				throw new McpToolError(
					"No connected browser or browser video editor. This does not run on Clore.",
					503,
				);
			}
		} else {
			await nudgeWorkerOnline(opts);
			return enqueueForWorker(supabase, opts, "prefer-container");
		}
	} else if (tabPickMissing(opts.args?.[RUN_ON_ARG])) {
		// A Run later call set to the person's browser (lib/mcp/scheduled-run-on.ts):
		// queued for a tab of theirs, stamped `__tabOnly` so no box is shown it.
		// With none open it waits its idle window and fails saying so.
	} else if (sessionOnWorker) {
		await nudgeWorkerOnline(opts, pinnedSession);
		return enqueueForWorker(
			supabase,
			opts,
			"this editor session is running on the worker",
		);
	} else if (!offClore && capabilityRoute) {
		await nudgeWorkerOnline(opts);
		return enqueueForWorker(supabase, opts, capabilityRoute);
	} else if (capableElsewhere) {
		return capableElsewhere;
	} else if (
		!(await waitForOnlineSession(supabase, opts.userId, 6, 1_000, {
			tool: opts.tool,
			args: opts.args,
		})) &&
		!(await parkedForRender(supabase, opts, parking))
	) {
		// Why no page of theirs takes it, for the caller: no tab, the only tab
		// has the editor on screen, holds another session, is a phone…
		const wait = await pageWaitFor(supabase, opts.userId, opts.tool, opts.args);
		if (offClore && isBrowserEditorTool(opts.tool, opts.args)) {
			// A plan without cloud processing hears it now, with what to do, rather
			// than from the box scheduler's refusal a poll later.
			// A render whose session was not saved first says why (lib/mcp/save-first.ts),
			// and so does a tab asked to park its session that did not.
			const unsaved = `${savedFirstRefusalNote(opts.args?.__savedFirst)}${parking.note}`;
			if (await cloudEditorRefusesUser(supabase, opts)) {
				throw new McpToolError(`${noPageRefusal(wait, "plan")}${unsaved}`, 402);
			}
			const onEditor = await enqueueOnBrowserEditor(supabase, opts, pageWaitSentence(wait));
			if (onEditor) return onEditor;
			throw new McpToolError(`${noPageRefusal(wait, "none")}${unsaved}`, 503);
		}
		if (
			offClore ||
			shouldUseContainerFallback({ userId: opts.userId, tool: opts.tool, args: opts.args })
		) {
			void nudgeWorkerOnline(opts, pinnedSession);
			return enqueueForWorker(
				supabase,
				opts,
				`no browser session: ${pageWaitSentence(wait)}`,
			);
		}
		throw new McpToolError(
			`No connected browser session. Open the app in your browser (signed in to your account) so this tool can run, then try again. (Why: ${pageWaitSentence(wait)}.)`,
			503,
		);
	}
	// The tab parked its session for this render: queued as any render, for it to take.
	if (parking.stamp) opts = { ...opts, args: { ...opts.args, __parkedSession: parking.stamp } };

	let attempt = 0;
	let lastError = "Browser tool failed";
	let retryClaimed = false;
	while (true) {
		const { jobId } = await enqueueJob(supabase, opts, { workerOnly, attempt });
		opts.onEnqueued?.(jobId);

		const outcome = opts.handoff
			? await awaitHandoff(supabase, jobId, opts)
			: await waitForTerminal(supabase, jobId, opts, idleMs, hardCapMs);

		// Enrich here rather than per handler: this is the one funnel every browser
		// tool's result passes through, so a new tool gets its nextStep chain without
		// having to remember to add one.
		if (outcome.kind === "done") {
			if (pinnedSession) {
				await recordEditorSessionOutcome({
					supabase,
					userId: opts.userId,
					tool: opts.tool,
					session: pinnedSession,
					result: outcome.result,
				});
			}
			let finished: unknown = await finalizeGenerateImageResult({
				supabase,
				userId: opts.userId,
				tool: opts.tool,
				args: opts.args,
				result: outcome.result ?? { ok: true },
				jobId,
			});
			// A saved-template render says it rendered the saved copy, and names
			// the open session whose unsaved edits it does not show.
			finished = await markSavedTemplateRender(supabase, opts.userId, opts.tool, opts.args, finished);
			if (startedOnCloudNote && finished && typeof finished === "object") {
				finished = { ...finished, openedOn: "cloud editor", openedOnNote: startedOnCloudNote };
			}
			return wokeFromSave && finished && typeof finished === "object"
				? { ...finished, sessionResumed: SESSION_RESUMED_NOTE }
				: finished;
		}
		if (outcome.kind === "running") return outcome.handle;

		// Errored. Retry on the worker if the failure looks environmental and we
		// have retries left and the fallback is available.
		lastError = outcome.error;
		// Honor preferContainer:false — don't silently bounce local-only jobs to
		// Salad after a wrong-pipeline / tab mismatch (that hid the real error and
		// produced black encodes while the user's browser sat idle).
		const transcribeCloudRetry =
			isSaladTranscribeTool(opts.tool) &&
			!/is required\b/i.test(outcome.error) &&
			!/\bnot found\b/i.test(outcome.error);
		// "Not now" to a download on a plan without cloud processing: the no stands.
		const declinedStays = await declinedDownloadEndsJob(outcome.error, () =>
			lacksCloudCompute(opts.userId, opts.args),
		);
		if (
			!declinedStays &&
			!pinned &&
			offClore &&
			attempt < CONTAINER_MAX_RETRIES &&
			isRetryableBrowserError(outcome.error)
		) {
			// Claimed before enqueuing so the drain in /api/worker/pending cannot
			// retry it too, and pointed at the retry so pollers can follow it.
			if (!(await claimRetry(supabase, jobId))) return retriedElsewhereHandle(jobId, opts.tool);
			retryClaimed = true;
			// A plan without cloud processing: the box gate refuses a cloud
			// editor's retry a poll later, as a job that "can't run in your
			// browser tab". Say what failed and why there is no retry, now.
			if (isBrowserEditorTool(opts.tool, opts.args) && (await cloudEditorRefusesUser(supabase, opts))) {
				const wait = await pageWaitFor(supabase, opts.userId, opts.tool, opts.args);
				const refusal = cloudRetryRefusal(outcome.error, wait);
				// On the row too: a caller already holding the poll handle reads it there.
				await supabase
					.from("mcp_jobs")
					.update({ error: refusal, updated_at: new Date().toISOString() })
					.eq("id", jobId)
					.eq("status", "error");
				throw new McpToolError(refusal, 402);
			}
			const onEditor = await enqueueOnBrowserEditor(supabase, opts);
			if (onEditor) {
				await markRetried(supabase, jobId, onEditor);
				return onEditor;
			}
		}
		if (
			// A pinned editor session cannot be retried elsewhere: the project it
			// edits only exists in the pinned realm. Chrome falls back to a
			// browser video editor image, not Clore.
			!declinedStays &&
			!pinned &&
			attempt < CONTAINER_MAX_RETRIES &&
			((!offClore &&
				shouldUseContainerFallback({
					userId: opts.userId,
					tool: opts.tool,
					args: opts.args,
				}) &&
				isRetryableBrowserError(outcome.error)) ||
				transcribeCloudRetry)
		) {
			// Someone else (the drain, a poll) already took this retry: one job
			// retried by three of them is how one call saved three templates.
			if (!retryClaimed && !(await claimRetry(supabase, jobId))) {
				return retriedElsewhereHandle(jobId, opts.tool);
			}
			attempt += 1;
			opts.onProgress?.({
				phase: "retry",
				message: isSaladTranscribeTool(opts.tool)
					? "Local transcription failed — continuing in the cloud…"
					: "First attempt failed — retrying on the cloud render worker…",
			});
			// Always (re)bind the worker to THIS job's pipeline before retrying: the
			// failure may be that the surface that ran it (a tab, or an already-online
			// worker context) had a *different* pipeline's Generate section mounted.
			// nudgeWorkerOnline → ensure({pipelineId}) re-navigates the context to the
			// job's pipeline; it's idempotent when already bound correctly. Hand to the
			// durable queue so the (possibly re-navigating) worker claims it cleanly.
			void nudgeWorkerOnline(opts, pinnedSession);
			const retry = await enqueueForWorker(supabase, opts, "retry after browser failure");
			await markRetried(supabase, jobId, retry);
			return retry;
		}

		throw new McpToolError(wokeFromSave ? `${lastError} ${SESSION_RESUMED_NOTE}` : lastError, 500);
	}
}
