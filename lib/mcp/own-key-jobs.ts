/**
 * Clip ideas and social captions answered through an AI key on the server.
 * Nothing new starts here any more: a person's own key goes with the job to a
 * browser page as a one-job pass,
 * and since 2026-12-17 so does a
 * HighLevel workflow's key (an agency's or a location's): those jobs wait for
 * one of our boxes. The sweep below only finishes a run already started here.
 *
 * A language job normally waits in `mcp_jobs` for a language box: the box asks
 * /api/worker/text-llm for the next prompt, answers it and posts the answer
 * back (lib/fleet/qwen38-text-job.ts). When the account on the job row chose a
 * key for that kind of work, the server runs the same tool code here and
 * answers each prompt with `completeForUser`:
 *
 *  - No box is handed the job (lib/llm/own-keys/job-gate.ts, read by the fleet
 *    gate), so no plan is checked and no credit is spent on it.
 *  - The row goes `pending` → `running` with `claimed_by: "own-key"`. A run is
 *    a slice: it answers until the job is done or its time is up, then leaves
 *    the row `claimed_by: "own-key:idle"` for the next slice. Answers are kept
 *    by job (mcp_job_llm_answers), so a slice starts where the last stopped.
 *  - Slices are started by the relay when it queues the job (`kickOwnKeyJob`)
 *    and by the upkeep pass (lib/fleet/upkeep.ts, `sweepOwnKeyJobs`), which
 *    also takes jobs other code put in the table directly.
 *  - A job that waits on a scene timeline goes back to `pending` with
 *    `__visionWait`, as a box's release does, and is taken again when the
 *    timeline ends.
 *  - If the key stops working the row goes back to `pending` marked
 *    `__ownKeyOff`, and a box finishes it like any other job.
 *
 * The account is always the row's `user_id`. The key is opened inside
 * `completeForUser` and nowhere else: nothing here reads it, and nothing made
 * from it is written to the row, its answers, its result or a log.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Qwen38Step, stepQwen38TextJob } from "@/lib/fleet/qwen38-text-job";
import { answerKeyHash, loadJobAnswers, saveJobAnswer, seedAnswersFromEarlierTries } from "@/lib/fleet/text-llm-answers";
import {
	clipJobReadyAfterVision,
	priorVisionWaits,
	SPAN_TIMELINE_ARG,
	VISION_WAITS_ARG,
	visionGaveUpArgs,
	visionWaitJobId,
} from "@/lib/fleet/vision-wait";
import { type LlmCompleteOpts, LlmPause } from "@/lib/llm/complete-slot";
import { completeForUser, OwnKeyAccountError, ownKeyChoicesFor } from "@/lib/llm/own-keys";
import {
	OWN_KEY_HOLDER,
	OWN_KEY_IDLE,
	OWN_KEY_LABEL_ARG,
	OWN_KEY_OFF_ARG,
	ownKeyJobUse,
	ownKeyOffNote,
	ownKeyUseForTool,
	hasWorkflowKeyArg,
	type WorkflowKeyRef,
	workflowKeyNote,
	workflowKeyRef,
} from "@/lib/llm/own-keys/job-tools";
import type { OwnKeyRequest, OwnKeyUse } from "@/lib/llm/own-keys/uses";
import type { WorkflowKeyJob } from "@/lib/llm/own-keys/workflow-models";
import { languageStepProgress, parkedJobProgress, settledJobProgress } from "./job-progress";

/** The columns a slice reads. */
const COLUMNS = "id, user_id, tool, args, status, claimed_by, progress, created_at, started_at, updated_at";

export type OwnKeyJobRow = {
	id: string;
	user_id: string;
	tool: string;
	args: Record<string, unknown> | null;
	status: string;
	claimed_by: string | null;
	progress: unknown;
	created_at?: string | null;
	started_at?: string | null;
	updated_at: string;
};

/**
 * How one slice left the job: finished, failed, out of time (`idle`), waiting
 * on a scene timeline (`parked`), handed to a box (`box`), or no longer ours
 * (`lost`: cancelled, paused or taken while the slice ran).
 */
export type OwnKeySliceOutcome = "done" | "error" | "idle" | "parked" | "box" | "lost";

/** The first slice runs inside the request that queued the job. The shortest such route allows 60 s. */
export const OWN_KEY_KICK_BUDGET_MS = 40_000;
/** A slice writes `updated_at` this often, so the stalled-job sweep (lib/mcp/job-staleness.ts) leaves it alone. */
const HEARTBEAT_MS = 15_000;
/** A held job this quiet lost its slice (the function was stopped): the next sweep takes it. */
const HOLDER_QUIET_MS = 60_000;
/** Waits before asking again when the provider is limiting the key or not answering. */
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000];

