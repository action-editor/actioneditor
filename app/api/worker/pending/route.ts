import { ownKeyGrantForJob } from "@/lib/llm/own-keys/job-pass";
import { holdForOwnCloud } from "@/lib/fleet/own-cloud";
import { withSpaceBorrowers } from "@/lib/fleet/shared-space";
import { ownMachineTakes } from "@/lib/fleet/own-gpu";
import type { AppRequest } from "@/src/web/http";
import { mintArtifactUploadUrl, mintAuthorizeUrl } from "@/lib/fleet/authorize";
import { claimV2Configured, claimV2ReplyFor, loadRunnerMachine } from "@/lib/fleet/claim-v2-flags";
import { parseFleetEnv } from "@/lib/fleet/env";
import { type ImageFamily, parseImageFamily } from "@/lib/fleet/image-family";
import {
	failRefusedJobs,
	gateFleetUsers,
	splitFleetJobs,
} from "@/lib/fleet/entitlement-gate";
import { studioJobCanRunAgain } from "@/lib/fleet/own-machine-studio";
import { dropDeadPin } from "@/lib/fleet/retry-pin";
import { workerRetryArgs, workerRetryPlace } from "@/lib/mcp/job-staleness";
import { tabVisionFallback } from "@/lib/mcp/vision-fallback";
import {
	busyVisionSince,
	EDITOR_VISION_STAMP,
	EDITOR_VISION_STAMP_AT,
	EDITOR_VISION_TOOLS,
	editorChromeSees,
	shouldStampEditorVision,
} from "@/lib/fleet/editor-vision-fallback";
import {
	isQwen38TextTool,
	isSidecarTool,
	shouldStampComfyJob,
	isPageLanguageTool,
	textJobUsesEditorPage,
} from "@/lib/fleet/features";
import {
	applyOccupancyUpdates,
	loadMachines,
	loadOccupancy, isLlmOnlyNotes } from "@/lib/fleet/registry";
import { browserExportInProgress } from "@/lib/fleet/editor-slots";
import { assignForInstance } from "@/lib/fleet/scheduler";
import {
	filterForMachine,
	filterRowsForMachine,
	isUserOwnedMachine,
	machineMayServeUser,
	workflowHereFor,
	type OwnerMachine,
} from "@/lib/fleet/machine-owner";
import type { MachineView, PendingJob } from "@/lib/fleet/types";
import { authorizedWorkerRequest } from "@/lib/fleet/worker-auth";
import {
	clipJobReadyAfterVision,
	SPAN_TIMELINE_ARG,
	visionGaveUpArgs,
	visionWaitJobId,
} from "@/lib/fleet/vision-wait";
import { writeWorkerHeartbeat } from "@/lib/fleet/worker-heartbeat";
import { assignedJobMessage } from "@/lib/mcp/job-progress";
import { workerRuntimePendingFields } from "@/lib/fleet/worker-runtime-pack";
import { isPinnedToRealm, liveOnOtherBox, pinnedToOtherBox } from "@/lib/mcp/editor-session";
import { maxSessionPagesPerUser } from "@/lib/mcp/editor-session-lifecycle";
import {
	isBlockedByPrerequisite,
	jobQueueItemFromRow,
	type JobQueueItem,
} from "@/lib/mcp/job-queue";
import { CONTAINER_MAX_RETRIES } from "@/lib/mcp/fallback-policy";
import {
	type HeldSession,
	heldSessionsByUser,
	leftToWorkerPage,
	needsPipelinePage,
	PAGE_RUNNER_COLUMNS,
	type PageRow,
	pendingCoverage,
} from "@/lib/mcp/page-runner";
import { TEMPLATE_LOADING_RENDER_TOOLS } from "@/lib/mcp/visible-editor";
import { EDITOR_REALM_PRESENCE_TOPIC } from "@/lib/editor/realm-presence";
import { mayRunAgain } from "@/lib/mcp/retry-chain";
import { declinedDownloadEndsJob } from "@/lib/mcp/retryable";
import { studioRetryArgs } from "@/lib/mcp/studio-session";
import { lacksCloudCompute } from "@/lib/mcp/vision-tab-route";
import { stampCloneAudioUrls } from "@/lib/mcp/stamp-clone-audio";
import { loadTranscribeResume } from "@/lib/fleet/transcribe-persist";
import {
	isSaladVisionTool,
	orphanSaladJobs,
	type RunningJobRow,
	SALAD_VISION_TOOLS,
} from "@/lib/fleet/vision-replica";
import { withSavedVisionResume } from "@/lib/source/vision/saved-resume";
import { reindexToken } from "@/lib/source/vision/reindex";
import { SALAD_TRANSCRIBE_TOOLS } from "@/lib/fleet/transcribe-replica";
import {
	BROWSER_EDITOR_NAMED_EDIT_TOOLS,
	BROWSER_EDITOR_SESSION_TOOLS,
	editorScanKeepsRow,
	editorToolsHeldByComfy,
	mergePendingScanRows,
	PENDING_SCAN_LIMIT,
	PENDING_SCAN_UNFILTERED_LIMIT,
	pendingScansForMachine,
} from "@/lib/fleet/pending-scan";
import { getServiceSupabase } from "@/lib/supabase/service";
import { runUpkeepSoon } from "@/lib/fleet/upkeep";
import { laneForTool } from "@/lib/mcp/job-lanes";

/**
 * GET /api/worker/pending
 *
 * The fleet's only scheduler. Returns chrome users (with a pre-minted
 * authorizeUrl), comfyJobs the Chrome page must not claim, and backgroundUsers.
 * Occupancy leases live in worker_user_assignments. yield:true even when full.
 */

const PRESENCE_WINDOW_MS = 90_000;
const WORKER_USER_AGENT = "salad-headless-worker";
/** What the coverage rule reads (lib/mcp/page-runner.ts), plus the worker-connect stamp. */
const PENDING_PRESENCE_COLUMNS = `${PAGE_RUNNER_COLUMNS}, connected_at`;
const GRACE_MS = 15_000;
/**
 * A vision index the relay offered to the user's tab (`__browserIndex`) waits
 * longer: a tab busy with other work asks for jobs late, and a 15 s grace
 * would hand a deliberately tab-first job to a box.
 */
