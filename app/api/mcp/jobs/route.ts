import type { AppRequest } from "@/src/web/http";
import { waitUntil } from "@/lib/util/wait-until";
import { cookies } from "@/src/web/request";
import { workflowMachineOfRequest } from "@/lib/auth/workflow-machine-session";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	getDevicePresence,
	sessionHeldElsewhere,
	startsEditorSession,
	touchClaimPresence,
	touchEditorSession,
} from "@/lib/mcp/editor-session";
import { type JobQueueItem, pendingClaimable } from "@/lib/mcp/job-queue";
import { loadLiveJobQueue, waitingForTranscript } from "@/lib/mcp/job-queue-server";
import { onlineDeviceCapabilities } from "@/lib/mcp/online-devices";
import {
	claimPageJob,
	isJobUuid,
	loadPageJobQueue,
	type PageJobColumns,
	type PageLease,
	pageClaimable,
	pageClaimV2Reply,
	pageIdentityFromSearch,
	pageJobColumnsOf,
	pageLeaseFor,
	pageLeaseOwner,
	pageRpcFor,
	parseLeaseRef,
	renewPageLease,
	resolvePageClaimer,
} from "@/lib/mcp/page-claim-v2";
import { enqueueSocialCopyForRendered, isPipelineRenderTool } from "@/lib/pipeline/agent/finish-render";
import {
	deviceHoldsVision,
	tabVisionFallbackArgs,
	tabVisionFallbackEligible,
	unclaimedPastFallback,
} from "@/lib/mcp/vision-fallback";
import { isMcpJobCancelled } from "@/lib/mcp/job-cancelled";
import {
	boxInstanceOfClaim,
	boxTranscribeBusy,
	isBoxCappedTranscribeTool,
} from "@/lib/mcp/box-transcribe-cap";
import { visionBatchOf } from "@/lib/source/vision/batch";
import { getServiceSupabase } from "@/lib/supabase/service";
import { machineIsOff } from "@/lib/fleet/registry";
import { runUpkeepSoon } from "@/lib/fleet/upkeep";
import { hasWorkflowMachineArg, hasWorkflowSaveArg, isWorkflowMachineId, WORKFLOW_MACHINE_ARG, workflowJobAllowed } from "@/lib/fleet/workflow-stamp";
import { hasWorkflowKeyArg, WORKFLOW_KEY_ARG } from "@/lib/llm/own-keys/job-tools";

/**
 * MCP relay jobs API (browser side of the relay bus).
 *
 * The connected browser (packages/actioneditor-editor/services/mcp-relay-client.ts)
 * uses these endpoints — authenticated with the ae_session cookie — to drain
 * and complete browser-runtime MCP jobs that the server enqueued in mcp_jobs.
 *
 * GET   /api/mcp/jobs                    → list this user's pending jobs
 * POST  /api/mcp/jobs   { jobId, deviceId } → atomically claim (pending→running)
 * PATCH /api/mcp/jobs   { jobId, progress?, result?, error?, status? } → update
 *
 * The v2 page claim (lib/mcp/page-claim-v2.ts, JOB_CLAIM_V2_FAMILIES `tab`,
 * `box_chrome`, `browser-editor`): GET ?worker=0 | ?worker=1&instanceId= lists
 * each row's lane columns; POST { claimV2: true } claims through
 * claim_mcp_jobs_v2 and returns a lease; PATCH { jobId, renew: { epoch } }
 * renews it and answers { state, leaseUntil }; a holder write carrying
 * `lease: { owner, epoch }` lands only while that lease holds the row.
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

/**
 * The machine this page runs on, "" for a person's own tab. A workflow machine's session names it, whatever the page
 * says. Null for a page that says it is on a workflow machine its session does not name: it is shown and given nothing.
 */
function machineOfPage(request: AppRequest, said: unknown): string | null {
	const proven = workflowMachineOfRequest(request);
	const id = typeof said === "string" ? said.trim() : "";
	if (isWorkflowMachineId(id) && id !== proven) return null;
	return proven ?? id;
}

/** A workflow machine that is turned off, or that nothing could be read about: it finishes the job it runs and takes no other. */
async function takesNothing(supabase: ReturnType<typeof getServiceSupabase>, onMachine: string): Promise<boolean> {
	return isWorkflowMachineId(onMachine) && (await machineIsOff(supabase, onMachine)) !== false;
}