/** What a slice needs from the rest of the app. Tests pass their own. */
export interface OwnKeyJobDeps {
	step: typeof stepQwen38TextJob;
	/** The result as the row keeps it. */
	shapeResult: (db: SupabaseClient, job: OwnKeyJobRow, result: Record<string, unknown>) => Promise<unknown>;
	afterDone: (db: SupabaseClient, job: OwnKeyJobRow, result: unknown) => Promise<void>;
	afterError: (db: SupabaseClient, job: OwnKeyJobRow, error: string) => Promise<void>;
	/** True while another live job of this account must finish first (its transcription). */
	blocked: (db: SupabaseClient, job: OwnKeyJobRow) => Promise<boolean>;
	/** Best effort: bring a box up for a job handed back to the queue. */
	wakeBox: (job: OwnKeyJobRow) => Promise<void>;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
	retryDelaysMs: readonly number[];
	/**
	 * An agency's or a location's own AI key, for a job a HighLevel workflow
	 * queued (WORKFLOW_KEY_ARG). The HighLevel workflows integration by default.
	 */
	workflowKey?: WorkflowKeyDeps;
}

export interface WorkflowKeyDeps {
	/** The model the scope's key writes this kind of work with (its choice per job, else its default). */
	model: (db: SupabaseClient, ref: WorkflowKeyRef, use: OwnKeyUse) => Promise<string>;
	/** One answer; recorded in provider_usage against the scope, with the job's id. */
	complete: (
		db: SupabaseClient,
		ref: WorkflowKeyRef,
		request: OwnKeyRequest,
		signal: AbortSignal | undefined,
		work: { use: OwnKeyUse; jobId: string },
	) => Promise<{ text: string }>;
	label: (ref: WorkflowKeyRef) => string;
}

/** The workflow job a queued tool's kind of work is: clip ideas, or writing (social copy and the rest). */
function workflowJobFor(use: OwnKeyUse): WorkflowKeyJob {
	return use === "clipping" ? "clipping" : "contentWriting";
}

/** The workflows integration, loaded only when a workflow job runs. */
function workflowKeyDeps(deps: OwnKeyJobDeps): WorkflowKeyDeps {
	if (deps.workflowKey) return deps.workflowKey;
	const load = () => import("@/integrations/highlevel-workflows");
	return {
		model: async (db, ref, use) => (await load()).workflowKeyModel(db, ref, workflowJobFor(use)),
		complete: async (db, ref, request, signal, work) =>
			(await load()).completeWithWorkflowKey(db, ref, request, signal, { job: workflowJobFor(work.use), jobId: work.jobId }),
		label: (ref) => ({ anthropic: "Claude", openai: "OpenAI", gemini: "Gemini" })[ref.provider],
	};
}

function realDeps(): OwnKeyJobDeps {
	return {
		step: async (input) => (await import("@/lib/fleet/qwen38-text-job")).stepQwen38TextJob(input),
		shapeResult: async (_db, _job, result) => result,
		afterDone: async (db, job, result) => {
			if (job.tool !== "clip_generate_ideas") return;
			const { applyClipIdeasFromJob } = await import("@/lib/pipeline/agent/apply-clip-ideas");
			const args = job.args ?? {};
			await applyClipIdeasFromJob({ supabase: db as never, userId: job.user_id, args, result });
		},
		afterError: async (db, job, error) => {
			const { syncDomainOnJobEnd } = await import("./job-domain-sync");
			await syncDomainOnJobEnd(db, { id: job.id, tool: job.tool, user_id: job.user_id, args: job.args ?? {} }, { status: "error", error });
		},
		blocked: async (db, job) => {
			const [{ loadLiveJobQueue }, { isBlockedByPrerequisite, jobQueueItemFromRow }] = await Promise.all([
				import("./job-queue-server"),
				import("./job-queue"),
			]);
			const { items } = await loadLiveJobQueue(db, job.user_id);
			const item =
				items.find((i) => i.id === job.id) ??
				jobQueueItemFromRow({
					id: job.id,
					tool: job.tool,
					status: job.status,
					args: job.args,
					created_at: job.created_at ?? job.updated_at,
					queue_position: null,
				});
			return isBlockedByPrerequisite(item, items);
		},
		wakeBox: async (job) => {
			const { ensureSaladWorker } = await import("./salad-trigger");
			const pipelineId = typeof job.args?.pipelineId === "string" ? job.args.pipelineId : null;
			await ensureSaladWorker({ userId: job.user_id, pipelineId });
		},
		now: () => Date.now(),
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		retryDelaysMs: RETRY_DELAYS_MS,
	};
}