const BROWSER_INDEX_GRACE_MS = 45_000;
const STALLED_MS = 120_000;
const JOB_SCAN_LIMIT = PENDING_SCAN_UNFILTERED_LIMIT;

type PendingRow = {
	id: string;
	user_id: string;
	tool: string;
	args: unknown;
	created_at: string;
	queue_position: number | null;
};

function pendingBacklog(supabase: ServiceClient) {
	return supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, args, created_at, queue_position")
		.eq("status", "pending")
		.order("queue_position", { ascending: true, nullsFirst: false })
		.order("created_at", { ascending: true });
}

async function dropClipsWaitingOnVision<T extends { id?: unknown; args?: unknown }>(
	supabase: ServiceClient,
	jobs: T[],
): Promise<T[]> {
	const waitIds = [
		...new Set(
			jobs
				.map((job) => visionWaitJobId((job.args ?? {}) as Record<string, unknown>))
				.filter((id): id is string => !!id),
		),
	];
	if (waitIds.length === 0) return jobs;
	const { data } = await supabase
		.from("mcp_jobs")
		.select("id, status, args")
		.in("id", waitIds);
	const byId = new Map(
		(data ?? []).map((row) => [
			String(row.id),
			{
				status: String(row.status ?? ""),
				optional: (row.args as Record<string, unknown> | null)?.[SPAN_TIMELINE_ARG] === true,
			},
		]),
	);
	const out: T[] = [];
	for (const job of jobs) {
		const args = (job.args ?? {}) as Record<string, unknown>;
		const wait = visionWaitJobId(args);
		if (!wait) {
			out.push(job);
			continue;
		}
		const seen = byId.get(wait);
		const status = seen ? seen.status : null;
		if (!clipJobReadyAfterVision(args, status, { optional: seen?.optional === true })) continue;
		// Done, failed or gone: the run reads it. Still running past the span
		// wait: the run stops waiting and scores with the frames it has.
		if (status !== null && status !== "done" && status !== "error") {
			const next = visionGaveUpArgs(args);
			const { error } = await supabase
				.from("mcp_jobs")
				.update({ args: next })
				.eq("id", String(job.id ?? ""))
				.eq("status", "pending")
				.eq("args->>__visionWait", wait);
			if (error) {
				console.warn("[pending] could not end a span timeline wait", job.id, error.message);
				continue;
			}
			console.log(`[pending] ${String(job.id)} stops waiting on span timeline ${wait}`);
			(job as { args?: unknown }).args = next;
		}
		out.push(job);
	}
	return out;
}

/** Task type first, then the oldest rows of that type. */
async function scanPendingBacklog(
	supabase: ServiceClient,
	machine: { imageTag: string | null; imageFamily?: ImageFamily | null; llmTier?: string | null },
	opts: { userOwned?: boolean } = {},
): Promise<{ data: PendingRow[] | null; error: { message: string } | null }> {
	const scans = pendingScansForMachine(machine, opts);
	if (scans.length === 1 && scans[0]?.kind === "all") {
		const { data, error } = await pendingBacklog(supabase).limit(JOB_SCAN_LIMIT);
		return { data: (data ?? null) as PendingRow[] | null, error };
	}
	const chunks: PendingRow[] = [];
	for (const scan of scans) {
		if (scan.kind === "tools") {
			const { data, error } = await pendingBacklog(supabase)
				.in("tool", [...scan.tools])
				.limit(PENDING_SCAN_LIMIT);
			if (error) return { data: null, error };
			chunks.push(...((data ?? []) as PendingRow[]));
			continue;
		}
		if (scan.kind === "editor") {
			const exclude = editorToolsHeldByComfy();
			const [{ data: prefixed, error: prefixError }, { data: named, error: namedError }] =
				await Promise.all([
					pendingBacklog(supabase)
						.like("tool", "editor_%")
						.not("tool", "in", `(${exclude.join(",")})`)
						.limit(PENDING_SCAN_LIMIT),
					pendingBacklog(supabase)
						.in("tool", [...BROWSER_EDITOR_NAMED_EDIT_TOOLS, ...BROWSER_EDITOR_SESSION_TOOLS])
						.limit(PENDING_SCAN_LIMIT),
				]);
			if (prefixError) return { data: null, error: prefixError };
			if (namedError) return { data: null, error: namedError };
			chunks.push(
				...mergePendingScanRows([
					...((prefixed ?? []) as PendingRow[]),
					...((named ?? []) as PendingRow[]).filter(editorScanKeepsRow),
				]).slice(0, PENDING_SCAN_LIMIT),
			);
		}
	}
	return { data: mergePendingScanRows(chunks), error: null };
}

const ERROR_LOOKBACK_MS = 30 * 60_000;
const MAX_RETRY_ENQUEUES = 25;

type ServiceClient = ReturnType<typeof getServiceSupabase>;

/** An editor session the box should hold a page open for. */
interface WorkerEditorSession {
	userId: string;
	sessionId: string;
	templateId: string | null;
	pipelineId: string | null;
	authorizeUrl: string;
	/**
	 * The same sign-in with no session in it: what the box opens the person's
	 * ordinary page with when this session is the first thing it opens for them.
	 */
	contextAuthorizeUrl: string | null;
}

/**
 * Sessions with queued work that live on *this fleet* rather than in a browser.
 *
 * Only `surface = 'worker'` rows qualify: a session held by a user's own tab must
 * keep its project where it is, and opening a second copy on the box would be the
 * cross-template contamination the session registry exists to prevent. The
 * surface is recorded by whichever realm claimed the session's work — a worker
 * page is the only realm that reports an instance id.
 */
