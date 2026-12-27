/**
 * lib/mcp/tools/jobs.ts — Server-runtime MCP tools for inspecting relay jobs.
 *
 * Browser-runtime tools (video render, clip ideas, social copy) are dispatched
 * to a connected browser via the relay bus (lib/mcp/relay.ts). Most finish
 * within the synchronous hold window, but a long render (many clips at once)
 * can outlast a single serverless invocation — in that case the tool returns a
 * `{ status: "running", jobId }` handle. `mcp_job_status` lets the caller poll
 * that job to completion and read its granular progress.
 */

import {
	isJobStalled,
	isPendingUnclaimed,
	jobStaleAfterMs,
	readRetryJobId,
	redispatchFailedJob,
	resolvePendingUnclaimedJob,
	resolveStalledJob,
} from "../job-staleness";
import {
	McpToolError,
	NEXT_STEP_SCHEMA,
	optBool,
	optNumber,
	reqString,
	type ToolDef,
} from "../types";
import { cancelOwnedMcpJob } from "@/lib/mcp/job-cancel";
import { upgradeAskFromText, upgradeReply } from "@/lib/mcp/account-asks";
import { progressForStatus } from "@/lib/mcp/job-progress";
import { progressWithVisionWait } from "@/lib/mcp/vision-wait-progress";
import { TEMPLATE_LOADING_RENDER_TOOLS } from "@/lib/mcp/visible-editor";
import { GENERATE_RUN_TOOLS } from "@/lib/mcp/save-first";
import { deleteOwnedMcpJobs } from "@/lib/mcp/job-delete";
import {
	dependentJobIds,
	inferDependsOn,
	jobQueueItemFromRow,
} from "../job-queue";
import { reorderOwnedJobs } from "../job-queue-server";
import {
	pauseAllOwnedMcpJobs,
	pauseOwnedMcpJob,
	resumeAllOwnedMcpJobs,
	resumeOwnedMcpJob,
} from "@/lib/mcp/job-pause";
import { finalizeGenerateImageResult } from "../persist-generated";
import { readJobResult } from "../job-results";
import { runsAgainSoon } from "../retry-chain";
import { nextStepPollJob, nextStepResumeJob } from "../workflow";
import { groupVisionBatchList } from "@/lib/source/vision/batch";
import { hasExternalStamp } from "@/lib/generators/external-marker";

interface McpJobRow {
	id: string;
	user_id: string;
	tool: string;
	args: Record<string, unknown> | null;
	attempts: number | null;
	status: string;
	progress: unknown;
	result: unknown;
	error: string | null;
	created_at: string;
	updated_at: string;
	claimed_by?: string | null;
	instance_id?: string | null;
}