function iso(ms: number): string {
	return new Date(ms).toISOString();
}

function warn(what: string, jobId: string, err: unknown): void {
	console.warn(`[own-key-jobs] ${what}`, jobId, err instanceof Error ? err.message : "unknown error");
}

/** A write that goes on only while this slice still holds the running row. */
function held(db: SupabaseClient, jobId: string, fields: Record<string, unknown>) {
	return db
		.from("mcp_jobs")
		.update(fields)
		.eq("id", jobId)
		.eq("status", "running")
		.eq("claimed_by", OWN_KEY_HOLDER)
		.select("id")
		.maybeSingle();
}

/**
 * The args a pending job runs with, or null while it has to wait: on the scene
 * timeline it parked on (the same rule a box follows, lib/fleet/vision-wait.ts)
 * or on another live job of the account, such as the file's transcription.
 */
async function argsWhenReady(
	db: SupabaseClient,
	row: OwnKeyJobRow,
	deps: OwnKeyJobDeps,
): Promise<Record<string, unknown> | null> {
	let args = row.args ?? {};
	const wait = visionWaitJobId(args);
	if (wait) {
		const { data } = await db.from("mcp_jobs").select("status, args").eq("id", wait).maybeSingle();
		const status = data ? String((data as { status?: unknown }).status ?? "") : null;
		const optional = ((data as { args?: Record<string, unknown> | null } | null)?.args ?? {})[SPAN_TIMELINE_ARG] === true;
		if (!clipJobReadyAfterVision(args, status, { optional, now: deps.now() })) return null;
		// Still running past the span wait: the run stops waiting and scores with the frames it has.
		if (status !== null && status !== "done" && status !== "error") args = visionGaveUpArgs(args);
	}
	try {
		if (await deps.blocked(db, { ...row, args })) return null;
	} catch (err) {
		warn("could not read the queue; running the job", row.id, err);
	}
	return args;
}

/**
 * Take a job for one slice: a pending one that is ready, one left idle by the
 * last slice, or a held one whose slice went quiet. Null when another runner
 * got there first or the job has to wait.
 */
export async function claimOwnKeyJob(
	db: SupabaseClient,
	row: OwnKeyJobRow,
	deps: OwnKeyJobDeps = realDeps(),
): Promise<OwnKeyJobRow | null> {
	const now = deps.now();
	if (row.status === "pending") {
		const args = await argsWhenReady(db, row, deps);
		if (!args) return null;
		const { data } = await db
			.from("mcp_jobs")
			.update({
				status: "running",
				claimed_by: OWN_KEY_HOLDER,
				instance_id: null,
				started_at: row.started_at ?? iso(now),
				updated_at: iso(now),
				...(args !== row.args ? { args } : {}),
			})
			.eq("id", row.id)
			.eq("status", "pending")
			.select(COLUMNS)
			.maybeSingle();
		return (data as OwnKeyJobRow | null) ?? null;
	}
	if (row.status !== "running") return null;
	let take = db.from("mcp_jobs").update({ claimed_by: OWN_KEY_HOLDER, updated_at: iso(now) }).eq("id", row.id).eq("status", "running");
	if (row.claimed_by === OWN_KEY_IDLE) take = take.eq("claimed_by", OWN_KEY_IDLE);
	else if (row.claimed_by === OWN_KEY_HOLDER && now - Date.parse(row.updated_at) >= HOLDER_QUIET_MS) {
		// `updated_at` is the claim: the first sweep to move it has the job.
		take = take.eq("claimed_by", OWN_KEY_HOLDER).eq("updated_at", row.updated_at);
	} else return null;
	const { data } = await take.select(COLUMNS).maybeSingle();
	return (data as OwnKeyJobRow | null) ?? null;
}

type Stop = { kind: "time" } | { kind: "lost" } | { kind: "box"; code: string };

function failureCode(err: unknown): string {
	return err instanceof OwnKeyAccountError ? err.code : "unavailable";
}