async function workerEditorSessions(
	supabase: ServiceClient,
	opts: {
		sessionIds: string[];
		/**
		 * Session jobs handed to the box. Their surface is still the browser, but the
		 * browser never claimed them, so the page this opens is what runs them.
		 */
		workerStartSessionIds?: ReadonlySet<string>;
		/**
		 * Sessions with a job naming this box (`__instanceId`). Only a page here can
		 * claim it, so the session is offered here even while another box's page
		 * holds it live (that page refuses the job and cannot park while it waits).
		 */
		pinnedHereSessionIds?: ReadonlySet<string>;
		appBaseUrl: string;
		instanceId: string;
		/**
		 * Whose sessions this machine may open (lib/fleet/machine-owner.ts). A
		 * session's authorize URL signs its owner in, so a machine dedicated to
		 * someone is offered theirs only.
		 */
		owner: OwnerMachine;
		/** RAM the box reported, which bounds how many pages it can hold per user. */
		ramGb?: number | null;
	},
): Promise<WorkerEditorSession[]> {
	const startIds = opts.workerStartSessionIds ?? new Set<string>();
	if ((opts.sessionIds.length === 0 && startIds.size === 0) || !opts.appBaseUrl) {
		return [];
	}
	const ids = [...new Set([...opts.sessionIds, ...startIds])];
	const { data: heldRows } = await supabase
		.from("editor_sessions")
		.select(
			"id, user_id, template_id, pipeline_id, ghl_location_id, status, instance_id",
		)
		.in("id", opts.sessionIds.length > 0 ? opts.sessionIds : ids)
		.eq("surface", "worker")
		.neq("status", "closed")
		.order("last_edit_at", { ascending: false });
	// A live session belongs to the box whose page holds it. Every box polls with
	// the same pending list, so without this each one opened its own copy of the
	// session and two realms answered for one project. A hibernated session may
	// wake on any box, and the session sweep demotes a live row whose page went
	// quiet, which hands it back to every box.
	const pinnedHere = opts.pinnedHereSessionIds ?? new Set<string>();
	const held = (heldRows ?? []).filter(
		(row) => !liveOnOtherBox(row, opts.instanceId) || pinnedHere.has(row.id as string),
	);
	// Compared with every row read, not the filtered ones: a start held live on
	// another box is that box's, not one to fetch again here.
	const missingStarts = [...startIds].filter(
		(id) => !(heldRows ?? []).some((row) => row.id === id),
	);
	const { data: starts } =
		missingStarts.length > 0
			? await supabase
					.from("editor_sessions")
					.select(
						"id, user_id, template_id, pipeline_id, ghl_location_id",
					)
					.in("id", missingStarts)
					.neq("status", "closed")
			: { data: [] as typeof held };
	const data = [...(held ?? []), ...(starts ?? [])];
	const out: WorkerEditorSession[] = [];
	// Offering a box more pages than its memory holds just makes it thrash: the pool
	// would open one and immediately park another. Oldest `last_edit_at` loses,
	// matching the browser's LRU, so the sessions an agent is actually working in
	// are the ones that stay.
	const pagesPerUser = maxSessionPagesPerUser({ ramGb: opts.ramGb });
	const perUser = new Map<string, number>();
	for (const row of data ?? []) {
		const userId = row.user_id as string;
		// Another person's session never opens on a machine that is not theirs to see.
		if (!machineMayServeUser(opts.owner, userId, { pinnedHere: pinnedHere.has(row.id as string) })) continue;
		const templateId = (row.template_id as string | null) ?? null;
		const isStart = startIds.has(row.id as string);
		// A saved session with no template cannot be reopened. A start job can:
		// the page boots empty and claims editor_begin, which builds the canvas.
		if (!templateId && !isStart) continue;
		// The box only has the app surface (/worker). A GHL-authored session reopened
		// there would resolve its media and uploads against the wrong backend, so it
		// waits for the GHL app instead of being reopened against files it can't see.
		if (row.ghl_location_id) continue;
		const pagesHeld = perUser.get(userId) ?? 0;
		if (pagesHeld >= pagesPerUser) continue;
		const authorizeUrl = mintAuthorizeUrl({
			userId,
			pipelineId: (row.pipeline_id as string | null) ?? null,
			sessionId: row.id as string,
			templateId,
			instanceId: opts.instanceId,
			appBaseUrl: opts.appBaseUrl,
		});
		if (!authorizeUrl) continue;
		perUser.set(userId, pagesHeld + 1);
		out.push({
			userId,
			sessionId: row.id as string,
			templateId,
			pipelineId: (row.pipeline_id as string | null) ?? null,
			authorizeUrl,
			contextAuthorizeUrl: mintAuthorizeUrl({
				userId,
				pipelineId: (row.pipeline_id as string | null) ?? null,
				instanceId: opts.instanceId,
				appBaseUrl: opts.appBaseUrl,
			}),
		});
	}
	return out;
}

async function takePrefetchRequests(
	supabase: ServiceClient,
	instanceId: string | null,
): Promise<string[]> {
	if (!instanceId) return [];
	const { data } = await supabase
		.from("machine_capabilities")
		.select("detail")
		.eq("instance_id", instanceId)
		.eq("feature", "prefetch_wanted")
		.maybeSingle();
	const raw = (data?.detail as { bundles?: unknown } | null)?.bundles;
	const bundles = Array.isArray(raw)
		? raw.filter((b): b is string => typeof b === "string" && Boolean(b.trim()))
		: [];
	if (bundles.length > 0) {
		await supabase.from("machine_capabilities").upsert(
			{
				instance_id: instanceId,
				feature: "prefetch_wanted",
				status: "pass",
				checked_at: new Date().toISOString(),
				detail: { bundles: [], delivered: bundles },
			},
			{ onConflict: "instance_id,feature" },
		);
	}
	return bundles;
}

/**
 * The instance ids holding a running vision job right now: a replica with
 * one is busy, and a job with only busy answerers spills to the editor's
 * Chrome after EDITOR_VISION_SPILL_MS (lib/fleet/editor-vision-fallback.ts).
 * Each with when it started the oldest: a stamp holder busy for the whole
 * soft-pin window loses the stamp to a free editor.
 */
async function busyVisionHolders(supabase: ServiceClient): Promise<Map<string, number>> {
	const { data } = await supabase
		.from("mcp_jobs")
		.select("instance_id, started_at")
		.eq("status", "running")
		.in("tool", [...EDITOR_VISION_TOOLS])
		.not("instance_id", "is", null)
		.limit(50);
	return busyVisionSince(data ?? []);
}

async function stampEditorVisionJobs(
	supabase: ServiceClient,
	machine: MachineView,
	machines: MachineView[],
	jobs: PendingJob[],
	now: number,
): Promise<void> {
	if (!editorChromeSees(machine)) return;
	if (!jobs.some((job) => job.id && EDITOR_VISION_TOOLS.includes(job.tool))) return;
	const busy = await busyVisionHolders(supabase);
	for (const job of jobs) {
		if (!job.id) continue;
		if (!shouldStampEditorVision({ machine, job, machines, now, busy })) continue;
		const args = { ...job.args, [EDITOR_VISION_STAMP]: machine.instanceId, [EDITOR_VISION_STAMP_AT]: now };
		const { data } = await supabase
			.from("mcp_jobs")
			.update({ args })
			.eq("id", job.id)
			.eq("status", "pending")
			.select("id")
			.maybeSingle();
		if (data) job.args = args;
	}
}