// Max time a single mcp_job_status call may block waiting for the job to
// change (long-poll). Kept well under the route's serverless cap so the call
// always returns cleanly; the caller loops if the job is still running.
const MAX_WAIT_MS = 55_000;
const POLL_INTERVAL_MS = 1_500;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const jobTools: ToolDef[] = [
	{
		name: "mcp_job_status",
		description:
			"Poll a longRunning job by jobId (only a result with status running; editor_state is sync). Returns status, done, progress, and when finished the enriched result (including result.nextStep for publish workflows). While running, keep polling with waitMs (up to 55000). Stall windows: 25 seconds (two missed check-ins) for a job one of our machines runs, retried once on another; otherwise 2 minutes default, 6 hours for transcription, 30 minutes for Comfy, 10 minutes for queue_qc_render, media_understand, and Qwen SVG. A job that died with the browser it landed in comes back with retryJobId, already re-dispatched to the cloud worker — poll that one instead. When done: true, call the tool in result.nextStep. Read action-editor://skills/where-jobs-run.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				jobId: {
					type: "string",
					description:
						"The job id returned by a browser-runtime tool that is still running.",
				},
				waitMs: {
					type: "number",
					default: 0,
					description:
						"Long-poll budget in ms (max 55000): blocks until done/error, stale, or the budget ends, then returns the latest snapshot. 0 is one instant check.",
				},
			},
			required: ["jobId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				jobId: { type: "string" },
				tool: { type: "string" },
				status: { type: "string" },
				done: { type: "boolean" },
				stale: { type: "boolean" },
				ok: {
					description:
						"false when status is error (including a stalled job that was marked failed). Callers must not treat a 200 poll with an error body as success.",
					type: "boolean",
				},
				retryJobId: {
					description:
						"Set when this job stalled or failed for an environmental reason and was re-dispatched to the cloud render worker: poll this jobId instead of the original.",
					type: ["string", "null"],
				},
				progress: { type: ["object", "null"], additionalProperties: true },
				result: {
					description:
						"The finished tool's enriched result (may include its own nextStep), or null while running.",
					type: ["object", "null"],
					additionalProperties: true,
				},
				error: { type: ["string", "null"] },
				waiting: { description: "status pending: why no tab or machine has started it yet", type: "string" },
				createdAt: { type: "string" },
				updatedAt: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["jobId", "tool", "status", "done", "stale", "ok"],
		},
		async handler(args, ctx) {
			const jobId = reqString(args, "jobId");
			const waitMs = Math.max(
				0,
				Math.min(optNumber(args, "waitMs") ?? 0, MAX_WAIT_MS),
			);
			const deadline = Date.now() + waitMs;

			const fetchRow = async () => {
				const { data, error } = await ctx.supabase
					.from("mcp_jobs")
					.select(
						"id, user_id, tool, args, attempts, status, progress, result, error, created_at, updated_at, claimed_by, instance_id",
					)
					.eq("id", jobId)
					.eq("user_id", ctx.userId)
					.maybeSingle<McpJobRow>();
				if (error) throw new McpToolError(error.message, 500);
				if (!data) throw new McpToolError("Job not found", 404);
				// A result moved to mcp_job_results comes back whole; no read otherwise.
				data.result = await readJobResult(ctx.supabase, data.id, data.result);
				return data;
			};

			let data = await fetchRow();
			const isTerminal = (s: string) => s === "done" || s === "error";
			// A job on the person's own AI account (lib/generators/external-job.ts): a read asks
			// the vendor where it stands, at most every ten seconds, so progress and the finished
			// file show without waiting for the recovery poll.
			const external = hasExternalStamp(data.args);
			const settleExternal = async () => {
				if (!external || data.status !== "running") return;
				try {
					const { settleExternalJob, EXTERNAL_STATUS_SETTLE_MS } = await import("@/lib/generators/external-job");
					await settleExternalJob(ctx.supabase, data.id, { minIntervalMs: EXTERNAL_STATUS_SETTLE_MS });
					data = await fetchRow();
				} catch (e) {
					console.warn("[mcp] external job not settled on read", data.id, e instanceof Error ? e.message : e);
				}
			};
			await settleExternal();

			// Long-poll: re-read until terminal, stale, or the budget elapses.
			// Paused jobs are held — do not wait as if they were running.
			if (data.status === "paused") {
				return {
					jobId: data.id,
					tool: data.tool,
					status: data.status,
					ok: true,
					done: false,
					stale: false,
					retryJobId: null,
					progress: data.progress ?? null,
					result: null,
					error: null,
					createdAt: data.created_at,
					updatedAt: data.updated_at,
					nextStep: nextStepResumeJob(data.id),
				};
			}

			while (waitMs > 0 && !isTerminal(data.status) && data.status !== "paused" && Date.now() < deadline) {
				const idleMs = Date.now() - new Date(data.updated_at).getTime();
				if (!external && idleMs > jobStaleAfterMs(data.tool, data.args, data.progress, data.claimed_by)) break; // stalled — stop waiting
				await sleep(POLL_INTERVAL_MS);
				data = await fetchRow();
				await settleExternal();
			}

			// Stalled means the executor is gone, so end the job here rather than
			// reporting "running" at whatever percent it died on — and hand it to the
			// cloud worker when the failure is worth another attempt.
			const stale = isJobStalled(data);
			const pendingExpired = isPendingUnclaimed(data);
			let retryJobId: string | null = readRetryJobId(data.args);
			if (stale) {
				const res = await resolveStalledJob(ctx.supabase, data);
				if (res.failed) {
					data = { ...data, status: "error", error: res.error };
					retryJobId = res.retryJobId ?? retryJobId;
				}
			} else if (pendingExpired) {
				const res = await resolvePendingUnclaimedJob(ctx.supabase, data);
				if (res.failed) {
					data = { ...data, status: "error", error: res.error };
					retryJobId = res.retryJobId ?? retryJobId;
				}
			} else if (data.status === "error") {
				// A failure that arrived after the tool handed back a poll handle never
				// went past the relay's retry, so this is where it gets one: the tab
				// that claimed it may simply not have been able to run the tool.
				retryJobId =
					(await redispatchFailedJob(ctx.supabase, data)) ?? retryJobId;
				// The queue runs what a machine failed once more by itself, half a minute later or so.
				while (!retryJobId && runsAgainSoon(data) && Date.now() < deadline) {
					await sleep(POLL_INTERVAL_MS);
					data = await fetchRow();
					retryJobId = readRetryJobId(data.args);
				}
			}
			if (!retryJobId && runsAgainSoon(data)) {
				return {
					jobId: data.id,
					tool: data.tool,
					status: "running",
					ok: true,
					done: false,
					stale: false,
					retryJobId: null,
					progress: null,
					result: null,
					error: null,
					waiting: "The first attempt failed; the job is being run once more. Keep polling this jobId: it names the new job to follow.",
					createdAt: data.created_at,
					updatedAt: data.updated_at,
					nextStep: nextStepPollJob(data.id, data.tool),
				};
			}

			if (data.status === "error" && (data.tool === "set_generate_room" || data.tool === "studio_set_room")) {
				try {
					const { releaseGeneratingRoomFromJob } = await import(
						"@/lib/sets/room-destination"
					);
					await releaseGeneratingRoomFromJob({
						supabase: ctx.supabase,
						userId: ctx.userId,
						args: (data.args ?? {}) as Record<string, unknown>,
					});
				} catch (e) {
					console.warn("[mcp] set room unlock failed", e);
				}
			}

			const done = isTerminal(data.status);
			const rawResult = data.status === "done" ? (data.result ?? null) : null;
			const result =
				rawResult && data.tool
					? await finalizeGenerateImageResult({
							supabase: ctx.supabase,
							userId: ctx.userId,
							tool: data.tool,
							args: data.args ?? {},
							result: rawResult,
							jobId: data.id,
						})
					: rawResult;
			// A copy into My Files that failed when the job finished is made on this
			// read. Kept on the row, so the next read does not upload the file again.
			if (
				result &&
				(result as Record<string, unknown>).persisted === true &&
				(rawResult as Record<string, unknown> | null)?.persisted !== true
			) {
				const { error: keepError } = await ctx.supabase
					.from("mcp_jobs")
					.update({ result })
					.eq("id", data.id)
					.eq("status", "done");
				if (keepError) console.warn("[mcp] finished copy not kept on the job", keepError.message);
			}
			const out: Record<string, unknown> = {
				jobId: data.id,
				tool: data.tool,
				status: data.status,
				ok: data.status !== "error",
				done,
				stale,
				retryJobId,
				// A finished row never shows its last running stamp (settledJobProgress).
				progress: await progressWithVisionWait(ctx.supabase, data, progressForStatus(data.status, data.progress)),
				result,
				error: data.status === "error" ? (data.error ?? null) : null,
				createdAt: data.created_at,
				updatedAt: data.updated_at,
			};
			// A saved-template render handed back as a poll handle says here, as a
			// quick result does, that it is the saved copy and which open session's
			// unsaved edits are not in it (lib/mcp/visible-editor.ts); a Generate run
			// says what saving its templates' sessions first came to (save-first.ts).
			if (result && data.tool && (TEMPLATE_LOADING_RENDER_TOOLS.has(data.tool) || GENERATE_RUN_TOOLS.has(data.tool))) {
				try {
					const { markSavedTemplateRender } = await import("../relay");
					out.result = await markSavedTemplateRender(ctx.supabase, ctx.userId, data.tool, data.args ?? {}, result);
				} catch {
					// The file is still the answer without the note.
				}
			}
			// A job refused for the plan or the free credits (the fleet gate's
			// `upgrade_required:` tag) is the upgrade question, as a refused call is.
			const upgradeAsk =
				data.status === "error" && !retryJobId ? upgradeAskFromText(data.error) : null;
			if (upgradeAsk && data.tool) {
				const { trialNoticeForTool } = await import("@/lib/plan/trial-credits");
				const notice = await trialNoticeForTool(ctx.userId, data.tool, data.args ?? {}).catch(() => null);
				const reply = upgradeReply(
					data.tool,
					notice
						? { ...upgradeAsk, trial: { bucket: notice.bucket, remaining: notice.trialRemaining, limit: notice.trialLimit } }
						: upgradeAsk,
				);
				out.needsUpgrade = true;
				out.upgrade = reply.upgrade;
				out.nextStep = reply.nextStep;
				return out;
			}
			if (retryJobId && data.status === "done") {
				// A captions job handed its remaining files to the next piece (lib/source/vision/moment-pieces.ts).
				out.retryJobId = retryJobId;
				out.done = false;
				out.waiting = `This piece is finished and its captions are saved. The rest continues as job ${retryJobId}: poll that jobId instead.`;
				out.nextStep = nextStepPollJob(retryJobId, data.tool);
			} else if (retryJobId) {
				out.retryJobId = retryJobId;
				out.error = `${data.error ?? "The job failed."} It is being run once more as job ${retryJobId}: poll that jobId instead.`;
				out.nextStep = nextStepPollJob(retryJobId, data.tool);
			} else if (data.status === "paused") {
				out.nextStep = nextStepResumeJob(data.id);
			} else if (
				!done &&
				(data.status === "running" || data.status === "pending")
			) {
				out.nextStep = nextStepPollJob(data.id, data.tool);
			}
			// Nobody has taken it yet: say what it waits for (no tab of the user's,
			// the editor on screen, Busy, a cloud editor starting), so a pending
			// job does not read as one that is running or has stalled.
			if (data.status === "pending" && !retryJobId) {
				try {
					const { pendingJobWaitNote } = await import("../relay");
					out.waiting = await pendingJobWaitNote(ctx.supabase, ctx.userId, data.tool, data.args ?? {});
				} catch {
					// The status is still a correct answer without it.
				}
			}
			return out;
		},
	},
	{
		name: "mcp_job_list",
		description:
			"List this account's recent mcp_jobs (pending, running, paused, done, error). The live queue is pending|running|paused. Optional status filter. Use mcp_job_status to poll one. Cancelled jobs appear as error with 'Cancelled by caller'.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				status: {
					type: "string",
					enum: ["pending", "running", "paused", "done", "error"],
				},
				limit: { type: "number", default: 50, description: "Max rows (cap 100)." },
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				jobs: {
					type: "array",
					items: {
						type: "object",
						properties: {
							jobId: { type: "string" },
							tool: { type: "string" },
							status: { type: "string" },
							createdAt: { type: "string" },
							updatedAt: { type: "string" },
						},
						additionalProperties: true,
					},
				},
			},
			required: ["jobs"],
		},
		async handler(args, ctx) {
			const limit = Math.min(
				100,
				Math.max(1, typeof args.limit === "number" ? Math.round(args.limit) : 50),
			);
			let query = ctx.supabase
				.from("mcp_jobs")
				.select(
					"id, tool, status, args, progress, error, queue_position, created_at, updated_at",
				)
				.eq("user_id", ctx.userId)
				.order("created_at", { ascending: false })
				.limit(limit);
			if (
				args.status === "pending" ||
				args.status === "running" ||
				args.status === "paused" ||
				args.status === "done" ||
				args.status === "error"
			) {
				query = query.eq("status", args.status);
			}
			const { data: listed, error } = await query;
			if (error) throw new McpToolError(error.message, 500);
			// A Street Interview's lines on other boxes are the parent's business.
			const data = (listed ?? []).filter(
				(row) => !(row.args && typeof row.args === "object" && typeof (row.args as Record<string, unknown>).__parentJobId === "string"),
			);
			const items = (data ?? []).map((row) =>
				jobQueueItemFromRow({
					id: row.id as string,
					tool: row.tool as string,
					status: row.status as string,
					args: (row.args ?? {}) as Record<string, unknown>,
					queue_position: (row.queue_position as number | null) ?? null,
					created_at: row.created_at as string,
				}),
			);
			const jobs = (data ?? []).map((row, i) => {
				const item = items[i];
				return {
					jobId: row.id as string,
					tool: row.tool as string,
					status: row.status as string,
					progress: progressForStatus(row.status as string, row.progress),
					error: row.error ?? null,
					queuePosition: row.queue_position ?? null,
					dependsOnJobId: item ? inferDependsOn(item, items) : null,
					dependentJobIds: item ? dependentJobIds(item, items) : [],
					createdAt: row.created_at as string,
					updatedAt: row.updated_at as string,
				};
			});
			// A per-file vision press reads as one entry per file, its passes together.
			return { jobs: await groupVisionBatchList(ctx.supabase, data, jobs) };
		},
	},
	{
		name: "mcp_job_cancel",
		description:
			"Cancel one pending, running, or paused mcp_job you own (does not cascade to dependents — use mcp_job_delete for that). JSON-RPC notifications/cancelled is a no-op; this marks the row error with 'Cancelled by caller'.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { jobId: { type: "string" } },
			required: ["jobId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				jobId: { type: "string" },
				status: { type: "string" },
			},
			required: ["ok", "jobId"],
		},
		async handler(args, ctx) {
			const jobId = reqString(args, "jobId");
			try {
				const result = await cancelOwnedMcpJob(ctx.supabase, {
					userId: ctx.userId,
					jobId,
				});
				if (!result) {
					throw new McpToolError(
						"Job not found, not yours, or already finished",
						404,
					);
				}
				return result;
			} catch (e) {
				if (e instanceof McpToolError) throw e;
				throw new McpToolError(
					e instanceof Error ? e.message : "Cancel failed",
					500,
				);
			}
		},
	},
	{
		name: "mcp_job_pause",
		description:
			"Pause a pending or running mcp_job you own, or pass all:true to pause every live job. Resume starts a running job from the beginning (no Comfy checkpoint). Device Busy is separate — going Available does not unpause.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				jobId: { type: "string" },
				all: { type: "boolean", description: "Pause every pending and running job." },
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				jobId: { type: "string" },
				jobIds: { type: "array", items: { type: "string" } },
				count: { type: "number" },
				status: { type: "string" },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			try {
				if (optBool(args, "all")) {
					return await pauseAllOwnedMcpJobs(ctx.supabase, {
						userId: ctx.userId,
					});
				}
				const jobId = reqString(args, "jobId");
				const result = await pauseOwnedMcpJob(ctx.supabase, {
					userId: ctx.userId,
					jobId,
				});
				if (!result) {
					throw new McpToolError(
						"Job not found, not yours, or not pausable",
						404,
					);
				}
				return result;
			} catch (e) {
				if (e instanceof McpToolError) throw e;
				throw new McpToolError(
					e instanceof Error ? e.message : "Pause failed",
					500,
				);
			}
		},
	},
	{
		name: "mcp_job_resume",
		description:
			"Resume a paused mcp_job you own, or pass all:true to resume every paused job. Same jobId; the tool starts over.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				jobId: { type: "string" },
				all: { type: "boolean" },
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				jobId: { type: "string" },
				jobIds: { type: "array", items: { type: "string" } },
				count: { type: "number" },
				status: { type: "string" },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			try {
				if (optBool(args, "all")) {
					return await resumeAllOwnedMcpJobs(ctx.supabase, {
						userId: ctx.userId,
					});
				}
				const jobId = reqString(args, "jobId");
				const result = await resumeOwnedMcpJob(ctx.supabase, {
					userId: ctx.userId,
					jobId,
				});
				if (!result) {
					throw new McpToolError(
						"Job not found, not yours, or not paused",
						404,
					);
				}
				return result;
			} catch (e) {
				if (e instanceof McpToolError) throw e;
				throw new McpToolError(
					e instanceof Error ? e.message : "Resume failed",
					500,
				);
			}
		},
	},
	{
		name: "mcp_job_reorder",
		description:
			"Set the drain order of this account's pending and paused mcp_jobs. Pass every pending+paused jobId. Rejects an order that puts a dependent before the job it needs (e.g. render before its upscale).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				orderedIds: {
					type: "array",
					items: { type: "string" },
					description: "Pending and paused job ids in the desired order.",
				},
			},
			required: ["orderedIds"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" } },
			required: ["ok"],
		},
		async handler(args, ctx) {
			const raw = args.orderedIds;
			if (!Array.isArray(raw)) {
				throw new McpToolError("orderedIds is required", 400);
			}
			const orderedIds = raw.filter((id): id is string => typeof id === "string");
			const result = await reorderOwnedJobs(ctx.supabase, {
				userId: ctx.userId,
				orderedIds,
			});
			if (!result.ok) {
				throw new McpToolError(result.error, result.status);
			}
			return { ok: true };
		},
	},
	{
		name: "mcp_job_delete",
		description:
			"Remove a pending, running, or paused mcp_job you own. cascade (default true) also cancels inferred dependents (delete an upscale and the render that needed it). mcp_job_cancel is the single-job alias.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				jobId: { type: "string" },
				cascade: {
					type: "boolean",
					default: true,
					description: "Also cancel dependents.",
				},
			},
			required: ["jobId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				jobIds: { type: "array", items: { type: "string" } },
				count: { type: "number" },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const jobId = reqString(args, "jobId");
			const cascade = optBool(args, "cascade") !== false;
			try {
				const result = await deleteOwnedMcpJobs(ctx.supabase, {
					userId: ctx.userId,
					jobId,
					cascade,
				});
				if (!result) {
					throw new McpToolError(
						"Job not found, not yours, or already finished",
						404,
					);
				}
				return result;
			} catch (e) {
				if (e instanceof McpToolError) throw e;
				throw new McpToolError(
					e instanceof Error ? e.message : "Delete failed",
					500,
				);
			}
		},
	},
];