/** The key stopped answering: the row becomes an ordinary box job, with a line saying why. */
async function releaseToBox(
	db: SupabaseClient,
	job: OwnKeyJobRow,
	code: string,
	label: string,
	deps: OwnKeyJobDeps,
): Promise<OwnKeySliceOutcome> {
	const now = deps.now();
	const args: Record<string, unknown> = { ...(job.args ?? {}) };
	delete args.instanceId;
	delete args.__instanceId;
	args[OWN_KEY_OFF_ARG] = code;
	args[OWN_KEY_LABEL_ARG] = label;
	args.__workerOnly = true;
	args.__requeuedAt = now;
	const { data } = await held(db, job.id, {
		status: "pending",
		claimed_by: null,
		instance_id: null,
		started_at: null,
		args,
		progress: { ...parkedJobProgress(job.progress, "yield"), message: ownKeyOffNote(code, label, false) },
		updated_at: iso(now),
	});
	if (!data) return "lost";
	console.log(`[own-key-jobs] ${job.id} goes to a box (${code})`);
	await deps.wakeBox({ ...job, args }).catch(() => undefined);
	return "box";
}

/**
 * Run a job this caller holds (`claimOwnKeyJob`) until it is done, has to wait
 * or `deadline` (epoch ms) is near. Safe to stop at any point: each answer is
 * stored before the next prompt is asked.
 */