async function instanceIsLlmOnly(
	supabase: ServiceClient,
	instanceId: string | null,
): Promise<boolean> {
	if (!instanceId) return false;
	const { data } = await supabase
		.from("worker_instances")
		.select("notes")
		.eq("instance_id", instanceId)
		.maybeSingle();
	return isLlmOnlyNotes(data?.notes as string | null);
}

export async function GET(req: AppRequest) {
	const supabase = getServiceSupabase();
	if (!(await authorizedWorkerRequest(req, supabase))) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}
	// Stalled jobs and stranded rows are looked after on machines' polls (lib/fleet/upkeep.ts).
	runUpkeepSoon();

	const instanceId = req.nextUrl.searchParams.get("instanceId");
	const llmOnly = await instanceIsLlmOnly(supabase, instanceId);
	const cfg = parseFleetEnv();
	const now = Date.now();
	const cutoffMs = now - GRACE_MS;

	let imageTag: string | null = null;
	let imageFamily: ImageFamily | null = null;
	let llmTier: string | null = null;
	// Whose work this machine may see, from its row (lib/fleet/machine-owner.ts).
	let owner: OwnerMachine | null = null;
	if (instanceId) {
		const { data: imageRow } = await supabase
			.from("worker_instances")
			.select("image_tag, image_family, llm_tier, provider, dedicated_user_id")
			.eq("instance_id", instanceId)
			.maybeSingle();
		imageTag = (imageRow?.image_tag as string | null) ?? null;
		imageFamily = parseImageFamily(imageRow?.image_family);
		llmTier = (imageRow?.llm_tier as string | null) ?? null;
		owner = {
			instanceId,
			provider: (imageRow?.provider as string | null) ?? null,
			dedicatedUserId: (imageRow?.dedicated_user_id as string | null) ?? null,
		};
		await withSpaceBorrowers(supabase, [owner]);
	}
	// A user's own machine (own GPU, desktop, RunPod, Space, Modal) works only on
	// its owner's rows from the first read on: nothing of anyone else's is
	// scheduled, stamped, retried or offered from its poll.
	const userOwned = owner != null && isUserOwnedMachine(owner);
	const ownRows = <T extends { user_id?: unknown; args?: unknown }>(rows: T[]): T[] =>
		userOwned && owner ? filterRowsForMachine(owner, rows) : rows;
	const { data: rawJobs, error } = await scanPendingBacklog(
		supabase,
		{
			imageTag,
			imageFamily,
			llmTier,
		},
		{ userOwned },
	);
	const jobs = ownRows(rawJobs ?? []).filter((j) => {
		const created = Date.parse(String(j.created_at ?? ""));
		const args = (j.args ?? {}) as Record<string, unknown>;
		// A CLIP search, or a plan without cloud processing: the user's own
		// tab or nothing. No box ever sees it.
		if (args.__tabOnly === true) return false;
		if (args.__browserIndex === true) return !Number.isFinite(created) || created < now - BROWSER_INDEX_GRACE_MS;
		if (!Number.isFinite(created) || created < cutoffMs) return true;
		// A vision index offered to the user's tab (`__browserIndex`, see
		// lib/mcp/index-route.ts) waits out the grace window like any tab job;
		// every other sidecar is the box's at once.
		return (
			args.__workerOnly === true ||
			args.__comfyJob === true ||
			args.__sidecarJob === true ||
			(isSidecarTool(String(j.tool ?? ""), args) && args.__browserIndex !== true)
		);
	});
	if (error) return Response.json({ error: error.message }, { status: 500 });

	const liveJobs = await dropClipsWaitingOnVision(
		supabase,
		(jobs ?? []).filter((j) => j.tool !== "look_plan_ideas"),
	);

	const isBackgroundJob = (tool: string, args: Record<string, unknown>) =>
		!isQwen38TextTool(tool) && args.__background === true;

	const interactiveJobsRaw = liveJobs.filter(
		(j) => !isBackgroundJob(String(j.tool ?? ""), (j.args ?? {}) as Record<string, unknown>),
	);
	const backgroundJobsRaw = liveJobs.filter((j) =>
		isBackgroundJob(String(j.tool ?? ""), (j.args ?? {}) as Record<string, unknown>),
	);

	const errorSince = new Date(now - ERROR_LOOKBACK_MS).toISOString();
	const { data: erroredRaw } = await supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, args, error, attempts, created_at, updated_at")
		.eq("status", "error")
		.gte("updated_at", errorSince)
		.lt("attempts", CONTAINER_MAX_RETRIES)
		.order("updated_at", { ascending: true })
		.limit(JOB_SCAN_LIMIT);
	const errored = ownRows(erroredRaw ?? []).filter((j) => mayRunAgain({ ...j, status: "error" }));

	// Running Salad jobs: a transcription or a vision pass whose box died is
	// offered to the next replica with what it saved (orphanSaladJobs).
	const { data: runningTranscribeRaw } = await supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, args, instance_id, created_at, updated_at, queue_position, result")
		.eq("status", "running")
		.in("tool", [...SALAD_TRANSCRIBE_TOOLS, ...SALAD_VISION_TOOLS])
		.limit(60);

	const runningTranscribe = ownRows(runningTranscribeRaw ?? []);

	if (
		interactiveJobsRaw.length === 0 &&
		backgroundJobsRaw.length === 0 &&
		errored.length === 0 &&
		runningTranscribe.length === 0
	) {
		if (instanceId) await writeWorkerHeartbeat(supabase, req, "[worker/pending]");
		// The machine is read only while someone is on claim v2.
		const runner =
			instanceId && claimV2Configured() ? await loadRunnerMachine(supabase, instanceId).catch(() => null) : null;
		return Response.json({
			users: [],
			backgroundUsers: [],
			comfyJobs: [],
			transcribeJobs: [],
			yield: false,
			prefetchRequests: await takePrefetchRequests(supabase, instanceId),
			runtimeRev: workerRuntimePendingFields().runtimeRev,
			llmOnly,
			claimV2: claimV2ReplyFor(runner),
		});
	}

	const userIds = [
		...new Set([
			...interactiveJobsRaw.map((j) => j.user_id as string),
			...backgroundJobsRaw.map((j) => j.user_id as string),
			...errored.map((j) => j.user_id as string),
		]),
	];

	const since = new Date(now - PRESENCE_WINDOW_MS).toISOString();
	const { data: sessions } = await supabase
		.from("device_sessions")
		.select(PENDING_PRESENCE_COLUMNS)
		.in("user_id", userIds)
		.is("disconnected_at", null)
		.gte("last_seen_at", since);
	const presenceRows = (sessions ?? []) as unknown as PageRow[];
	const onlineWorker = new Set(
		(sessions ?? [])
			.filter((s) => s.user_agent === WORKER_USER_AGENT)
			.map((s) => s.user_id as string),
	);
	// Newest connect wins, so a page that just checked in is not stalled by an older row. A page
	// opened for an edit counts only when the person's ordinary page has no row: it takes none of
	// this work, and each new edit had a waiting video run start its two minutes again.
	const workerConnectedAt = new Map<string, number>();
	const editConnectedAt = new Map<string, number>();
	for (const s of sessions ?? []) {
		if (s.user_agent !== WORKER_USER_AGENT) continue;
		const connected = new Date(s.connected_at as string).getTime();
		if (!Number.isFinite(connected)) continue;
		const userId = s.user_id as string;
		const pages = s.topic === EDITOR_REALM_PRESENCE_TOPIC ? editConnectedAt : workerConnectedAt;
		const prev = pages.get(userId);
		if (prev == null || connected > prev) pages.set(userId, connected);
	}
	// Held back for a page of the user's only when that page would claim it: the
	// relay's rule (lib/mcp/page-runner.ts). Any presence row used to count, so a
	// job the relay left for a tab that then refused it (the editor on screen,
	// Busy for a render, only a hidden realm left) waited STALLED_MS here as well.
	// A tab holding another template's live session refuses a template render,
	// so the relay's rule reads those sessions; read them here too, only when a
	// template render is waiting.
	const anyTemplateRender = [...interactiveJobsRaw, ...backgroundJobsRaw].some((j) =>
		TEMPLATE_LOADING_RENDER_TOOLS.has((j.tool as string) ?? ""),
	);
	let heldByUser = new Map<string, HeldSession[]>();
	if (anyTemplateRender && userIds.length) {
		const { data: liveSessions } = await supabase
			.from("editor_sessions")
			.select("user_id, device_id, template_id")
			.in("user_id", userIds)
			.eq("status", "live");
		heldByUser = heldSessionsByUser(liveSessions ?? []);
	}
	const isCovered = pendingCoverage({ rows: presenceRows, held: heldByUser, now });

	// Collected before the realm-pin filter below drops these jobs: a job pinned to
	// a session is not claimable by the general drain, but it does tell us which
	// sessions have work waiting.
	const pinnedSessionIds = [
		...new Set(
			[...interactiveJobsRaw, ...backgroundJobsRaw].flatMap((j) => {
				const args = (j.args ?? {}) as Record<string, unknown>;
				// Another box's job: a page here could never claim it.
				if (pinnedToOtherBox(args, instanceId)) return [];
				const sessionId =
					typeof args.__sessionId === "string" ? args.__sessionId.trim() : "";
				return sessionId ? [sessionId] : [];
			}),
		),
	];

	const stalledBefore = now - STALLED_MS;
	// The person's page on a machine gets first go at their jobs. A pipeline's render it can take
	// only with that pipeline open, so that one waits seconds here, not two minutes
	// (lib/mcp/page-runner.ts), and then the drain opens the right page.
	const workerPageFirst = (j: { user_id: unknown; tool: unknown; created_at: unknown }) =>
		onlineWorker.has(j.user_id as string) &&
		leftToWorkerPage(j.tool as string, now - new Date(j.created_at as string).getTime(), STALLED_MS);
	const interactiveJobs: PendingJob[] = [];
	for (const j of interactiveJobsRaw) {
		const userId = j.user_id as string;
		const args = (j.args ?? {}) as Record<string, unknown>;
		if (isPinnedToRealm(args)) continue;
		// Chrome pages skip sidecar jobs; a live worker session must
		// not hide them from the controller or they stall until recycle.
		// Comfy videos are not run by that Chrome page. A second clip has
		// to stay visible so another free 3090 can claim it immediately.
		// A question or social copy is the controller's too: the page has no
		// handler for it, so holding it for that page cost every ask the full
		// STALLED_MS whenever the user had an index or editor page open.
		if (
			!isSidecarTool((j.tool as string) ?? "", args) &&
			!shouldStampComfyJob((j.tool as string) ?? "", args) &&
			!isQwen38TextTool((j.tool as string) ?? "") &&
			isCovered(userId, (j.tool as string) ?? "", args)
		) {
			const age = new Date(j.created_at as string).getTime();
			if (!(age < stalledBefore)) continue;
		}
		if (needsPipelinePage(j.tool as string) && workerPageFirst(j)) continue;
		interactiveJobs.push({
			id: j.id as string,
			userId,
			tool: (j.tool as string) ?? "",
			args,
			createdAt: new Date(j.created_at as string).getTime(),
			queuePosition:
				typeof j.queue_position === "number" ? (j.queue_position as number) : null,
		});
	}

	let reenqueued = 0;
	let retryMachines: Awaited<ReturnType<typeof loadMachines>> | null = null;
	for (const j of errored) {
		if (reenqueued >= MAX_RETRY_ENQUEUES) break;
		const userId = j.user_id as string;
		const args = (j.args ?? {}) as Record<string, unknown>;
		// "Not now" to a download on a plan without cloud processing: the no stands.
		if (await declinedDownloadEndsJob(j.error as string, () => lacksCloudCompute(userId, args))) continue;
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
		// wait clock (lib/mcp/job-staleness.ts workerRetryPlace).
		const retrySource = { tool: (j.tool as string) ?? "", created_at: j.created_at as string | undefined };
		const retryArgs: Record<string, unknown> = tabArgs ?? workerRetryArgs(retrySource, unpinned, now);
		// The person's own machine (a Space, a RunPod pod) takes the retry when it can, as it would a
		// new job (lib/mcp/relay.ts enqueueJob), never our machines past it.
		if (!tabArgs) {
			const held = await holdForOwnCloud(supabase as never, { userId, tool: String(j.tool ?? ""), args: retryArgs }).catch(() => null);
			if (held) Object.assign(retryArgs, held.args);
		}
		if (!tabArgs && shouldStampComfyJob((j.tool as string) ?? "", retryArgs)) {
			retryArgs.__comfyJob = true;
		}
		// Keeps a user's tab off a vision / QC retry it cannot run.
		if (!tabArgs && isSidecarTool((j.tool as string) ?? "", retryArgs)) {
			retryArgs.__sidecarJob = true;
		}
		const { data: inserted } = await supabase
			.from("mcp_jobs")
			.insert({
				user_id: userId,
				tool: j.tool,
				args: retryArgs,
				status: "pending",
				attempts: ((j.attempts as number) ?? 0) + 1,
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
		reenqueued++;
		// Made for an open edit: the next look offers that edit's own page (editorSessions).
		if (isPinnedToRealm(retryArgs)) continue;
		interactiveJobs.push({
			userId,
			tool: (j.tool as string) ?? "",
			args,
			createdAt: now,
		});
	}

	// The user's worker Chrome gets first go, as with interactive jobs. It turns
	// these down when it shows another pipeline, is in llm mode, or has no
	// Generate mounted, so past STALLED_MS (a pipeline's render: sooner) they go
	// to the fleet like any other.
	let backgroundJobs: PendingJob[] = backgroundJobsRaw
		.filter((j) => !workerPageFirst(j))
		.map((j) => ({
			id: j.id as string,
			userId: j.user_id as string,
			tool: (j.tool as string) ?? "",
			args: (j.args ?? {}) as Record<string, unknown>,
			createdAt: new Date(j.created_at as string).getTime(),
			queuePosition:
				typeof j.queue_position === "number" ? (j.queue_position as number) : null,
		}));

	if (userIds.length > 0) {
		const { data: liveExtra } = await supabase
			.from("mcp_jobs")
			.select("id, user_id, tool, args, status, queue_position, created_at")
			.in("user_id", userIds)
			.in("status", ["running", "paused"])
			.limit(JOB_SCAN_LIMIT);
		const siblingsByUser = new Map<string, JobQueueItem[]>();
		const addSibling = (row: {
			id: unknown;
			user_id: unknown;
			tool: unknown;
			args: unknown;
			status?: unknown;
			queue_position?: unknown;
			created_at: unknown;
		}) => {
			const uid = row.user_id as string;
			const list = siblingsByUser.get(uid) ?? [];
			list.push(
				jobQueueItemFromRow({
					id: row.id as string,
					tool: (row.tool as string) ?? "",
					status: typeof row.status === "string" ? row.status : "pending",
					args: (row.args ?? {}) as Record<string, unknown>,
					queue_position:
						typeof row.queue_position === "number" ? row.queue_position : null,
					created_at: (row.created_at as string) ?? new Date(now).toISOString(),
				}),
			);
			siblingsByUser.set(uid, list);
		};
		for (const j of interactiveJobsRaw) addSibling({ ...j, status: "pending" });
		for (const j of backgroundJobsRaw) addSibling({ ...j, status: "pending" });
		for (const j of liveExtra ?? []) addSibling(j);
		const claimable = (j: PendingJob) => {
			if (!j.id) return true;
			const item = jobQueueItemFromRow({
				id: j.id,
				tool: j.tool,
				status: "pending",
				args: j.args,
				queue_position: j.queuePosition ?? null,
				created_at: new Date(j.createdAt).toISOString(),
			});
			return !isBlockedByPrerequisite(item, siblingsByUser.get(j.userId) ?? []);
		};
		for (let i = interactiveJobs.length - 1; i >= 0; i--) {
			const job = interactiveJobs[i];
			if (job && !claimable(job)) interactiveJobs.splice(i, 1);
		}
		backgroundJobs = backgroundJobs.filter(claimable);
	}

	if (instanceId) await writeWorkerHeartbeat(supabase, req, "[worker/pending]");

	const [machines, occupancy] = await Promise.all([
		loadMachines(supabase),
		loadOccupancy(supabase, now),
	]);
	const machineFound: MachineView | undefined =
		machines.find((m) => m.instanceId === instanceId) ??
		(instanceId
			? {
					instanceId,
					provider: "salad",
					status: "ready",
					enabled: true,
					controlUrl: null,
					controlToken: null,
					maxContexts:
						Number.parseInt(
							req.nextUrl.searchParams.get("maxContexts") ?? "1",
							10,
						) || 1,
					gpuMode:
						(req.nextUrl.searchParams.get(
							"gpuMode",
						) as MachineView["gpuMode"]) || "idle",
					contexts:
						Number.parseInt(
							req.nextUrl.searchParams.get("contexts") ?? "0",
							10,
						) || 0,
					lastSeenAt: now,
					priceUsdPerHour: null,
					gpuModel: null,
					gpuArch: null,
					gpuCount: null,
					vramGb: null,
					cpuCores: null,
					cpuModel: null,
					countryCode: null,
					features: {},
					expireAt: null,
					retireAt: null,
					commissionedAt: null,
					commissionSeconds: null,
					spot: false,
					imageTag: null,
					appVersion: null,
					notes: null,
					livestreamMode:
						req.nextUrl.searchParams.get("livestreamMode") === "live" ||
						req.nextUrl.searchParams.get("livestreamMode") === "playlist"
							? (req.nextUrl.searchParams.get("livestreamMode") as
									| "live"
									| "playlist")
							: "off",
				}
			: undefined);
	// Owner and provider always from the row itself: a row missing from the
	// fleet read (terminated) must not fall back to a shared box.
	const machine: MachineView | undefined =
		machineFound && owner
			? { ...machineFound, provider: (owner.provider as MachineView["provider"]) || machineFound.provider, dedicatedUserId: owner.dedicatedUserId ?? null, sharedWith: owner.sharedWith }
			: machineFound;

	if (!instanceId || !machine) {
		return Response.json({
			users: [],
			backgroundUsers: [],
			comfyJobs: [],
			transcribeJobs: [],
			yield: false,
			prefetchRequests: await takePrefetchRequests(supabase, instanceId),
			runtimeRev: workerRuntimePendingFields().runtimeRev,
			llmOnly,
			claimV2: claimV2ReplyFor(machine),
		});
	}

	const fleet = machines.length > 0 ? machines : [machine];
	const orphans = orphanSaladJobs(
		runningTranscribe as unknown as RunningJobRow[],
		fleet,
		now,
	);
	const orphanTranscribeJobs: PendingJob[] = orphans.transcribe;
	const orphanVisionJobs: PendingJob[] = orphans.vision;

	const activityUserIds = [
		...new Set([
			...occupancy.map((row) => row.userId),
			...interactiveJobs.map((job) => job.userId),
		]),
	];
	const editorLastEditAt = new Map<string, number>();
	const renderingUserIds = new Set<string>();
	const writingUserIds = new Set<string>();
	if (activityUserIds.length > 0) {
		const [{ data: edits }, { data: running }] = await Promise.all([
			supabase
				.from("editor_sessions")
				.select("user_id, last_edit_at")
				.in("user_id", activityUserIds),
			supabase
				.from("mcp_jobs")
				.select("user_id, tool, instance_id")
				.eq("status", "running")
				.in("user_id", activityUserIds)
				.limit(100),
		]);
		for (const row of edits ?? []) {
			const at = new Date(row.last_edit_at as string).getTime();
			if (!Number.isFinite(at)) continue;
			const userId = row.user_id as string;
			const prev = editorLastEditAt.get(userId);
			if (prev == null || at > prev) editorLastEditAt.set(userId, at);
		}
		for (const row of running ?? []) {
			if (browserExportInProgress(row.tool as string)) {
				renderingUserIds.add(row.user_id as string);
			}
			if (row.instance_id === instanceId && isPageLanguageTool(row.tool as string)) {
				writingUserIds.add(row.user_id as string);
			}
		}
	}

	// A vision job nobody claimed in 45 s may run in this editor's Chrome
	// while no vision replica answers it idle (lib/fleet/editor-vision-fallback.ts).
	// The stamp tells the scheduler to seat the user here and lets this box's
	// page claim the job.
	await stampEditorVisionJobs(supabase, machine, fleet, filterForMachine(machine, [...interactiveJobs, ...backgroundJobs]), now);

	// Unpaid work stays off our boxes (shadow mode: logged, not dropped).
	const [interactiveGate, backgroundGate] = await Promise.all([
		splitFleetJobs(interactiveJobs, machine, undefined, undefined, (job) => ownMachineTakes(fleet, job, machine.instanceId, now)),
		splitFleetJobs(backgroundJobs, machine, undefined, undefined, (job) => ownMachineTakes(fleet, job, machine.instanceId, now)),
	]);
	// Not a kind of work this machine got stuck on (lib/fleet/lane-holds.ts).
	const held = new Set(machine.heldLanes ?? []);
	const notHeld = (job: { tool: string; args?: Record<string, unknown> | null }) =>
		held.size === 0 || !held.has(laneForTool(job.tool, job.args ?? null) ?? "");
	// A job the owner's own key answers says so: their own Space's light tier may run it (scheduler.ts).
	const markOwnKey = (gate: { allowed: PendingJob[]; ownKeyed: Set<PendingJob> }) =>
		gate.allowed.filter(notHeld).map((job) => (gate.ownKeyed.has(job) ? { ...job, ownKeyAnswers: true } : job));
	const paidInteractiveJobs = markOwnKey(interactiveGate);
	const paidBackgroundJobs = markOwnKey(backgroundGate);
	await failRefusedJobs(supabase, [...interactiveGate.refused, ...backgroundGate.refused]);

	const assigned = assignForInstance({
		instanceId,
		machine,
		machines: fleet,
		occupancy,
		interactiveJobs: paidInteractiveJobs,
		backgroundJobs: paidBackgroundJobs,
		orphanTranscribeJobs,
		orphanVisionJobs,
		now,
		quantumJobs: cfg.quantumJobs,
		quantumSec: cfg.quantumSec,
		editorLastEditAt,
		renderingUserIds,
		trialJobIds: new Set([...interactiveGate.trialJobIds, ...backgroundGate.trialJobIds]),
		// Images that predate the text-job protocol do not send this. Giving
		// them the job makes the old controller mark it unsupported.
		textLlm: req.nextUrl.searchParams.get("textLlm") === "1",
	});

	await applyOccupancyUpdates(assigned.occupancyUpdates, now, supabase);

	const appBase =
		process.env.WORKER_APP_BASE_URL ||
		process.env.PUBLIC_APP_URL ||
		process.env.PUBLIC_SITE_URL ||
		"";

	// Users with a job pinned to this very box: only an operator box honours the pin.
	const pinnedHereUsers = new Set(
		[...paidInteractiveJobs, ...paidBackgroundJobs]
			.filter((j) => j.args.__instanceId === instanceId)
			.map((j) => j.userId),
	);
	// Users with a HighLevel workflow job queued for this very machine (its signed stamp).
	const workflowHereUsers = new Set(
		[...paidInteractiveJobs, ...paidBackgroundJobs]
			.filter((j) => workflowHereFor(machine, j.args, j.userId))
			.map((j) => j.userId),
	);
	const mayServe = (userId: string, pinnedHere = false) =>
		machineMayServeUser(machine, userId, { pinnedHere, workflowHere: workflowHereUsers.has(userId) });

	const decorate = async <
		T extends {
			userId: string;
			pipelineId: string | null;
		},
	>(
		u: T,
	): Promise<T & { authorizeUrl: string | null }> => {
		return {
			...u,
			authorizeUrl: appBase
				? mintAuthorizeUrl({
						userId: u.userId,
						pipelineId: u.pipelineId,
						instanceId,
						appBaseUrl: appBase,
					})
				: null,
		};
	};

	// Sessions this box should hold a page for. Session-pinned jobs are excluded
	// from the normal drain (a realm's project only exists in that realm), so
	// without this the box would never learn it has a session to reopen.
	const workerStartSessionIds = new Set<string>();
	const pinnedHereSessionIds = new Set<string>();
	for (const job of [...interactiveJobsRaw, ...backgroundJobsRaw]) {
		const args = (job.args ?? {}) as Record<string, unknown>;
		const pinnedSession =
			typeof args.__sessionId === "string" ? args.__sessionId.trim() : "";
		if (pinnedSession && args.__instanceId === instanceId) {
			pinnedHereSessionIds.add(pinnedSession);
		}
		if (args.__workerOnly !== true) continue;
		if (pinnedToOtherBox(args, instanceId)) continue;
		// Starts, and saved sessions handed over because no browser took them. Either
		// way the page this opens is the only realm that can run the job.
		const sessionId =
			typeof args.__sessionId === "string" ? args.__sessionId.trim() : "";
		if (sessionId) workerStartSessionIds.add(sessionId);
	}

	const editorSessionsAll = await workerEditorSessions(supabase, {
		sessionIds: pinnedSessionIds,
		workerStartSessionIds,
		pinnedHereSessionIds,
		appBaseUrl: appBase,
		instanceId,
		owner: machine,
		ramGb: machine?.ramGb ?? null,
	});
	const editorSessions = (await gateFleetUsers(editorSessionsAll, machine)).filter((s) =>
		mayServe(s.userId, pinnedHereSessionIds.has(s.sessionId)),
	);

	// The last word on every list below: a machine dedicated to someone is
	// handed that person's work only (an operator box also jobs pinned to it),
	// whatever the scheduler or a future list decided. Nothing is signed for
	// anyone else (authorize and upload URLs are minted after this).
	const users = await Promise.all(assigned.users.filter((u) => mayServe(u.userId, pinnedHereUsers.has(u.userId))).map(decorate));
	const backgroundUsers = await Promise.all(
		assigned.backgroundUsers.filter((u) => mayServe(u.userId, pinnedHereUsers.has(u.userId))).map(decorate),
	);

	for (const u of users) {
		const connected = workerConnectedAt.get(u.userId) ?? editConnectedAt.get(u.userId);
		if (connected == null) continue;
		// A presence row is not a stall. The drain closes a stalled context, and a
		// page that connected this tick has not mounted Generate or claimed yet.
		// Nor is a page this machine has writing clip ideas or social copy (page-language-job.mjs):
		// on a processor that takes many minutes, and the job is claimed by the machine, not the page.
		if (now - connected >= STALLED_MS && !writingUserIds.has(u.userId)) u.stalled = true;
	}

	if (assigned.backgroundUsers.length > 0) {
		await supabase
			.from("worker_instances")
			.update({ last_grant_at: new Date(now).toISOString() })
			.eq("instance_id", instanceId);
	}

	const comfyJobs = await Promise.all(
		filterForMachine(machine, assigned.comfyJobs).map(async (j) => {
			// A vision pass resumes from what is saved for its files, whichever
			// row carries them (lib/source/vision/saved-resume.ts).
			const visionArgs = isSaladVisionTool(j.tool)
				? await savedVisionResumeArgs(supabase, j.jobId, j.tool, j.args)
				: j.args;
			const stamped = await stampCloneAudioUrls(supabase, j.userId, visionArgs);
			let authorizeUrl: string | null = null;
			if (textJobUsesEditorPage(j.tool) && appBase) {
				authorizeUrl = mintAuthorizeUrl({
					userId: j.userId,
					pipelineId: j.pipelineId,
					instanceId,
					appBaseUrl: appBase,
				});
			}
			// Clip ideas and social copy run whole in the person's page on this box
			// (stage 4c): the controller hands the page the job instead of stepping
			// it through /api/worker/text-llm. An own key, or a HighLevel workflow's
			// key, goes with it as a one-job pass, never the key (lib/llm/own-keys/job-pass.ts).
			const pageRun = isPageLanguageTool(j.tool) && authorizeUrl !== null;
			const ownKey =
				pageRun && j.jobId && instanceId
					? await ownKeyGrantForJob(supabase, { userId: j.userId, jobId: j.jobId, tool: j.tool, instanceId, args: j.args })
					: null;
			return {
				...j,
				args: { ...stamped, __comfyJob: true },
				...(pageRun ? { pageRun: true } : {}),
				...(ownKey ? { ownKey } : {}),
				uploadUrl:
					appBase && j.jobId
						? mintArtifactUploadUrl({
								userId: j.userId,
								jobId: j.jobId,
								appBaseUrl: appBase,
							})
						: null,
				authorizeUrl,
			};
		}),
	);

	// Persist the flag on the durable row so worker Chrome cannot claim the
	// job from mcp_jobs (isRunnableHere skips __comfyJob). Drain is the only
	// consumer of comfyJobs.
	if (comfyJobs.length > 0) {
		await Promise.all(
			comfyJobs.map((j) =>
				j.jobId
					? supabase
							.from("mcp_jobs")
							.update({
								args: { ...j.args, __comfyJob: true },
								progress: {
									phase: "assigned",
									stage: "queued",
									message: assignedJobMessage(j.tool),
									progress: 6,
								},
								updated_at: new Date().toISOString(),
							})
							.eq("id", j.jobId)
							.eq("status", "pending")
					: Promise.resolve(),
			),
		);
	}

	const transcribeJobs = await Promise.all(
		filterForMachine(machine, assigned.transcribeJobs).map(async (j) => {
			const resume = await loadTranscribeResume(
				supabase,
				j.tool,
				j.args,
			).catch(() => null);
			return resume ? { ...j, args: { ...j.args, resume } } : j;
		}),
	);

	return Response.json({
		users,
		backgroundUsers,
		comfyJobs,
		transcribeJobs,
		editorSessions,
		yield: assigned.yield,
		prefetchRequests: await takePrefetchRequests(supabase, instanceId),
		runtimeRev: workerRuntimePendingFields().runtimeRev,
		llmOnly,
		claimV2: claimV2ReplyFor(machine),
	});
}

/**
 * A vision pass's args with `resume` widened by what is saved for its files
 * (lib/source/vision/saved-resume.ts). A reindex counts only what it wrote,
 * so its created_at is read; any other job needs no read of its row.
 */
async function savedVisionResumeArgs(
	supabase: ReturnType<typeof getServiceSupabase>,
	jobId: string,
	tool: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	try {
		let createdAt: string | null = null;
		if (reindexToken(args)) {
			const { data } = await supabase.from("mcp_jobs").select("created_at").eq("id", jobId).maybeSingle();
			createdAt = typeof data?.created_at === "string" ? data.created_at : null;
		}
		return (await withSavedVisionResume(supabase, { tool, args, createdAt })).args;
	} catch {
		return args;
	}
}
