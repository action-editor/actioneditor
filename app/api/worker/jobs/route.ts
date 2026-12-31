import { priorVisionWaits, VISION_WAITS_ARG } from "@/lib/fleet/vision-wait";
import { withStoreAccount } from "@/lib/source/store/account";
import { after, type AppRequest } from "@/src/web/http";
import { WorkflowSaveError } from "@/lib/storage/workflow-save";
import {
	mergeWorkerJobProgress,
	stepAtFor,
	parkedJobProgress,
	settledJobProgress,
	type JobProgressBlob,
} from "@/lib/mcp/job-progress";
import { syncAvatarAppearanceFromJob } from "@/lib/avatar/appearance";
import { syncAvatarLooksFromJob } from "@/lib/avatar/looks";
import { syncLookComposeFromJob, syncLookPlateFromJob } from "@/lib/pipeline/agent/look-compose-sync";
import { continueLooksAfterVision, continueLooksAfterAnchor } from "@/lib/pipeline/agent/avatar-look-wake";
import {
	dropStagedFiles,
	finalizeGeneratedMediaResult,
	generatedPersistSpec,
	syncAiContentSegmentFromJob,
} from "@/lib/mcp/persist-generated";
import { isMeshGenerateTool } from "@/lib/fleet/features";
import { workerJobWriteGate } from "@/lib/fleet/job-claim";
import { callForNewJobs } from "@/lib/fleet/job-offer";
import { authenticateWorker } from "@/lib/fleet/worker-auth";
import { workerJobAccess } from "@/lib/fleet/worker-job-access";
import { withOwnTargets } from "@/lib/mcp/job-targets";
import { attachGeneratedMeshFromJob } from "@/lib/object/mesh-destination";
import { isFaceReindexJob } from "@/lib/source/vision/face-reindex";
import {
	finishChunkedVisionIndex,
	jobHoldingFile,
	persistVisionIndexChunk,
	persistVisionIndexResult,
	type VisionIndexChunk,
} from "@/lib/source/vision/persist";
import {
	momentChunkFromBody,
	momentFileName,
	persistMomentChunk,
	saveMomentsFromJob,
	type MomentChunk,
} from "@/lib/source/vision/moments";
import {
	persistTranscribeJob,
	runningJobResult,
	transcriptPreview,
} from "@/lib/fleet/transcribe-persist";
import { isSaladTranscribeTool } from "@/lib/fleet/transcribe-replica";
import { isSaladVisionTool } from "@/lib/fleet/vision-replica";
import type { SegmentChunk } from "@/lib/source/vision/segments";
import { clearCapabilityFromSuccess, recordCapabilityFromOutcome } from "@/lib/fleet/capability-outcome";
import { toolDemand } from "@/lib/mcp/device-capability-routing";
import { isBreakerClass, parseBreakerState, recordFailure } from "@/lib/mcp/device-circuit-breaker";
import { isDeclinedDownloadError, isRetryableBrowserError } from "@/lib/mcp/retryable";
import {
	jobFilesFromArgs,
	syncDomainOnJobEnd,
	syncProductLabOnJobDone,
} from "@/lib/mcp/job-domain-sync";
import { isMcpJobCancelled } from "@/lib/mcp/job-cancelled";
import { getServiceSupabase } from "@/lib/supabase/service";
import { enqueueSocialCopyForRendered, isPipelineRenderTool } from "@/lib/pipeline/agent/finish-render";
import {
	finishFollowUpColumns,
	finishHolderState,
	finishJobLease,
	finishStateReply,
	type JobRpc,
	jobLeasesEnabled,
	leaseDurationMs,
	leasedFinishEpoch,
	leaseStillHeld,
	leaseWriteColumns,
	parseRelease,
	parseRenew,
	releaseJobLease,
	releaseReply,
	renewJobLease,
	renewReply,
	withLeaseColumns,
	withRowExtras,
} from "@/lib/mcp/job-leases";
import {
	discardJobResult,
	finishedResultMayMove,
	resultOffloadBytes,
	type StoredResult,
	storeJobResult,
} from "@/lib/mcp/job-results";
import { failureCountsAgainstMachine, recordLaneOutcome } from "@/lib/fleet/lane-holds";
import { laneForTool } from "@/lib/mcp/job-lanes";
import { checkInRunner } from "@/lib/mcp/job-staleness";
import { withoutWorkflowStamps, workflowStampsOf } from "@/lib/mcp/workflow-args";

/**
 * PATCH /api/worker/jobs
 * Controller writes Comfy job results. Guarded by the per-machine control token
 * (or the operator's shared token): the caller acts only as the machine it
 * authenticated as, and only on jobs that machine may serve (worker-job-access.ts).
 */

/**
 * The job row the route reads. JOB_LEASES=1 adds LEASE_ROW_COLUMNS; the cast
 * keeps the row typed from this list, and the lease helpers read those
 * columns as unknown.
 */
const JOB_ROW_COLUMNS = "user_id, tool, args, progress, started_at, status, instance_id, claimed_by, error";