/** Index jobs per list poll that get their saved files read (each is one or two indexed reads). */
const TAB_RESUME_PER_POLL = 4;

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	// A tab watching its jobs also catches ones whose machine stopped checking in (lib/fleet/upkeep.ts).
	runUpkeepSoon();

	try {
		const supabase = getServiceSupabase();
		// Only what the claim below would give this page. The rest holds nothing back here either: a person's own
		// render waiting its turn is no reason for a workflow's machine to wait with its step.
		const onMachine = machineOfPage(request, request.nextUrl.searchParams.get("instanceId"));
		if (onMachine === null || (await takesNothing(supabase, onMachine))) return Response.json({ jobs: [] });
		// The reads below go by a stamp as it is written. This checks its signature.
		const forThisPage = (items: JobQueueItem[]) => items.filter((j) => workflowJobAllowed({ instanceId: onMachine }, j.args, userId));
		// A page the v2 claim takes (lib/mcp/page-claim-v2.ts): the list reads
		// the lane columns, and each row says who may take it. Anyone else,
		// and everyone while JOB_CLAIM_V2_FAMILIES is empty, gets today's list.
		const page = await resolvePageClaimer(supabase, pageIdentityFromSearch(request.nextUrl.searchParams));
		let claimable: JobQueueItem[];
		let columns: Map<string, PageJobColumns> | null = null;
		if (page) {
			const queue = await loadPageJobQueue(supabase, userId, onMachine);
			columns = queue.columns;
			claimable = pageClaimable(forThisPage(queue.items), queue.columns, Date.now());
		} else {
			const items = forThisPage((await loadLiveJobQueue(supabase, userId, onMachine)).items);
			claimable = pendingClaimable(items, items);
		}
		const now = Date.now();
		// The rows above are only those this page may take, and a transcript is waited for whoever writes it.
		const waits = await waitingForTranscript(supabase, claimable.map((j) => ({ ...j, userId })), now);
		claimable = claimable.filter((j) => !waits.has(j.id));
		// A box-routed vision job nobody claimed in two minutes is offered to
		// this user's tab in place (lib/mcp/vision-fallback.ts): the box is
		// down or unreachable, and a connected desktop can hold the models.
		// Not a per-file row (__batchId): it waits behind its siblings on a
		// working box, and a dead box is the pending expiry's to find.
		const stranded = claimable.filter(
			(j) => tabVisionFallbackEligible(j) && unclaimedPastFallback(j.createdAt, now) && !visionBatchOf(j.args),
		);
		const devices = stranded.length > 0 ? await onlineDeviceCapabilities(supabase, userId) : [];
		for (const j of stranded) {
			if (deviceHoldsVision(devices, j.tool)) {
				const args = tabVisionFallbackArgs(j.args);
				const offer = supabase
					.from("mcp_jobs")
					.update({ args, updated_at: new Date(now).toISOString() })
					.eq("id", j.id)
					.eq("status", "pending");
				let offered: boolean;
				if (columns) {
					// The trigger re-reads the stamps: the offer adds the tab's
					// kind, so a v2 page's list takes the row's new lane columns.
					const { data } = await offer.select("id, lane, runner_kinds").maybeSingle();
					offered = !!data;
					if (data) {
						const fresh = pageJobColumnsOf(data);
						const prior = columns.get(j.id) ?? fresh;
						columns.set(j.id, { ...prior, lane: fresh.lane, runnerKinds: fresh.runnerKinds });
					}
				} else {
					const { data } = await offer.select("id").maybeSingle();
					offered = !!data;
				}
				if (offered) {
					j.args = args;
					console.log(`[mcp] ${j.tool} ${j.id} offered to the user's tab: no box claimed it in ${Math.round((now - Date.parse(j.createdAt)) / 1000)} s`);
				}
			}
		}
		// An index or segment pass a page may run skips the files whose pass is
		// already saved, whichever row carries them (lib/source/vision/saved-resume.ts).
		// Box-only rows are left to the box's own hand-off; a few per poll.
		const indexJobs = claimable
			.filter(
				(j) =>
					(j.tool === "source_index_vision" || j.tool === "source_index_segments" || j.tool === "source_index_speakers") &&
					j.args?.__comfyJob !== true &&
					j.args?.__sidecarJob !== true,
			)
			.slice(0, TAB_RESUME_PER_POLL);
		if (indexJobs.length) {
			const { withSavedVisionResume } = await import("@/lib/source/vision/saved-resume");
			await Promise.all(
				indexJobs.map(async (j) => {
					const { args } = await withSavedVisionResume(supabase, {
						tool: j.tool,
						args: j.args,
						createdAt: j.createdAt,
						filesOnly: true,
					}).catch(() => ({ args: j.args }));
					j.args = args;
				}),
			);
		}
		if (page && columns) {
			const lanes = columns;
			const jobs = claimable.map((j) => ({
				id: j.id,
				tool: j.tool,
				args: j.args,
				created_at: j.createdAt,
				queue_position: j.queuePosition,
				lane: lanes.get(j.id)?.lane ?? null,
				runner_kinds: lanes.get(j.id)?.runnerKinds ?? null,
			}));
			return Response.json({ jobs, claimV2: pageClaimV2Reply(page) });
		}
		const jobs = claimable.map((j) => ({
			id: j.id,
			tool: j.tool,
			args: j.args,
			created_at: j.createdAt,
			queue_position: j.queuePosition,
		}));
		return Response.json({ jobs });
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Failed to list jobs" },
			{ status: 500 },
		);
	}
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: {
		jobId?: string;
		deviceId?: string;
		instanceId?: string;
		/** Editor sessions this realm currently holds, for the session-pin check. */
		sessionIds?: string[];
		/** Hidden session iframe. A render for that session then goes to the worker. */
		surface?: "iframe" | "tab";
		/** False from a user's own tab. Older JS omits it. */
		worker?: boolean;
		/** The relay can hold a v2 lease (lib/mcp/page-claim-v2.ts). Older JS omits it and keeps the v1 claim. */
		claimV2?: boolean;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	if (!body.jobId) return Response.json({ error: "jobId required" }, { status: 400 });
	const onMachine = machineOfPage(request, body.instanceId);
	if (onMachine === null) return Response.json({ claimed: false, reason: "workflow-machine" }, { status: 200 });
	// Everything below, the row's instance_id too, takes the machine the session names, never another one the page says.
	body.instanceId = onMachine || undefined;

	const supabase = getServiceSupabase();
	if (await takesNothing(supabase, onMachine)) return Response.json({ claimed: false, reason: "workflow-machine" }, { status: 200 });
	// Null (the v1 claim) unless JOB_CLAIM_V2_FAMILIES has this page on v2 and
	// the page can hold a lease: it reads nothing while the flag is empty.
	const pageClaimer =
		body.claimV2 === true && isJobUuid(body.jobId)
			? await resolvePageClaimer(supabase, { worker: body.worker, instanceId: body.instanceId, deviceId: body.deviceId })
			: null;
	const leaseOwner = pageClaimer ? pageLeaseOwner(pageClaimer) : null;

	// Honor a device pin server-side too. The relay client filters these out
	// before claiming, but a tab left open across a deploy runs older JS that
	// doesn't know about `__deviceId` — and an editor session claimed by the wrong
	// tab silently edits that tab's project. See lib/mcp/editor-session.ts.
	// A v2 claimer reads the row's lane too: a row the lanes trigger never
	// filled takes the v1 claim below.
	const jobId = body.jobId;
	const rowToClaim = async () =>
		leaseOwner
			? await supabase
					.from("mcp_jobs")
					.select("tool, args, lane")
					.eq("id", jobId)
					.eq("user_id", userId)
					.maybeSingle()
			: await supabase
					.from("mcp_jobs")
					.select("tool, args")
					.eq("id", jobId)
					.eq("user_id", userId)
					.maybeSingle();
	const first = await rowToClaim();
	const { data: existing, error: unread } = first.error ? await rowToClaim() : first;
	// Who may take a job stands in its arguments (its pins, a workflow's stamps), so one that cannot be read is not
	// given away. The page meets it again in its next list.
	if (unread) return Response.json({ claimed: false, reason: "unread" }, { status: 200 });
	const args = (existing?.args as Record<string, unknown> | null) ?? {};
	// The session pin outlives the device one: a hibernated session carries no
	// device, so only the realm that holds that session may take the job.
	//
	// Enforced only against realms that say which sessions they hold. A tab
	// running pre-session JS reports nothing and keeps the old device-pin
	// behavior — refusing it instead would strand the job in a mixed fleet.
	// Session *starts* are exempt by design: editor_begin/editor_open are what
	// hand a realm its session, so the realm cannot be holding it yet.
	const pinnedSession =
		typeof args.__sessionId === "string" ? args.__sessionId.trim() : "";
	const heldSessions = Array.isArray(body.sessionIds)
		? body.sessionIds.filter((s): s is string => typeof s === "string" && !!s)
		: null;
	// A session realm (hidden iframe, or a session page on a box) adopts its
	// session before it claims anything, so one holding nothing has parked and is
	// about to close. A start it took in that gap closed with it, and the
	// session's next job was pinned to a page that no longer existed. Pages on an
	// older bundle still ask, so the refusal lives here too.
	if (body.surface === "iframe" && heldSessions && heldSessions.length === 0) {
		return Response.json({ claimed: false, reason: "parked" }, { status: 200 });
	}
	const pinnedTo = args.__deviceId;
	if (typeof pinnedTo === "string" && pinnedTo && pinnedTo !== body.deviceId) {
		// The device pin is a fast path for a live realm. When that realm is gone
		// (a box page closed under it), the realm now holding the session takes
		// the job once the pinned device has no fresh presence, instead of the job
		// waiting out the pending expiry.
		const holdsSession =
			!!pinnedSession && !!heldSessions && heldSessions.includes(pinnedSession);
		const pinnedGone =
			holdsSession && !(await getDevicePresence(supabase, userId, pinnedTo)).online;
		if (!pinnedGone) {
			return Response.json({ claimed: false, reason: "pinned" }, { status: 200 });
		}
	}
	if (
		pinnedSession &&
		heldSessions &&
		heldSessions.length > 0 &&
		!heldSessions.includes(pinnedSession) &&
		!startsEditorSession(String(existing?.tool ?? ""))
	) {
		return Response.json({ claimed: false, reason: "session" }, { status: 200 });
	}
	// A worker's main page holds no template, and a worker session page always
	// reports its session, so this is a blank canvas asking to answer for a saved
	// one. isRunnableHere skips it too; this holds for a page on an older bundle.
	if (
		pinnedSession &&
		body.worker === true &&
		heldSessions &&
		heldSessions.length === 0 &&
		!startsEditorSession(String(existing?.tool ?? ""))
	) {
		return Response.json({ claimed: false, reason: "session" }, { status: 200 });
	}
	// One copy per session: the realm the row names keeps the session's jobs
	// while it is alive, so a second copy (a frame mounted for a session the
	// visible tab already holds, or one from another app tab) cannot take a save
	// and write the last saved version over edits that live only in the holder.
	// A start hands the session to whoever claims it, so it is exempt.
	if (
		pinnedSession &&
		typeof body.deviceId === "string" &&
		body.deviceId.trim() &&
		!startsEditorSession(String(existing?.tool ?? "")) &&
		(await sessionHeldElsewhere(supabase, userId, pinnedSession, body.deviceId.trim()))
	) {
		return Response.json({ claimed: false, reason: "held" }, { status: 200 });
	}
	// isRunnableHere already skips these in a user's tab; this holds when a
	// client that says it is not a worker asks anyway.
	if (args.__workerOnly === true && body.worker === false) {
		return Response.json({ claimed: false, reason: "worker-only" }, { status: 200 });
	}
	const pinInstance = args.__instanceId;
	if (
		typeof pinInstance === "string" &&
		pinInstance.trim() &&
		pinInstance.trim() !== (body.instanceId ?? "").trim()
	) {
		return Response.json({ claimed: false, reason: "instance" }, { status: 200 });
	}
	// A HighLevel workflow's job goes to a page on its scope's own machine only, and a page on such a
	// machine gets nothing else: it is signed in as the person the step runs for, whose own jobs are not
	// the agency's to run (lib/fleet/workflow-stamp.ts).
	if (!workflowJobAllowed({ instanceId: onMachine }, args, userId)) {
		return Response.json({ claimed: false, reason: "workflow-machine" }, { status: 200 });
	}
	// One transcription at a time per box Chrome (lib/mcp/box-transcribe-cap.ts).
	const claimBox = boxInstanceOfClaim(body);
	if (
		claimBox &&
		isBoxCappedTranscribeTool(existing?.tool) &&
		(await boxTranscribeBusy(supabase, claimBox, body.jobId))
	) {
		return Response.json({ claimed: false, reason: "box-transcribing" }, { status: 200 });
	}

	// The v2 claim: the RPC re-checks the row's lane, runner kinds and pins
	// under its lock and writes the lease. A row the lanes trigger never
	// filled, or an RPC that fails, takes the v1 claim below instead.
	let data: { id: string; tool: unknown; args: unknown } | null = null;
	let lease: PageLease | null = null;
	let claimedV2 = false;
	const laneOf: unknown = existing && "lane" in existing ? existing.lane : null;
	if (pageClaimer && leaseOwner && typeof laneOf === "string" && laneOf) {
		const out = await claimPageJob(pageRpcFor(supabase), pageClaimer, userId, body.jobId);
		if (out.error) {
			console.warn(`[mcp/jobs] v2 page claim of ${body.jobId} failed, claiming as v1: ${out.error}`);
		} else {
			claimedV2 = true;
			if (out.row) {
				data = { id: out.row.job_id, tool: out.row.tool, args: out.row.args ?? {} };
				lease = pageLeaseFor(out.row, leaseOwner);
			}
		}
	}
	if (!claimedV2) {
		// Atomic claim: only succeeds if still pending.
		const update: Record<string, unknown> = {
			status: "running",
			claimed_by: body.deviceId ?? null,
			updated_at: new Date().toISOString(),
			started_at: new Date().toISOString(),
		};
		if (typeof body.instanceId === "string" && body.instanceId.trim()) {
			update.instance_id = body.instanceId.trim();
		}
		const { data: row, error } = await supabase
			.from("mcp_jobs")
			.update(update)
			.eq("id", body.jobId)
			.eq("user_id", userId)
			.eq("status", "pending")
			.select("id, tool, args")
			.maybeSingle();
		if (error) return Response.json({ error: error.message }, { status: 500 });
		data = row;
	}
	if (!data) return Response.json({ claimed: false }, { status: 200 });
	if (typeof body.deviceId === "string" && body.deviceId.trim()) {
		waitUntil(touchClaimPresence(supabase, userId, body.deviceId.trim()));
	}
	if (pinnedSession) {
		// The realm that just claimed the work is the realm that holds the session
		// from now on. This is how a woken session — and a freshly started one —
		// gets its device id, and it keeps the LRU clock honest for a session an
		// agent is actively driving.
		// Handed to the host: on AI Studio (Workers) work left running after the
		// response is cut off, and a claim whose holder was never written left the
		// session with no holder, so every open tab mounted its own copy of it.
		waitUntil(touchEditorSession({
			supabase,
			sessionId: pinnedSession,
			deviceId: body.deviceId ?? null,
			instanceId: body.instanceId ?? null,
			surface: body.surface === "iframe" ? "iframe" : null,
		}));
	}
	const ownKey = await ownKeyPassForClaim(supabase, {
		userId,
		jobId: data.id,
		tool: data.tool,
		args: data.args,
		worker: body.worker === true,
		instanceId: typeof body.instanceId === "string" ? body.instanceId.trim() : "",
	});
	const reply = lease ? { claimed: true, job: data, lease } : { claimed: true, job: data };
	return Response.json(ownKey ? { ...reply, ownKey } : reply);
}