export async function runOwnKeySlice(
	db: SupabaseClient,
	job: OwnKeyJobRow,
	opts: { deadline: number; deps?: OwnKeyJobDeps },
): Promise<OwnKeySliceOutcome> {
	const deps = opts.deps ?? realDeps();
	const use = ownKeyUseForTool(job.tool) as OwnKeyUse;
	// The account whose key answers: the job row's, and nothing in its args.
	const userId = job.user_id;
	const args = job.args ?? {};
	const started = deps.now();
	const room = Math.max(1_000, opts.deadline - started);
	// No new prompt is asked this close to the end, and a call still out at the end is stopped.
	const lastAsk = opts.deadline - Math.min(30_000, room / 4);
	const hardStop = AbortSignal.timeout(room);
	const waitedOnTimeline = priorVisionWaits(args) >= 1;
	const beat = setInterval(() => {
		void held(db, job.id, { updated_at: iso(deps.now()) }).then(undefined, () => undefined);
	}, HEARTBEAT_MS);
	beat.unref?.();
	// Why the run was stopped, if it was. Set inside `answer`, read after the tool returns.
	const run: { stop: Stop | null } = { stop: null };
	// A HighLevel workflow's job runs on the agency's or location's own key, or not at all (W2).
	const workflow = workflowKeyRef(args, job.user_id);
	const wk = workflow ? workflowKeyDeps(deps) : null;
	// Marked for a workflow's key but not signed here for this user (or expired): nobody answers it.
	if (!workflow && hasWorkflowKeyArg(args)) {
		clearInterval(beat);
		return failJob(db, job, new Error("This HighLevel workflow step's AI key could not be confirmed. Run the step again."), deps);
	}
	const settle = async (why: Stop, label: string): Promise<OwnKeySliceOutcome> => {
		if (why.kind === "box" && workflow) return failJob(db, job, new Error(workflowKeyNote(why.code, label)), deps);
		if (why.kind === "box") return releaseToBox(db, job, why.code, label, deps);
		if (why.kind === "lost") return "lost";
		const { data } = await held(db, job.id, { claimed_by: OWN_KEY_IDLE, updated_at: iso(deps.now()) });
		return data ? "idle" : "lost";
	};
	try {
		let choice: { model: string; label: string } | null;
		let answers: Map<string, string>;
		try {
			if (workflow && wk) {
				try {
					choice = { model: await wk.model(db, workflow, use), label: wk.label(workflow) };
				} catch (err) {
					if (err instanceof OwnKeyAccountError && err.code !== "unavailable") {
						return failJob(db, job, new Error(workflowKeyNote(err.code, wk.label(workflow))), deps);
					}
					throw err;
				}
			} else choice = (await ownKeyChoicesFor(db, [userId], use)).get(userId) ?? null;
			answers = await loadJobAnswers(db, job.id);
			// A retry's first slice: take over what its earlier tries answered.
			if (choice && answers.size === 0) {
				const copied = await seedAnswersFromEarlierTries(db, { jobId: job.id, userId, tool: job.tool }).catch(() => 0);
				if (copied > 0) answers = await loadJobAnswers(db, job.id);
			}
		} catch (err) {
			warn("could not start a slice", job.id, err);
			return settle({ kind: "time" }, "AI");
		}
		// The key was removed, unset or refused since the job was queued.
		if (!choice) return releaseToBox(db, job, "no_key", "AI", deps);
		const label = choice.label;
		let answered = answers.size;
		const say = async (): Promise<boolean> => {
			const { data } = await held(db, job.id, {
				progress: languageStepProgress(answered, waitedOnTimeline, job.tool),
				updated_at: iso(deps.now()),
			});
			return Boolean(data);
		};
		if (!(await say())) return "lost";

		const askKey = async (request: OwnKeyRequest): Promise<string> => {
			for (let attempt = 0; ; attempt++) {
				try {
					if (workflow && wk) return (await wk.complete(db, workflow, request, hardStop, { use, jobId: job.id })).text;
					return (await completeForUser(db, userId, use, request, hardStop)).text;
				} catch (err) {
					if (hardStop.aborted) throw err;
					const code = failureCode(err);
					const wait = deps.retryDelaysMs[attempt];
					// A limit or an outage is asked again a few times. Anything else, and those once the waits run out, ends the key's part.
					if ((code !== "rate_limited" && code !== "unavailable") || wait == null) throw err;
					if (deps.now() + wait >= lastAsk) throw new OutOfTime();
					await deps.sleep(wait);
				}
			}
		};
		const answer = async (prompt: string, o?: LlmCompleteOpts): Promise<string> => {
			// Thrown to stop the run. The tool code passes an LlmPause up and never mistakes it for a bad answer.
			const pause = () =>
				new LlmPause({
					prompt,
					systemPrompt: o?.systemPrompt,
					maxTokens: o?.maxTokens,
					temperature: o?.temperature,
					thinking: o?.thinking === true,
					schema: o?.schema,
				});
			if (run.stop) throw pause();
			if (deps.now() >= lastAsk) {
				run.stop = { kind: "time" };
				throw pause();
			}
			let text: string;
			try {
				text = await askKey({
					prompt,
					...(o?.systemPrompt ? { systemPrompt: o.systemPrompt } : {}),
					...(typeof o?.maxTokens === "number" ? { maxTokens: o.maxTokens } : {}),
					...(typeof o?.temperature === "number" ? { temperature: o.temperature } : {}),
					...(o?.schema ? { schema: o.schema } : {}),
				});
				await saveJobAnswer(db, job.id, answerKeyHash(prompt, o), text);
			} catch (err) {
				// Only the key's own failure sends the job to a box. A full clock or a failed write is tried again by the next slice.
				run.stop ??= !hardStop.aborted && err instanceof OwnKeyAccountError ? { kind: "box", code: err.code } : { kind: "time" };
				throw pause();
			}
			answered += 1;
			if (!(await say().catch(() => true))) run.stop ??= { kind: "lost" };
			return text;
		};

		let step: Qwen38Step;
		try {
			step = await deps.step({
				tool: job.tool,
				args,
				userId,
				completions: [],
				answers,
				visionJobId: null,
				ownKey: { answer, model: choice.model },
			});
		} catch (err) {
			// A stop the tool code turned into another error is still a stop.
			if (run.stop) return settle(run.stop, label);
			return failJob(db, job, err, deps);
		}
		if (step.done) {
			// The job was cancelled, paused or taken while the last answer came: its result is not written.
			if (run.stop?.kind === "lost") return "lost";
			return finishJob(db, job, step.result, deps);
		}
		if ("defer" in step) return parkOnTimeline(db, job, step.visionJobId, deps);
		return settle(run.stop ?? { kind: "time" }, label);
	} finally {
		clearInterval(beat);
	}
}

/** No time left in this slice to wait and ask again. */
class OutOfTime extends Error {}

async function finishJob(
	db: SupabaseClient,
	job: OwnKeyJobRow,
	raw: Record<string, unknown>,
	deps: OwnKeyJobDeps,
): Promise<OwnKeySliceOutcome> {
	let result: unknown = raw;
	try {
		result = await deps.shapeResult(db, job, raw);
	} catch (err) {
		warn("result shaping failed", job.id, err);
	}
	const now = deps.now();
	const from = Date.parse(job.started_at || job.created_at || "");
	const { data } = await held(db, job.id, {
		status: "done",
		result,
		finished_at: iso(now),
		...(Number.isFinite(from) ? { duration_ms: Math.max(0, now - from) } : {}),
		progress: settledJobProgress(job.progress, "done"),
		updated_at: iso(now),
	});
	if (!data) return "lost";
	await deps.afterDone(db, job, result).catch((err) => warn("follow-up after done failed", job.id, err));
	return "done";
}