export async function PATCH(req: AppRequest) {
	const sent = (await req.json().catch(() => ({}))) as {
		jobId?: string;
		status?: "running" | "done" | "error";
		result?: unknown;
		error?: string;
		claimed_by?: string;
		instance_id?: string;
		/** Steal a running transcription whose previous machine stopped heartbeating. */
		adoptFrom?: string;
		work_units?: number;
		duration_ms?: number;
		concurrency_at_start?: number;
		progress?: number | JobProgressBlob;
		progressMessage?: string;
		progressPhase?: string;
		progressSource?: string;
		progressValue?: number;
		progressMax?: number;
		/** Put a clip-idea job back to pending until a scene timeline finishes. */
		release?: boolean | { epoch?: number; notBeforeMs?: number; argsPatch?: Record<string, unknown> };
		visionJobId?: string;
		/** Hand the language box to the next user's question. Completions stay on the row. */
		questionYield?: boolean;
		completions?: unknown;
		/** One slice of a face/object index. Saved before the job is done. */
		visionChunk?: VisionIndexChunk;
		/**
		 * One chunk of a library file's moments (media_understand with `file`,
		 * source_index_moments). Saved before the job is done, for a file the
		 * job holds.
		 */
		momentChunk?: MomentChunk;
		/** One file's sentence windows (source_index_segments). Saved before the job is done. */
		segmentChunk?: SegmentChunk;
		/** One finished file's voices and turns (source_index_speakers). Saved before the job is done. */
		speakerChunk?: import("@/lib/source/vision/speakers").SpeakerFileResult;
		/** The people counted, or one separated piece of a file's sound (source_index_speakers), kept for a resume. */
		speakerPart?: unknown;
		/**
		 * A Street Interview's lines as child rows (args.__parentJobId = this
		 * job) for any interview box to claim. Replies with their ids.
		 */
		spawn?: Array<Record<string, unknown>>;
		/** Reply with the child rows' status and result instead of writing this row. */
		children?: boolean;
		/**
		 * A v2 holder's lease beat (lib/mcp/job-leases.ts): renew_mcp_job_lease,
		 * answered `{ ok, state, leaseUntil }`. Nothing else in the body is read.
		 */
		renew?: { epoch?: number; progress?: number | JobProgressBlob };
		/** The epoch a v2 claim handed out. With JOB_LEASES=1 a done or error write that names it goes through finish_mcp_job. */
		leaseEpoch?: number;
	};
	// The acting machine is the one whose token was presented. The operator's
	// shared token may name one (query or body); a machine's own token acts
	// only as that machine, and a body naming another one is refused.
	const who = await authenticateWorker(req, getServiceSupabase(), { bodyInstanceId: sent.instance_id });
	if (!who) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}
	const caller = who.instanceId;
	if (!sent.jobId) return Response.json({ error: "jobId required" }, { status: 400 });
	// With the job id known to be there, for the part of the handler that runs inside the owner's account.
	const body = { ...sent, jobId: sent.jobId };
	if (body.renew !== undefined) {
		return renewLease(body.jobId, caller, body.renew);
	}
	if (body.release && typeof body.release === "object") {
		return releaseLease(body.jobId, caller, body.release);
	}
	const nowIso = new Date().toISOString();
	const update: Record<string, unknown> = { updated_at: nowIso };
	if (body.status) update.status = body.status;
	if (body.result !== undefined) update.result = body.result;
	if (body.error !== undefined) update.error = body.error;
	if (body.claimed_by) update.claimed_by = body.claimed_by;
	if (body.instance_id && caller) update.instance_id = caller;
	if (body.work_units != null) update.work_units = body.work_units;
	if (body.duration_ms != null) update.duration_ms = body.duration_ms;
	if (body.concurrency_at_start != null) {
		update.concurrency_at_start = body.concurrency_at_start;
	}
	if (body.status === "done" || body.status === "error") update.finished_at = nowIso;

	const supabase = getServiceSupabase();
	// JOB_LEASES=1 also reads the lane and the lease (lib/mcp/job-leases.ts).
	const leases = jobLeasesEnabled();
	const jobRow = () =>
		supabase
			.from("mcp_jobs")
			.select(withLeaseColumns(JOB_ROW_COLUMNS, leases) as typeof JOB_ROW_COLUMNS)
			.eq("id", body.jobId)
			.maybeSingle();
	const first = await jobRow();
	const { data: row, error: unread } = first.error ? await jobRow() : first;
	// "Skipped" would tell the machine that its finished work is dealt with. A start or a check-in is skipped as before:
	// the machine leaves the job in the queue, or checks in again in a few seconds.
	if (unread && body.status !== "running") {
		return Response.json({ ok: false, status: 503, error: "The job could not be read. Send this again." }, { status: 503 });
	}
	if (!row) return Response.json({ ok: true, skipped: true });
	// Whose job it is: a machine writes only jobs it may serve (machine-owner.ts),
	// so a token cannot finish, fail or take over another user's job by its id,
	// nor write results into that user's library and transcript rows.
	const access = workerJobAccess(who, row);
	if (access === "refused") {
		return Response.json({ error: "This machine may not write that job." }, { status: 403 });
	}
	if (access === "held-elsewhere") return Response.json({ ok: true, skipped: true, lost: true });
	// What this job saves to the search store goes to its owner's namespaces (lib/source/store/account.ts).
	// The rest of the handler runs inside that account. Not AsyncLocalStorage.enterWith: the site's host
	// (Cloudflare Workers) does not implement it, and from 2026-12-22 17:56 to the fix every machine's
	// job update failed here, so no machine could start, report or finish a job.
	const rest = async (): Promise<Response> => {
	// Pausing a running job does not stop the box. When it finishes anyway, keep
	// the result instead of throwing the work away; resume would only redo it.
	const finishedWhilePaused = row?.status === "paused" && body.status === "done";
	const heldBy = (row as { instance_id?: string | null } | null)?.instance_id ?? null;
	// `lost`: another box holds this row now (an adopter took it over), so the
	// caller stops its copy of the work (workers/ai-image-video/src/salad-job-loop.mjs)
	// instead of running a pass whose every write is dropped.
	const lost = Boolean(heldBy && caller && caller !== heldBy && body.adoptFrom !== heldBy);
	if (
		row?.status === "done" ||
		row?.status === "error" ||
		(row?.status === "paused" && !finishedWhilePaused)
	) {
		// `cancelled`: the X on the row (lib/mcp/job-cancel.ts). The box stops
		// the work on this reply (workers/ai-image-video/src/job-cancel.mjs) instead of
		// finishing a render nobody will read.
		return Response.json({
			ok: true,
			skipped: true,
			cancelled: row.status === "error" && isMcpJobCancelled(typeof row.error === "string" ? row.error : null),
			...(lost ? { lost: true } : {}),
		});
	}
	// JOB_LEASES=1: an adoption waits until the holder's lease runs out, and a
	// done or error write that names its lease epoch goes on only from the
	// holder at that epoch, before any domain write (lib/mcp/job-leases.ts).
	if (leases && body.adoptFrom && row?.status === "running" && heldBy === body.adoptFrom && leaseStillHeld(row, Date.now())) {
		return Response.json({ ok: true, skipped: true });
	}
	const finishEpoch = leasedFinishEpoch(body, leases, caller);
	if (finishEpoch != null && caller) {
		const state = finishHolderState(row, caller, finishEpoch, body.status);
		if (state !== "ok") {
			const reply = finishStateReply(state);
			return Response.json(reply.body, { status: reply.status });
		}
	}
	// A box that lost a transcription or a vision pass to another holder must
	// not write the transcript row, a chunk, or a late "done" either, so this
	// check runs before the domain side effects. A write that names the
	// holder it is taking over from (adoptFrom, orphanSaladJobs) goes through.
	if (
		row?.tool &&
		(isSaladTranscribeTool(String(row.tool)) || isSaladVisionTool(String(row.tool))) &&
		heldBy &&
		caller &&
		caller !== heldBy &&
		body.adoptFrom !== heldBy
	) {
		return Response.json({ ok: true, skipped: true, lost: true });
	}
	// The holder gate, before any domain write: a replacement box may adopt
	// a dead holder's row, and nobody else may write a running row they do
	// not hold.
	const gate = workerJobWriteGate({
		nextStatus: body.status,
		rowStatus: row?.status as string | undefined,
		heldBy,
		caller,
		adoptFrom: body.adoptFrom ?? null,
	});
	if (gate.action === "skip") {
		return Response.json({ ok: true, skipped: true, ...(lost && row?.status === "running" ? { lost: true } : {}) });
	}
	// Only the machine that runs a job gives it back. It sends this again when the answer was lost, and another may run the job by then.
	const givenBack = body.release === true || body.questionYield === true;
	if (givenBack && (row.status !== "running" || (heldBy && caller && heldBy !== caller))) {
		return Response.json({ ok: true, skipped: true });
	}
	if (Array.isArray(body.spawn) || body.children === true) {
		if (!row || row.status !== "running" || !heldBy || heldBy !== caller) {
			return Response.json({ ok: true, skipped: true });
		}
		if (Array.isArray(body.spawn)) {
			const rows = body.spawn
				.filter((args): args is Record<string, unknown> => !!args && typeof args === "object" && !Array.isArray(args))
				.slice(0, 12)
				.map((args) => ({
					user_id: row.user_id as string,
					tool: row.tool as string,
					// A HighLevel workflow's stamps are its parent row's, never what the machine sends.
					args: { ...withoutWorkflowStamps(args), ...workflowStampsOf(row.args), __parentJobId: body.jobId, __comfyJob: true, __workerOnly: true },
					status: "pending",
					attempts: 0,
					instance_id: null,
				}));
			if (!rows.length) return Response.json({ ok: true, spawned: [] });
			const { data: spawned, error: spawnError } = await supabase.from("mcp_jobs").insert(rows).select("id");
			if (spawnError) return Response.json({ error: spawnError.message }, { status: 500 });
			callForNewJobs();
			return Response.json({ ok: true, spawned: (spawned ?? []).map((r) => r.id as string) });
		}
		const { data: children, error: childError } = await supabase
			.from("mcp_jobs")
			.select("id, status, result, error, instance_id, updated_at")
			.eq("user_id", row.user_id as string)
			.eq("args->>__parentJobId", body.jobId)
			.order("created_at", { ascending: true });
		if (childError) return Response.json({ error: childError.message }, { status: 500 });
		return Response.json({ ok: true, children: children ?? [] });
	}
	if (body.release === true) {
		const wait = typeof body.visionJobId === "string" ? body.visionJobId : "";
		if (!wait) return Response.json({ error: "visionJobId required" }, { status: 400 });
		const prev =
			row?.args && typeof row.args === "object" && !Array.isArray(row.args)
				? (row.args as Record<string, unknown>)
				: {};
		update.status = "pending";
		update.claimed_by = null;
		update.instance_id = null;
		update.started_at = null;
		update.finished_at = null;
		update.args = {
			...prev,
			__visionWait: wait,
			__requeuedAt: Date.now(),
			// Counted so a run blocks on one scene timeline at most (vision-wait.ts).
			[VISION_WAITS_ARG]: priorVisionWaits(prev) + 1,
		};
	}
	if (body.questionYield === true) {
		if (!Array.isArray(body.completions)) {
			return Response.json({ error: "completions required" }, { status: 400 });
		}
		const prev =
			row?.args && typeof row.args === "object" && !Array.isArray(row.args)
				? (row.args as Record<string, unknown>)
				: {};
		update.status = "pending";
		update.claimed_by = null;
		update.instance_id = null;
		update.started_at = null;
		update.finished_at = null;
		update.args = { ...prev, __qwenCompletions: body.completions, __requeuedAt: Date.now() };
	}
	if (body.status === "running" && !row?.started_at) {
		update.started_at = nowIso;
	}
	const incomingProgress: JobProgressBlob | null =
		body.progress != null && typeof body.progress === "object" && !Array.isArray(body.progress)
			? body.progress
			: typeof body.progress === "number"
				? {
						progress: body.progress,
						message: body.progressMessage,
						phase: body.progressPhase,
						source: body.progressSource,
						value: body.progressValue,
						max: body.progressMax,
					}
				: body.progressMessage || body.progressPhase
					? {
							message: body.progressMessage,
							phase: body.progressPhase,
							source: body.progressSource,
							value: body.progressValue,
							max: body.progressMax,
						}
					: null;
	if (incomingProgress) {
		update.progress = {
			...mergeWorkerJobProgress(row?.progress, incomingProgress),
			// When the step last moved: a machine checking in on a step that never moves is stuck.
			stepAt: stepAtFor(row?.progress, incomingProgress, Date.now()),
		};
	}
	// Back to pending: the row says what it waits on, not the box's last stamp.
	if (body.release === true) update.progress = parkedJobProgress(row?.progress, "vision");
	else if (body.questionYield === true) update.progress = parkedJobProgress(row?.progress, "yield");
	// Finished: no running stamp outlives the job (settledJobProgress).
	if (body.status === "done" || body.status === "error") {
		const settled = settledJobProgress(
			update.progress ?? row?.progress,
			body.status,
			incomingProgress?.message ?? null,
		);
		if (settled) update.progress = settled;
	}
	// Everything saved below besides the job's own row goes where these arguments name.
	if ((body.status === "done" || body.status === "error") && row.args && typeof row.args === "object") {
		row.args = await withOwnTargets(supabase, { id: body.jobId, userId: String(row.user_id ?? ""), args: row.args as Record<string, unknown> });
	}
	/** Set when what the machine made could not be kept, a HighLevel workflow's file where its save stamp says or a transcript: the job fails with this. */
	let saveFailure: string | null = null;
	const failSave = (why: string) => {
		saveFailure = why;
		update.status = "error";
		update.error = why;
		update.result = { ok: false, error: why };
	};
	/** The files the machine staged. They go once the row is written, or once it says that nobody waits for this finish. */
	const staged: string[] = [];
	if (body.status === "done" && body.result != null) {
		if (row?.tool && generatedPersistSpec(row.tool)) {
			try {
				update.result = await finalizeGeneratedMediaResult({
					supabase,
					userId: row.user_id as string,
					tool: row.tool as string,
					args: (row.args ?? {}) as Record<string, unknown>,
					result: body.result,
					jobId: body.jobId,
					// The machine reported this URL: read only its job's staging, or a public address.
					stagingOnly: true,
					staged,
				});
			} catch (e) {
				const warning = e instanceof Error ? e.message : String(e);
				if (e instanceof WorkflowSaveError) {
					// A HighLevel workflow's file that is not in its stamp's place: the step failed, and
					// the row says so (lib/storage/workflow-save.ts). The machine did its work: its own
					// outcome below stays a success.
					failSave(warning);
				} else {
					update.result =
						body.result && typeof body.result === "object" && !Array.isArray(body.result)
							? { ...(body.result as Record<string, unknown>), storageWarning: warning }
							: body.result;
				}
			}
		}
		if (row?.tool && isMeshGenerateTool(String(row.tool))) {
			try {
				update.result = await attachGeneratedMeshFromJob({
					supabase,
					userId: row.user_id as string,
					args: (row.args ?? {}) as Record<string, unknown>,
					result: update.result ?? body.result,
				});
			} catch (e) {
				console.warn("[worker/jobs] mesh object attach failed", e);
			}
		}
	}
	if (
		row?.tool &&
		isSaladTranscribeTool(String(row.tool)) &&
		(body.status === "running" || body.status === "done" || body.status === "error")
	) {
		// The words are on the transcript row and in transcribe_chunks; the job
		// row keeps the counts, so the row every pending scan reads stays small.
		// A chunk whose save failed leaves a gap, and resume restarts there.
		if (body.status === "running" && body.result !== undefined) update.result = runningJobResult(body.result);
		// A finished transcript is saved at the second try, or the job says that it was not: done would name a transcript that is nowhere.
		for (let tries = body.status === "done" ? 2 : 1; tries > 0; tries--) {
			try {
				// A resumed worker sends only the chunks it transcribed; `stored` is
				// the whole transcript the row got, so the preview counts every word.
				const stored = await persistTranscribeJob(supabase, {
					tool: String(row.tool),
					userId: String(row.user_id ?? ""),
					args: (row.args ?? {}) as Record<string, unknown>,
					status: body.status,
					result: body.result,
					error: body.error,
				});
				if (body.status === "done") {
					const transcript =
						stored ??
						(body.result &&
						typeof body.result === "object" &&
						!Array.isArray(body.result)
							? (body.result as { transcript?: Parameters<typeof transcriptPreview>[0] })
									.transcript
							: null);
					update.result = transcriptPreview(transcript);
				}
				break;
			} catch (e) {
				console.warn("[worker/jobs] transcribe persist failed", e);
				if (body.status === "done" && tries === 1) failSave(`The transcript could not be saved: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
	}
	if (row?.tool === "source_search_vision" && body.status === "done") {
		try {
			const { finishSegmentSearch } = await import("@/lib/source/vision/segments");
			const finished = await finishSegmentSearch({
				supabase,
				args: (row.args ?? {}) as Record<string, unknown>,
				result: update.result ?? body.result,
			});
			if (finished) update.result = finished;
		} catch (e) {
			console.warn("[worker/jobs] segment search failed", e);
		}
	}
	// The row write. JOB_LEASES and JOB_RESULT_OFFLOAD_BYTES add to it
	// (lib/mcp/job-leases.ts, lib/mcp/job-results.ts); with both off `fields`
	// is `update` itself. The domain writes above and below read `update`,
	// never `fields`.
	const now = Date.now();
	const offloadBytes = resultOffloadBytes();
	const stored: StoredResult | null =
		offloadBytes > 0 && finishedResultMayMove({ status: body.status, result: update.result, args: row?.args })
			? await storeJobResult(supabase, { jobId: body.jobId, result: update.result, maxBytes: offloadBytes })
			: null;
	const fields = withRowExtras(update, {
		...(leases && finishEpoch == null
			? leaseWriteColumns({ row, nextStatus: update.status, caller, adoptFrom: body.adoptFrom ?? null, now })
			: {}),
		...(stored?.ref ? { result: stored.result, result_ref: stored.ref } : {}),
	});
	if (finishEpoch != null && caller) {
		const finished = await finishJobLease(jobRpc(supabase), {
			jobId: body.jobId,
			owner: caller,
			epoch: finishEpoch,
			status: body.status === "error" || saveFailure ? "error" : "done",
			result: fields.result,
			error: saveFailure ?? (typeof body.error === "string" ? body.error : null),
			durationMs: leaseDurationMs(body.duration_ms),
		});
		if ("error" in finished || finished.state !== "ok") await discardJobResult(supabase, stored?.ref);
		if ("error" in finished) return Response.json({ error: finished.error }, { status: 500 });
		await dropStagedFiles(supabase, String(row.user_id), staged);
		if (finished.state !== "ok") {
			const reply = finishStateReply(finished.state);
			return Response.json(reply.body, { status: reply.status });
		}
		const rest = finishFollowUpColumns(fields);
		if (Object.keys(rest).length) {
			const { error: restError } = await supabase.from("mcp_jobs").update(rest).eq("id", body.jobId);
			if (restError) console.warn("[worker/jobs] leased finish follow-up failed", body.jobId, restError.message);
		}
	} else {
		let write = supabase
			.from("mcp_jobs")
			.update(fields)
			.eq("id", body.jobId)
			.in("status", finishedWhilePaused ? ["paused"] : gate.statuses);
		if (body.adoptFrom) write = write.eq("instance_id", body.adoptFrom);
		if (givenBack && heldBy) write = write.eq("instance_id", heldBy);
		if (leases && body.adoptFrom) write = write.or(`lease_until.is.null,lease_until.lt.${nowIso}`);
		const { data: written, error } = await write.select("id").maybeSingle();
		if ((error || !written) && stored?.ref) await discardJobResult(supabase, stored.ref);
		if (error) return Response.json({ error: error.message }, { status: 500 });
		await dropStagedFiles(supabase, String(row.user_id), staged);
		if (!written) return Response.json({ ok: true, skipped: true });
	}
	// A user's own device failed a heavy job for an environmental reason: count
	// it on that device's row. Two in ten minutes and dispatch routes that class
	// around the device for half an hour (lib/mcp/device-circuit-breaker.ts).
	// A box (instance_id set) has its own fleet health; this is for tabs.
	if (body.status === "error" && row && !heldBy && !caller) {
		try {
			await recordDeviceFailure(supabase, {
				userId: typeof row.user_id === "string" ? row.user_id : null,
				deviceId: typeof (row as { claimed_by?: unknown }).claimed_by === "string" ? ((row as { claimed_by: string }).claimed_by) : null,
				tool: String(row.tool ?? ""),
				message: body.error ?? null,
			});
		} catch (e) {
			console.warn("[worker/jobs] device breaker write failed", e);
		}
	}
	// Three failed jobs of one lane in a row and that machine is not given that
	// lane again until it is cleared (lib/fleet/lane-holds.ts). Rented and own
	// machines only: a page's or the desktop app's handbacks are not failures.
	// A publish mid-job (a missing code file, a page that reloaded) is not the machine's failure.
	const countsAgainstMachine =
		body.status === "done" || failureCountsAgainstMachine(typeof body.error === "string" ? body.error : null);
	if (
		(body.status === "done" || body.status === "error") &&
		countsAgainstMachine &&
		caller &&
		checkInRunner(caller) === "machine" &&
		row?.tool
	) {
		const lane = laneForTool(String(row.tool), (row.args as Record<string, unknown> | null) ?? null);
		if (lane) {
			const supabaseForHolds = supabase;
			after(() =>
				recordLaneOutcome(supabaseForHolds, caller, lane, {
					ok: body.status === "done",
					jobId: body.jobId,
					tool: String(row.tool),
					error: typeof body.error === "string" ? body.error : null,
				}),
			);
		}
	}
	if (
		(body.status === "done" || body.status === "error") &&
		row?.args &&
		typeof row.args === "object"
	) {
		try {
			await syncAiContentSegmentFromJob({
				supabase,
				args: row.args as Record<string, unknown>,
				result: (update.result ?? body.result) as unknown,
				status: body.status === "done" ? "done" : "error",
				userId: String(row.user_id ?? ""),
				jobId: body.jobId,
			});
		} catch (e) {
			console.warn("[worker/jobs] ai-content segment sync failed", e);
		}
		try {
			await syncAvatarAppearanceFromJob({
				supabase,
				args: row.args as Record<string, unknown>,
				result: (update.result ?? body.result) as unknown,
				status: body.status === "done" ? "done" : "error",
			});
		} catch (e) {
			console.warn("[worker/jobs] avatar appearance sync failed", e);
		}
		try {
			await syncAvatarLooksFromJob({
				supabase,
				args: row.args as Record<string, unknown>,
				result: (update.result ?? body.result) as unknown,
				status: body.status === "done" ? "done" : "error",
			});
		} catch (e) {
			console.warn("[worker/jobs] avatar looks sync failed", e);
		}
		try {
			await syncLookPlateFromJob({
				supabase,
				userId: typeof row.user_id === "string" ? row.user_id : undefined,
				args: row.args as Record<string, unknown>,
				result: (update.result ?? body.result) as unknown,
				status: body.status === "done" ? "done" : "error",
			});
		} catch (e) {
			console.warn("[worker/jobs] look plate sync failed", e);
		}
		try {
			await syncLookComposeFromJob({
				supabase,
				userId: typeof row.user_id === "string" ? row.user_id : undefined,
				args: row.args as Record<string, unknown>,
				result: (update.result ?? body.result) as unknown,
				status: body.status === "done" ? "done" : "error",
			});
		} catch (e) {
			console.warn("[worker/jobs] look compose sync failed", e);
		}
		try {
			await continueLooksAfterAnchor({
				supabase,
				userId: typeof row.user_id === "string" ? row.user_id : undefined,
				args: row.args as Record<string, unknown>,
				result: (update.result ?? body.result) as unknown,
				status: body.status === "done" ? "done" : "error",
			});
		} catch (e) {
			console.warn("[worker/jobs] look anchor continue failed", e);
		}
		try {
			await continueLooksAfterVision({
				supabase,
				args: row.args as Record<string, unknown>,
				status: body.status === "done" ? "done" : "error",
			});
		} catch (e) {
			console.warn("[worker/jobs] look vision continue failed", e);
		}
		if (row?.tool === "source_index_segments") {
			try {
				const { persistSegmentIndexResult } = await import(
					"@/lib/source/vision/segments"
				);
				type SegmentIndexResult = import("@/lib/source/vision/segments").SegmentIndexResult;
				const args = (row.args ?? {}) as Record<string, unknown>;
				const files = jobFilesFromArgs(args);
				if (body.status === "done") {
					await persistSegmentIndexResult({
						supabase,
						userId: String(row.user_id ?? ""),
						pipelineId: typeof args.pipelineId === "string" ? args.pipelineId : null,
						result: (update.result ?? body.result) as SegmentIndexResult,
						files,
					});
				}
			} catch (e) {
				console.warn("[worker/jobs] segment index persist failed", e);
			}
		}
		// Who is talking: each file's voices and turns, and its face rows labelled.
		if (row?.tool === "source_index_speakers") {
			try {
				const files = jobFilesFromArgs((row.args ?? {}) as Record<string, unknown>);
				const speakers = await import("@/lib/source/vision/speakers");
				if (body.status === "done") {
					await speakers.persistSpeakerResult({
						supabase,
						userId: String(row.user_id ?? ""),
						result: (update.result ?? body.result) as import("@/lib/source/vision/speakers").SpeakerIndexResult,
						files,
					});
				} else if (body.status === "error") {
					await speakers.markSpeakersError(supabase, files, String(body.error ?? "the speakers pass failed"));
				}
			} catch (e) {
				console.warn("[worker/jobs] speakers persist failed", e);
			}
		}
		if (row?.tool === "source_index_vision" && body.status === "done") {
			try {
				const args = row.args as Record<string, unknown>;
				const result = (update.result ?? body.result) as {
					ok: boolean;
					chunked?: boolean;
					files?: Array<{
						provider: string;
						fileId: string;
					}>;
				};
				const save = {
					supabase,
					userId: String(row.user_id ?? ""),
					pipelineId:
						typeof args.pipelineId === "string" ? args.pipelineId : null,
					result,
					avatarIds: Array.isArray(args.avatarIds)
						? args.avatarIds.filter((id): id is string => typeof id === "string")
						: [],
					objectIds: Array.isArray(args.objectIds)
						? args.objectIds.filter((id): id is string => typeof id === "string")
						: [],
					// A per-file job (__batchId) leaves the links to its batch's last job.
					args,
					jobId: body.jobId,
				};
				if (result?.chunked) await finishChunkedVisionIndex(save);
				else await persistVisionIndexResult(save);
			} catch (e) {
				console.warn("[worker/jobs] source vision persist failed", e);
			}
		}
		// What a media_understand on a library file saw, or where a moments
		// pass left each file (lib/source/vision/moments.ts).
		if (
			body.status === "done" &&
			(row?.tool === "media_understand" || row?.tool === "source_index_moments")
		) {
			try {
				await saveMomentsFromJob(supabase, row, update.result ?? body.result);
			} catch (e) {
				console.warn("[worker/jobs] moments persist failed", e);
			}
		}
		// Captions left for a next piece are queued behind whatever else is waiting (moment-pieces.ts).
		let momentsContinue = false;
		if (body.status === "done" && row?.tool === "source_index_moments" && typeof row.user_id === "string") {
			try {
				const { continueMomentsJob } = await import("@/lib/source/vision/moment-pieces");
				momentsContinue = !!(await continueMomentsJob(
					supabase,
					{ id: body.jobId, tool: row.tool, userId: row.user_id, args: row.args },
					update.result ?? body.result,
				));
			} catch (e) {
				console.warn("[worker/jobs] next captions piece not queued", e);
			}
		}
		// A reindex: what the new pass did not write again goes now it is done. Once, after the last piece.
		if (body.status === "done" && row && !momentsContinue) {
			try {
				const { finishReindexJob } = await import("@/lib/source/vision/reindex");
				await finishReindexJob(supabase, { id: body.jobId, tool: row.tool, args: row.args });
			} catch (e) {
				console.warn("[worker/jobs] reindex cleanup failed", e);
			}
		}
		// A copy of each file's index in the person's own storage, once its passes are at rest (index-copy.ts). Never throws.
		if (body.status === "done" && row && !momentsContinue && typeof row.user_id === "string" && String(row.tool).startsWith("source_index_")) {
			const { saveIndexCopiesAfterJob } = await import("@/lib/source/vision/index-copy");
			await saveIndexCopiesAfterJob(supabase, { tool: String(row.tool), userId: row.user_id, args: row.args });
		}
		// The QC verdict onto the review item (lib/pipeline/queue-qc.ts).
		if (body.status === "done" && row?.tool === "queue_qc_render") {
			try {
				const { saveQueueQcFromJob } = await import("@/lib/pipeline/queue-qc");
				await saveQueueQcFromJob(supabase, {
					id: body.jobId,
					args: row.args,
					result: update.result ?? body.result,
					where: "box",
				});
			} catch (e) {
				console.warn("[worker/jobs] queue qc persist failed", e);
			}
		}
		// After videos → Auto-approve: a clip with its text and a passed check gets its posting time. Never throws.
		if (body.status === "done" && row?.tool && typeof row.user_id === "string") {
			const { autoPostAfterJobSafely } = await import("@/lib/pipeline/agent/auto-post");
			await autoPostAfterJobSafely(supabase, { tool: String(row.tool), userId: row.user_id, args: row.args });
		}
		if (body.status === "error" && row?.tool) {
			// Vision / segment index rows, set room locks, generation segments,
			// Product Lab items. The transcript row was written above.
			await syncDomainOnJobEnd(
				supabase,
				{
					id: body.jobId,
					tool: String(row.tool),
					user_id: String(row.user_id ?? ""),
					args: row.args as Record<string, unknown>,
				},
				{
					status: "error",
					error: String(body.error ?? `${String(row.tool)} failed`),
				},
				{ transcriptSynced: isSaladTranscribeTool(String(row.tool)) },
			);
			// Whisper or Kokoro that would not load in this box's tab: the box
			// stops being offered that work (lib/fleet/capability-outcome.ts).
			await recordCapabilityFromOutcome(supabase, {
				instanceId: heldBy ?? caller ?? null,
				jobId: body.jobId,
				tool: String(row.tool),
				args: row.args as Record<string, unknown>,
				error: String(body.error ?? ""),
				progress: row.progress,
			});
		}
		if (saveFailure && isSaladTranscribeTool(String(row.tool))) {
			// The file's own row, which still says "processing".
			await syncDomainOnJobEnd(
				supabase,
				{ id: body.jobId, tool: String(row.tool), user_id: String(row.user_id ?? ""), args: row.args as Record<string, unknown> },
				{ status: "error", error: saveFailure },
			);
		}
		if (body.status === "done" && row?.tool) {
			// A job that finished here takes back the `fail` an earlier job wrote (capability-outcome.ts).
			await clearCapabilityFromSuccess(supabase as never, {
				instanceId: heldBy ?? caller ?? null,
				jobId: body.jobId,
				tool: String(row.tool),
				args: row.args as Record<string, unknown>,
			});
			try {
				await syncProductLabOnJobDone(
					supabase,
					{ id: body.jobId, tool: String(row.tool) },
					update.result ?? body.result,
				);
			} catch (e) {
				console.warn("[worker/jobs] product lab sync failed", e);
			}
		}
		if (body.status === "done" && row?.tool === "clip_generate_ideas") {
			try {
				const { applyClipIdeasFromJob } = await import(
					"@/lib/pipeline/agent/apply-clip-ideas"
				);
				const userId = String(row.user_id ?? "");
				const args = row.args as Record<string, unknown>;
				await applyClipIdeasFromJob({
					supabase,
					userId,
					args,
					result: update.result ?? body.result,
				});
			} catch (e) {
				console.warn("[worker/jobs] applyClipIdeasFromJob failed", e);
			}
		}
		if (
			body.status === "done" &&
			row?.tool &&
			isPipelineRenderTool(String(row.tool))
		) {
			try {
				const args = row.args as Record<string, unknown>;
				await enqueueSocialCopyForRendered({
					supabase,
					userId: String(row.user_id ?? ""),
					pipelineId: typeof args.pipelineId === "string" ? args.pipelineId : "",
					result: update.result ?? body.result,
				});
			} catch (e) {
				console.warn("[worker/jobs] social copy enqueue failed", e);
			}
		}
	}
	let chunkSaved = false;
	if (
		body.visionChunk &&
		row?.tool === "source_index_vision" &&
		body.visionChunk.provider &&
		body.visionChunk.fileId &&
		jobHoldingFile([row], body.visionChunk.provider, body.visionChunk.fileId)
	) {
		try {
			const args = (row.args ?? {}) as Record<string, unknown>;
			await persistVisionIndexChunk({
				supabase,
				userId: String(row.user_id ?? ""),
				pipelineId: typeof args.pipelineId === "string" ? args.pipelineId : null,
				chunk: body.visionChunk,
				args,
				jobId: body.jobId,
			});
			chunkSaved = true;
		} catch (e) {
			console.warn("[worker/jobs] vision chunk persist failed", e);
		}
	}
	if (
		body.segmentChunk &&
		row?.tool === "source_index_segments" &&
		body.segmentChunk.provider &&
		body.segmentChunk.fileId &&
		jobHoldingFile([row], body.segmentChunk.provider, body.segmentChunk.fileId)
	) {
		try {
			const { persistSegmentChunk } = await import("@/lib/source/vision/segments");
			const args = (row.args ?? {}) as Record<string, unknown>;
			await persistSegmentChunk({
				supabase,
				userId: String(row.user_id ?? ""),
				pipelineId: typeof args.pipelineId === "string" ? args.pipelineId : null,
				chunk: body.segmentChunk,
			});
			chunkSaved = true;
		} catch (e) {
			console.warn("[worker/jobs] segment chunk persist failed", e);
		}
	}
	if (
		body.speakerChunk?.ok &&
		row?.tool === "source_index_speakers" &&
		body.speakerChunk.provider &&
		body.speakerChunk.fileId &&
		jobHoldingFile([row], body.speakerChunk.provider, body.speakerChunk.fileId)
	) {
		try {
			const { persistSpeakerChunk } = await import("@/lib/source/vision/speakers");
			await persistSpeakerChunk({ supabase, userId: String(row.user_id ?? ""), chunk: body.speakerChunk });
			chunkSaved = true;
		} catch (e) {
			console.warn("[worker/jobs] speakers chunk persist failed", e);
		}
	}
	// Who is talking, a piece at a time: the people counted, or one separated
	// piece of a file's sound, kept so a box that adopts the job resumes inside
	// the file (lib/source/vision/speaker-parts.ts).
	if (body.speakerPart !== undefined && row?.tool === "source_index_speakers") {
		try {
			const { saveSpeakerPart, speakerPartFromBody } = await import("@/lib/source/vision/speaker-parts");
			const part = speakerPartFromBody(body.speakerPart);
			if (part && jobHoldingFile([row], part.provider, part.fileId)) {
				await saveSpeakerPart(supabase, part);
				chunkSaved = true;
			}
		} catch (e) {
			console.warn("[worker/jobs] speaker part persist failed", e);
		}
	}
	const moments = momentChunkFromBody(body.momentChunk);
	if (
		moments &&
		row &&
		(row.tool === "media_understand" || row.tool === "source_index_moments") &&
		jobHoldingFile([row], moments.provider, moments.fileId)
	) {
		try {
			await persistMomentChunk(supabase, moments, {
				filename: momentFileName(row.args, moments.provider, moments.fileId),
			});
			chunkSaved = true;
		} catch (e) {
			console.warn("[worker/jobs] moment chunk persist failed", e);
		}
	}
	// How far a box's index of each file got goes on the file's own row too,
	// so a retry or a re-queued job resumes there (lib/source/vision/saved-resume.ts).
	// A face re-index notes none: it saves faces alone, and starts every file over.
	if (row?.tool === "source_index_vision" && body.status === "running" && body.result !== undefined && !isFaceReindexJob(row.args)) {
		try {
			const { noteVisionIndexReach } = await import("@/lib/source/vision/saved-resume");
			await noteVisionIndexReach(supabase, body.jobId, body.result);
		} catch (e) {
			console.warn("[worker/jobs] vision index reach note failed", e);
		}
	}
	return Response.json({ ok: true, saved: chunkSaved });
	};
	return typeof row.user_id === "string" && row.user_id ? withStoreAccount(row.user_id, rest) : rest();
}

/** Memory and model-load failures are the device's; a bad argument is not. */
const DEVICE_FAULT = /out of memory|device lost|\bOOM\b|failed to load|model (?:load|download)|WebGPU|not enough memory|budget/i;

async function recordDeviceFailure(
	supabase: ReturnType<typeof getServiceSupabase>,
	input: { userId: string | null; deviceId: string | null; tool: string; message: string | null },
): Promise<void> {
	if (!input.userId || !input.deviceId) return;
	const demand = toolDemand(input.tool);
	if (!isBreakerClass(demand)) return;
	const msg = input.message ?? "";
	// A "Not now" to a download is the person's answer, not the device failing.
	if (isDeclinedDownloadError(msg)) return;
	if (!isRetryableBrowserError(msg) && !DEVICE_FAULT.test(msg)) return;
	const { data: session } = await supabase
		.from("device_sessions")
		.select("id, recent_failures")
		.eq("user_id", input.userId)
		.eq("device_id", input.deviceId)
		.order("last_seen_at", { ascending: false })
		.limit(1)
		.maybeSingle();
	if (!session) return;
	const now = Date.now();
	const next = recordFailure(parseBreakerState(session.recent_failures, now), demand, now);
	await supabase.from("device_sessions").update({ recent_failures: next }).eq("id", session.id);
}

/** The service client's rpc() as lib/mcp/job-leases.ts calls it. */
function jobRpc(supabase: ReturnType<typeof getServiceSupabase>): JobRpc {
	return async (fn, params) => {
		const { data, error } = await supabase.rpc(fn, params);
		return { data, error: error ? { message: error.message } : null };
	};
}

/**
 * `renew: { epoch, progress? }` from a v2 holder: one renew_mcp_job_lease
 * call (lib/mcp/job-leases.ts).
 */
async function renewLease(jobId: string, owner: string | null, raw: unknown): Promise<Response> {
	const renew = parseRenew(raw);
	if (!renew) return Response.json({ error: "renew.epoch required" }, { status: 400 });
	if (!owner) return Response.json({ error: "instance_id required" }, { status: 400 });
	const supabase = getServiceSupabase();
	const now = Date.now();
	// When the step last moved (lib/mcp/job-progress.ts stepAtFor): read only for a renew that reports one.
	let progress = renew.progress;
	if (progress) {
		const { data: current } = await supabase.from("mcp_jobs").select("progress").eq("id", jobId).maybeSingle();
		progress = { ...progress, stepAt: stepAtFor(current?.progress, progress, now) };
	}
	const renewed = await renewJobLease(jobRpc(supabase), {
		jobId,
		owner,
		epoch: renew.epoch,
		progress,
	});
	if ("error" in renewed) return Response.json({ error: renewed.error }, { status: 500 });
	return Response.json(renewReply(renewed.state, renewed.leaseUntil));
}

/**
 * `release: { epoch, notBeforeMs?, argsPatch? }` from a v2 holder giving a
 * claimed job back: one release_mcp_job call, which returns the row to
 * pending (held notBeforeMs), clears the lease and merges argsPatch, only
 * while the caller still holds it at that epoch. Not behind JOB_LEASES, like
 * renew. `release: true` (the clip-idea put-back) keeps its own branch.
 */
async function releaseLease(jobId: string, owner: string | null, raw: unknown): Promise<Response> {
	const release = parseRelease(raw);
	if (!release) return Response.json({ error: "release.epoch required" }, { status: 400 });
	if (!owner) return Response.json({ error: "instance_id required" }, { status: 400 });
	const released = await releaseJobLease(jobRpc(getServiceSupabase()), { jobId, owner, ...release });
	if ("error" in released) return Response.json({ error: released.error }, { status: 500 });
	return Response.json(releaseReply(released.state));
}