export async function PATCH(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: {
		jobId?: string;
		progress?: Record<string, unknown>;
		result?: unknown;
		error?: string;
		status?: "running" | "done" | "error";
		/** A v2 holder's lease renew, sent on its own once a minute: { epoch, owner? }. */
		renew?: unknown;
		/** A v2 holder's lease on a write: { owner, epoch }. The write lands only while it holds. */
		lease?: unknown;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	if (!body.jobId) return Response.json({ error: "jobId required" }, { status: 400 });

	// The renew (lib/mcp/page-claim-v2.ts): a new lease while this page still
	// holds the row, and the row's state when it does not. `cancelled` is the
	// X on its row, which the relay hears here instead of reading the row.
	if (body.renew !== undefined) {
		if (
			body.progress !== undefined ||
			body.result !== undefined ||
			body.error !== undefined ||
			body.status !== undefined
		) {
			return Response.json({ error: "renew is sent on its own" }, { status: 400 });
		}
		const ref = parseLeaseRef(body.renew);
		if (!ref || !isJobUuid(body.jobId)) {
			return Response.json({ error: "renew needs a job id and { epoch }" }, { status: 400 });
		}
		const supabase = getServiceSupabase();
		const out = await renewPageLease(supabase, pageRpcFor(supabase), { jobId: body.jobId, userId, lease: ref });
		return Response.json(out.body, { status: out.status });
	}
	const fence = parseLeaseRef(body.lease);

	const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (body.progress !== undefined) update.progress = body.progress;
	if (body.result !== undefined) update.result = body.result;
	if (body.error !== undefined) update.error = body.error;
	if (body.status !== undefined) {
		update.status = body.status;
	} else if (body.result !== undefined) {
		update.status = "done";
	} else if (body.error !== undefined) {
		update.status = "error";
	}

	const supabase = getServiceSupabase();
	const { data: row, error: unread } = await rowToWrite(supabase, userId, body.jobId);
	// Over already: a finish sent again because its answer was lost (finishJob in mcp-relay-client.ts), or a late line.
	if (typeof row?.status === "string" && !WRITABLE.includes(row.status)) return notWritten(supabase, userId, body.jobId);
	// A HighLevel workflow's job is written by the machine that holds it, and by nobody else: the row is the
	// location's account's, so a tab or a computer of that account's could name it here too. A save stamp alone
	// is not such a job: the account's own tab downloads that file (lib/mcp/source-pull-local.ts).
	const workflowJob = hasWorkflowMachineArg(row?.args) || hasWorkflowKeyArg(row?.args);
	const holder = workflowJob ? workflowMachineOfRequest(request) : null;
	if (workflowJob && (!holder || row?.instance_id !== holder)) return notWritten(supabase, userId, body.jobId);
	/** The files a machine staged for a workflow's job. They go once the row is written, or once it says that nobody waits for this finish. */
	const staged: string[] = [];
	const terminal =
		update.status === "done" ||
		update.status === "error" ||
		(update.status == null &&
			(body.result !== undefined || body.error !== undefined));
	if (terminal) {
		const nowIso = new Date().toISOString();
		update.finished_at = nowIso;
		const startRaw =
			(typeof row?.started_at === "string" && row.started_at) ||
			(typeof row?.created_at === "string" && row.created_at) ||
			"";
		const startMs = startRaw ? Date.parse(startRaw) : Number.NaN;
		if (Number.isFinite(startMs)) {
			update.duration_ms = Math.max(0, Date.now() - startMs);
		}
		// A finished row holds no lease (the sweeps read lease_until).
		if (fence?.owner) update.lease_until = null;
		// A search this page embedded with CLIP: the hits come from the stored windows here and go in
		// with the finish itself, as in the worker PATCH. Written a moment after "done", a caller that
		// read the row in between found the bare embedding and called the search failed.
		if (update.status === "done" && row?.tool === "source_search_vision") {
			try {
				const { finishSegmentSearch } = await import("@/lib/source/vision/segments");
				const finished = await finishSegmentSearch({
					supabase,
					args: (row.args ?? {}) as Record<string, unknown>,
					result: body.result,
				});
				if (finished) {
					update.result = finished;
					if (!finished.ok) {
						update.status = "error";
						update.error = String(finished.error ?? "search failed");
					}
				}
			} catch (e) {
				console.warn("[mcp/jobs] segment search finish failed", e instanceof Error ? e.message : e);
			}
		}
		// A HighLevel workflow's generated file is checked before the row says done: it is in the
		// place the job's save stamp names, or the step failed (lib/mcp/persist-generated.ts). Done
		// here, not on a later read, because the paused workflow resumes on the row's status.
		if (update.status === "done" && typeof row?.tool === "string" && hasWorkflowSaveArg(row.args)) {
			const { finalizeGeneratedMediaResult, generatedPersistSpec } = await import("@/lib/mcp/persist-generated");
			if (generatedPersistSpec(row.tool)) {
				try {
					update.result = await finalizeGeneratedMediaResult({
						supabase,
						userId,
						tool: row.tool,
						args: (row.args ?? {}) as Record<string, unknown>,
						result: body.result ?? { ok: true },
						staged,
					});
				} catch (e) {
					const { WorkflowSaveError } = await import("@/lib/storage/workflow-save");
					if (e instanceof WorkflowSaveError) {
						update.status = "error";
						update.error = e.message;
						update.result = { ok: false, error: e.message };
					} else {
						// Anything else (a library row that did not write) is the next read's to try again.
						console.warn("[mcp/jobs] workflow result not finalized", e instanceof Error ? e.message : e);
					}
				}
			}
		}
	}
	let write = supabase.from("mcp_jobs").update(update).eq("id", body.jobId).eq("user_id", userId);
	// A v2 holder writes only while its lease holds the row: a page that lost
	// it (another holder, a re-claim after a pause) writes nothing over the
	// new holder, and hears why below.
	if (fence?.owner) write = write.eq("lease_owner", fence.owner).eq("lease_epoch", fence.epoch);
	if (holder) write = write.eq("instance_id", holder);
	// The row could not be read. The write goes on, or the finish would be lost, but changes no workflow's job.
	if (unread) write = write.is(`args->>${WORKFLOW_MACHINE_ARG}`, null).is(`args->>${WORKFLOW_KEY_ARG}`, null);
	const { data: written, error } = await write
		.in("status", WRITABLE)
		.select("id")
		.maybeSingle();
	if (error) return Response.json({ error: error.message }, { status: 500 });
	if (staged.length > 0) {
		const { dropStagedFiles } = await import("@/lib/mcp/persist-generated");
		await dropStagedFiles(supabase, userId, staged);
	}
	if (!written) {
		// Whose job it is could not be read either time, so the page has to send this again.
		if (unread) return Response.json({ error: "The job could not be read." }, { status: 503 });
		return notWritten(supabase, userId, body.jobId);
	}
	if (update.status === "done") {
		const { data: job } = await supabase
			.from("mcp_jobs")
			.select("tool, args, result, instance_id")
			.eq("id", body.jobId)
			.eq("user_id", userId)
			.maybeSingle();
		// Everything saved below besides the job's own row goes where these arguments name.
		if (job?.args && typeof job.args === "object") {
			const { withOwnTargets } = await import("@/lib/mcp/job-targets");
			job.args = await withOwnTargets(supabase, { id: String(body.jobId), userId, args: job.args as Record<string, unknown> });
		}
		if (job?.instance_id && job.tool) {
			// A box's Chrome tab that finished a transcription or a narrated render takes back
			// the `fail` an earlier job wrote there (lib/fleet/capability-outcome.ts).
			const { clearCapabilityFromSuccess } = await import("@/lib/fleet/capability-outcome");
			await clearCapabilityFromSuccess(supabase as never, {
				instanceId: String(job.instance_id),
				jobId: body.jobId,
				tool: String(job.tool),
				args: (job.args ?? null) as Record<string, unknown> | null,
			});
		}
		if (job?.tool === "clip_generate_ideas") {
			const { applyClipIdeasFromJob } = await import(
				"@/lib/pipeline/agent/apply-clip-ideas"
			);
			await applyClipIdeasFromJob({
				supabase,
				userId,
				args: (job.args ?? {}) as Record<string, unknown>,
				result: job.result ?? body.result,
			}).catch((e) => {
				console.warn(
					"[mcp/jobs] applyClipIdeasFromJob failed",
					e instanceof Error ? e.message : e,
				);
			});
		}
		if (job?.tool && isPipelineRenderTool(job.tool)) {
			const pipelineId =
				typeof (job.args as { pipelineId?: unknown } | null)?.pipelineId ===
				"string"
					? (job.args as { pipelineId: string }).pipelineId
					: "";
			await enqueueSocialCopyForRendered({
				supabase,
				userId,
				pipelineId,
				result: job.result ?? body.result,
			}).catch((e) => {
				console.warn(
					"[mcp/jobs] social copy enqueue failed",
					e instanceof Error ? e.message : e,
				);
			});
		}
		if (job?.tool === "editor_generate_image") {
			const { applyStillsFromJob } = await import(
				"@/lib/pipeline/agent/apply-stills"
			);
			await applyStillsFromJob({
				supabase,
				userId,
				args: (job.args ?? {}) as Record<string, unknown>,
				result: job.result ?? body.result,
			}).catch((e) => {
				console.warn(
					"[mcp/jobs] applyStillsFromJob failed",
					e instanceof Error ? e.message : e,
				);
			});
		}
		// A scene a page made: its take gets the clip, as the worker PATCH gives it a box's.
		if (job?.tool === "editor_animate_scene") await syncPageScene(supabase, userId, { id: String(body.jobId), args: job.args }, job.result ?? body.result, "done");
		// A vision index the tab ran (lib/mcp/index-route.ts): the same finish as
		// the worker PATCH gives a box's result. Chunks were saved as they came
		// through /api/source-vision/persist; a result without `chunked` carries
		// every row and is written whole.
		if (job?.tool === "source_index_vision") {
			try {
				const { finishChunkedVisionIndex, persistVisionIndexResult } = await import(
					"@/lib/source/vision/persist"
				);
				const args = (job.args ?? {}) as Record<string, unknown>;
				const result = (job.result ?? body.result) as {
					ok: boolean;
					chunked?: boolean;
					files?: Array<{ provider: string; fileId: string }>;
				};
				const save = {
					supabase,
					userId,
					pipelineId: typeof args.pipelineId === "string" ? args.pipelineId : null,
					result,
					avatarIds: Array.isArray(args.avatarIds)
						? args.avatarIds.filter((id): id is string => typeof id === "string")
						: [],
					objectIds: Array.isArray(args.objectIds)
						? args.objectIds.filter((id): id is string => typeof id === "string")
						: [],
					// A per-file job (__batchId) leaves the links to its batch's last job.
					args,
					jobId: String(body.jobId),
				};
				if (result?.chunked) await finishChunkedVisionIndex(save);
				else await persistVisionIndexResult(save);
			} catch (e) {
				console.warn("[mcp/jobs] source vision persist failed", e instanceof Error ? e.message : e);
			}
		}
		// Sentence windows the tab made with CLIP (lib/mcp/index-route.ts): the
		// same persist the worker PATCH gives a box's result.
		if (job?.tool === "source_index_segments") {
			try {
				const { persistSegmentIndexResult } = await import("@/lib/source/vision/segments");
				const args = (job.args ?? {}) as Record<string, unknown>;
				const files = Array.isArray(args.files)
					? (args.files as Array<Record<string, unknown>>).flatMap((f) =>
							typeof f?.provider === "string" && typeof f?.fileId === "string"
								? [{ provider: f.provider, fileId: f.fileId }]
								: [],
						)
					: [];
				await persistSegmentIndexResult({
					supabase,
					userId,
					pipelineId: typeof args.pipelineId === "string" ? args.pipelineId : null,
					result: (job.result ?? body.result ?? {}) as import("@/lib/source/vision/segments").SegmentIndexResult,
					files,
				});
			} catch (e) {
				console.warn("[mcp/jobs] segment index persist failed", e instanceof Error ? e.message : e);
			}
		}
		// Who is talking, worked out in the tab (lib/mcp/index-route.ts): saved
		// as the worker PATCH saves a box's result.
		if (job?.tool === "source_index_speakers") {
			try {
				const { persistSpeakerResult } = await import("@/lib/source/vision/speakers");
				const args = (job.args ?? {}) as Record<string, unknown>;
				const files = Array.isArray(args.files)
					? (args.files as Array<Record<string, unknown>>).flatMap((f) =>
							typeof f?.provider === "string" && typeof f?.fileId === "string"
								? [{ provider: f.provider, fileId: f.fileId }]
								: [],
						)
					: [];
				await persistSpeakerResult({
					supabase,
					userId,
					result: (job.result ?? body.result ?? {}) as import("@/lib/source/vision/speakers").SpeakerIndexResult,
					files,
				});
			} catch (e) {
				console.warn("[mcp/jobs] speakers persist failed", e instanceof Error ? e.message : e);
			}
		}
		if (job?.tool === "media_understand") {
			const args = (job.args ?? {}) as Record<string, unknown>;
			const pipelineId =
				typeof args.pipelineId === "string" ? args.pipelineId : "";
			if (pipelineId && String(args.mode ?? "").toLowerCase() === "ocr") {
				const { planPipeline } = await import("@/lib/pipeline/agent/dispatch");
				const { normalizePipelineAgent } = await import(
					"@/lib/pipeline/agent/settings"
				);
				const { data: row } = await supabase
					.from("pipeline_configs")
					.select("generation_settings, user_id")
					.eq("id", pipelineId)
					.maybeSingle();
				const gen = (row?.generation_settings ?? {}) as Record<string, unknown>;
				const owner =
					typeof row?.user_id === "string" && row.user_id ? row.user_id : userId;
				await planPipeline({
					userId: owner,
					pipelineId,
					agent: normalizePipelineAgent(gen.agent),
					gen,
				}).catch((e) => {
					console.warn(
						"[mcp/jobs] OCR planPipeline failed",
						e instanceof Error ? e.message : e,
					);
				});
			}
		}
		// What a media_understand on a library file saw, or where a moments pass
		// the tab ran left each file: the same finish as the worker PATCH.
		if (job?.tool === "media_understand" || job?.tool === "source_index_moments") {
			try {
				const { saveMomentsFromJob } = await import("@/lib/source/vision/moments");
				await saveMomentsFromJob(supabase, { tool: job.tool, user_id: userId, args: job.args }, job.result ?? body.result);
			} catch (e) {
				console.warn("[mcp/jobs] moments persist failed", e instanceof Error ? e.message : e);
			}
		}
		// Captions left for a next piece are queued behind whatever else is waiting (moment-pieces.ts).
		let momentsContinue = false;
		if (job?.tool === "source_index_moments") {
			try {
				const { continueMomentsJob } = await import("@/lib/source/vision/moment-pieces");
				momentsContinue = !!(await continueMomentsJob(
					supabase,
					{ id: String(body.jobId), tool: job.tool, userId, args: job.args },
					job.result ?? body.result,
				));
			} catch (e) {
				console.warn("[mcp/jobs] next captions piece not queued", e instanceof Error ? e.message : e);
			}
		}
		// A reindex the tab ran: the same finish as the worker PATCH. Once, after the last piece.
		if (job && !momentsContinue) {
			try {
				const { finishReindexJob } = await import("@/lib/source/vision/reindex");
				await finishReindexJob(supabase, { id: String(body.jobId), tool: job.tool, args: job.args });
			} catch (e) {
				console.warn("[mcp/jobs] reindex cleanup failed", e instanceof Error ? e.message : e);
			}
		}
		// A copy of each file's index in the person's own storage, once its passes are at rest (index-copy.ts). Never throws.
		if (job && !momentsContinue && job.tool.startsWith("source_index_")) {
			const { saveIndexCopiesAfterJob } = await import("@/lib/source/vision/index-copy");
			await saveIndexCopiesAfterJob(supabase, { tool: job.tool, userId, args: job.args });
		}
		// The QC verdict onto the review item, the same as the worker PATCH.
		if (job?.tool === "queue_qc_render") {
			try {
				const { saveQueueQcFromJob } = await import("@/lib/pipeline/queue-qc");
				await saveQueueQcFromJob(supabase, {
					id: String(body.jobId),
					args: job.args,
					result: job.result ?? body.result,
					where: "browser",
				});
			} catch (e) {
				console.warn("[mcp/jobs] queue qc persist failed", e instanceof Error ? e.message : e);
			}
		}
		// After videos → Auto-approve: a clip with its text and a passed check gets its posting time. Never throws.
		if (job?.tool) {
			const { autoPostAfterJobSafely } = await import("@/lib/pipeline/agent/auto-post");
			await autoPostAfterJobSafely(supabase, { tool: String(job.tool), userId, args: job.args });
		}
	}
	if (update.status === "error") {
		// The rows a tab's index left at `running` go to `failed` so the next
		// select re-queues them (the worker PATCH does this through the same sync).
		const { data: job } = await supabase
			.from("mcp_jobs")
			.select("id, tool, user_id, args, instance_id, progress")
			.eq("id", body.jobId)
			.eq("user_id", userId)
			.maybeSingle();
		if (job?.instance_id) {
			// A box's Chrome tab reports through this route as the user. Whisper
			// or Kokoro that would not load there takes the box off that work.
			const { recordCapabilityFromOutcome } = await import("@/lib/fleet/capability-outcome");
			await recordCapabilityFromOutcome(supabase, {
				instanceId: String(job.instance_id),
				jobId: String(job.id),
				tool: String(job.tool),
				args: (job.args ?? null) as Record<string, unknown> | null,
				error: body.error ?? "",
				progress: job.progress,
			});
		}
		if (job?.tool === "editor_animate_scene") await syncPageScene(supabase, userId, { id: String(body.jobId), args: job.args }, null, "error");
		if (job?.tool === "source_index_segments") {
			const { markSegmentErrorIfRunning } = await import("@/lib/source/vision/segments");
			const args = (job.args ?? {}) as Record<string, unknown>;
			const files = Array.isArray(args.files)
				? (args.files as Array<Record<string, unknown>>).flatMap((f) =>
						typeof f?.provider === "string" && typeof f?.fileId === "string"
							? [{ provider: f.provider, fileId: f.fileId }]
							: [],
					)
				: [];
			await markSegmentErrorIfRunning(supabase, files, body.error ?? "sentence windows failed in the browser").catch((e) => {
				console.warn("[mcp/jobs] segment rows sync failed", e instanceof Error ? e.message : e);
			});
		}
		if (job?.tool === "source_index_speakers") {
			const { markSpeakersError } = await import("@/lib/source/vision/speakers");
			const args = (job.args ?? {}) as Record<string, unknown>;
			const files = Array.isArray(args.files)
				? (args.files as Array<Record<string, unknown>>).flatMap((f) =>
						typeof f?.provider === "string" && typeof f?.fileId === "string"
							? [{ provider: f.provider, fileId: f.fileId }]
							: [],
					)
				: [];
			await markSpeakersError(supabase, files, body.error ?? "the speakers pass failed in the browser").catch((e) => {
				console.warn("[mcp/jobs] speakers rows sync failed", e instanceof Error ? e.message : e);
			});
		}
		if (job?.tool === "source_index_vision" || job?.tool === "source_index_moments") {
			const { syncDomainOnJobEnd } = await import("@/lib/mcp/job-domain-sync");
			await syncDomainOnJobEnd(
				supabase,
				{
					id: String(job.id),
					tool: job.tool,
					user_id: String(job.user_id ?? userId),
					args: (job.args ?? null) as Record<string, unknown> | null,
				},
				{
					status: "error",
					error:
						body.error ??
						(job.tool === "source_index_moments"
							? "scene captions failed in the browser"
							: "vision index failed in the browser"),
				},
			).catch((e) => {
				console.warn("[mcp/jobs] vision rows sync failed", e instanceof Error ? e.message : e);
			});
		}
	}
	return Response.json({ ok: true });
}

/** The states in which a page may write to a job's row. */
const WRITABLE = ["pending", "running"];

/** The row a page writes to. Read again when that fails: an editor page opened some time ago sends its finish only once. */
async function rowToWrite(supabase: ReturnType<typeof getServiceSupabase>, userId: string, jobId: string) {
	const read = () =>
		supabase
			.from("mcp_jobs")
			.select("status, started_at, created_at, tool, args, instance_id")
			.eq("id", jobId)
			.eq("user_id", userId)
			.maybeSingle();
	const first = await read();
	return first.error ? await read() : first;
}

/**
 * The answer to a write that changed nothing. The row left pending/running
 * under the tab: the X on its row (lib/mcp/job-cancel.ts), a pause, or a retry
 * that moved on. Or it is another holder's. Says which, so a cancelled job
 * stops its work instead of running to the end
 * (packages/actioneditor-editor/services/mcp-relay-client.ts).
 */
async function notWritten(supabase: ReturnType<typeof getServiceSupabase>, userId: string, jobId: string): Promise<Response> {
	const { data: now } = await supabase
		.from("mcp_jobs")
		.select("status, error")
		.eq("id", jobId)
		.eq("user_id", userId)
		.maybeSingle();
	return Response.json({
		ok: true,
		written: false,
		status: typeof now?.status === "string" ? now.status : null,
		cancelled: isMcpJobCancelled(typeof now?.error === "string" ? now.error : null),
	});
}

/** Never throws: the job itself is over, whatever becomes of the take it was made for. */
async function syncPageScene(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	job: { id: string; args?: unknown },
	result: unknown,
	status: "done" | "error",
): Promise<void> {
	try {
		const { syncAiContentSegmentFromJob } = await import("@/lib/mcp/persist-generated");
		await syncAiContentSegmentFromJob({ supabase, userId, jobId: job.id, args: (job.args ?? {}) as Record<string, unknown>, result, status });
	} catch (e) {
		console.warn("[mcp/jobs] ai-content segment sync failed", e instanceof Error ? e.message : e);
	}
}

/**
 * The job pass a box page needs when the job's owner chose their own AI key for
 * this kind of work (lib/llm/own-keys/job-pass.ts): the page sends each prompt
 * through /api/llm/own-key/job-complete and never holds the key. Only for a
 * box page that named its machine; a person's own tab uses the account's key
 * through its session. Null when no key answers or passes cannot be made here.
 */
async function ownKeyPassForClaim(
	supabase: ReturnType<typeof getServiceSupabase>,
	opts: { userId: string; jobId: string; tool: unknown; args: unknown; worker: boolean; instanceId: string },
) {
	if (!opts.worker) return null;
	const { ownKeyGrantForJob } = await import("@/lib/llm/own-keys/job-pass");
	return ownKeyGrantForJob(supabase, opts);
}