async function failJob(db: SupabaseClient, job: OwnKeyJobRow, err: unknown, deps: OwnKeyJobDeps): Promise<OwnKeySliceOutcome> {
	// The tool's own failure (no transcript, a missing queue item). A provider's failure never reaches here.
	const error = (err instanceof Error ? err.message : String(err)).slice(0, 2_000) || `${job.tool} failed`;
	const now = deps.now();
	const settled = settledJobProgress(job.progress, "error");
	const { data } = await held(db, job.id, {
		status: "error",
		error,
		finished_at: iso(now),
		...(settled ? { progress: settled } : {}),
		updated_at: iso(now),
	});
	if (!data) return "lost";
	await deps.afterError(db, job, error).catch((e) => warn("follow-up after error failed", job.id, e));
	return "error";
}

/** The run needs a scene timeline first: back to pending until it ends, as a box's release does. */
async function parkOnTimeline(
	db: SupabaseClient,
	job: OwnKeyJobRow,
	visionJobId: string,
	deps: OwnKeyJobDeps,
): Promise<OwnKeySliceOutcome> {
	const now = deps.now();
	const prev = job.args ?? {};
	const { data } = await held(db, job.id, {
		status: "pending",
		claimed_by: null,
		instance_id: null,
		started_at: null,
		args: { ...prev, __visionWait: visionJobId, __requeuedAt: now, [VISION_WAITS_ARG]: priorVisionWaits(prev) + 1 },
		progress: { ...parkedJobProgress(job.progress, "vision"), message: "Waiting for the scene timeline…" },
		updated_at: iso(now),
	});
	return data ? "parked" : "lost";
}

/**
 * Start a job the relay just queued, in this request: claim it and run one
 * slice. "skipped" when it has to wait or someone else has it; the sweep
 * takes it from there.
 */
export async function runOwnKeyJobNow(
	db: SupabaseClient,
	jobId: string,
	opts: { budgetMs?: number; deps?: OwnKeyJobDeps } = {},
): Promise<OwnKeySliceOutcome | "skipped"> {
	const deps = opts.deps ?? realDeps();
	const { data } = await db.from("mcp_jobs").select(COLUMNS).eq("id", jobId).maybeSingle();
	const row = data as OwnKeyJobRow | null;
	if (!row || ownKeyJobUse(row.tool, row.args) === null) return "skipped";
	const job = await claimOwnKeyJob(db, row, deps);
	if (!job) return "skipped";
	return runOwnKeySlice(db, job, { deadline: deps.now() + (opts.budgetMs ?? OWN_KEY_KICK_BUDGET_MS), deps });
}

export type OwnKeySweep = { seen: number; taken: number; outcomes: Partial<Record<OwnKeySliceOutcome, number>> };

/**
 * One upkeep pass (lib/fleet/upkeep.ts): finish the runs started here before
 * 2026-12-17 that nobody is running now (ones a slice left idle, ones whose
 * slice went quiet), a slice of each until `deadline`. No pending job is
 * taken: every one waits for a browser page.
 */
export async function sweepOwnKeyJobs(
	db: SupabaseClient,
	opts: { deadline: number; limit?: number; deps?: OwnKeyJobDeps },
): Promise<OwnKeySweep> {
	const deps = opts.deps ?? realDeps();
	const limit = opts.limit ?? 4;
	const started = await db
		.from("mcp_jobs")
		.select(COLUMNS)
		.eq("status", "running")
		.in("claimed_by", [OWN_KEY_HOLDER, OWN_KEY_IDLE])
		.order("updated_at", { ascending: true })
		.limit(50);
	const running = ((started.data ?? []) as OwnKeyJobRow[]).filter((row) => ownKeyUseForTool(row.tool) !== null);
	const candidates = running;
	const out: OwnKeySweep = { seen: candidates.length, taken: 0, outcomes: {} };
	const slices: Promise<void>[] = [];
	for (const row of candidates) {
		if (out.taken >= limit || deps.now() >= opts.deadline - 5_000) break;
		const job = await claimOwnKeyJob(db, row, deps).catch((err) => {
			warn("claim failed", row.id, err);
			return null;
		});
		if (!job) continue;
		out.taken += 1;
		slices.push(
			runOwnKeySlice(db, job, { deadline: opts.deadline, deps }).then(
				(outcome) => {
					out.outcomes[outcome] = (out.outcomes[outcome] ?? 0) + 1;
				},
				(err) => warn("slice failed", job.id, err),
			),
		);
	}
	await Promise.all(slices);
	return out;
}
