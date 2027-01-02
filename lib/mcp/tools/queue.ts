/**
 * lib/mcp/tools/queue.ts — Server-runtime MCP tools for the review/schedule/post
 * queue (pipeline_queue). Share-aware via resolvePipelineQueueActor, and reuses
 * lib/pipeline/ghl-sync (syncScheduleToGhl) and lib/pipeline/post
 * (postPipelineQueueItem) so behavior matches the UI routes.
 */

import {
	resolvePipelineQueueActor,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import { canQueueSchedule, GHL_SCHEDULE_BUFFER_MS } from "@/lib/ghl/schedule-decisions";
import { postPipelineQueueItem, PipelinePostError } from "@/lib/pipeline/post";
import { IN_REVIEW_MESSAGE, wasApproved } from "@/lib/pipeline/approval";
import { autoPostSettings } from "@/lib/pipeline/agent/harvest";
import { clipHasGoneOut, GONE_OUT_MESSAGE } from "@/lib/posting/receipts";
import { readPostingSchedule } from "@/lib/posting/schedule";
import { loadRulesForQueueItem } from "@/lib/clip/copy-context-db";
import { readdedNote } from "@/lib/posting/required-text-rules";
import { type CopyTarget, hasOwnBlock, layerAt, type PostCopy, readCopy, resolveCopy, setLayer, setPlatformSettings, writeCopy } from "@/lib/posting/copy";
import { applyRulesToCopy } from "@/lib/posting/copy-rules";
import { allPlatforms, privacyProblem } from "@/lib/posting/platforms";
import { trialReelProblem, withTrialReelType } from "@/lib/posting/trial-reels";
import { normalizePlatform } from "@/lib/posting/types";
import { normalizeTagList } from "@/lib/social/copy-text";
import { isQueueItemPaused, queuePauseOf, withoutQueuePause } from "@/lib/pipeline/queue-pause";
import { footageGapsFromSocialMeta, footageGapWarning } from "@/lib/render/gate";
import { saidOfVideos } from "@/lib/pages/plan-answers";
import { QC_QUICK_ARG } from "@/lib/render/qc";
import { noteApproval, requireApproval, USER_APPROVED } from "../approval";
import { dispatchBrowserJob, type RunningJobHandle } from "../relay";
import {
	type JsonSchemaNode,
	type McpToolContext,
	type ToolDef,
	McpToolError,
	NEXT_STEP_SCHEMA,
	RUNNING_JOB_SCHEMA,
	optBool,
	optString,
	reqString,
} from "../types";

/**
 * Wrap a browser tool's result schema so it also accepts the relay's
 * running-job handle (a slow frame-extraction over a large MP4 may hand off to
 * polling — poll mcp_job_status with the jobId when returned).
 */
function browserResult(resultSchema: JsonSchemaNode): JsonSchemaNode {
	// Strict MCP clients (e.g. Cursor) reject a tools/list entry whose
	// outputSchema has no object root, so keep an explicit `type: "object"`
	// alongside the anyOf. Both branches are objects, so this doesn't change
	// server-side ajv validation semantics.
	return { type: "object", anyOf: [resultSchema, RUNNING_JOB_SCHEMA] };
}

/** GHL sync outcome attached to schedule/auto-schedule results. */
const GHL_SYNC: JsonSchemaNode = {
	type: "object",
	properties: {
		ok: { type: "boolean" },
		error: { type: "string" },
		postedImmediately: { type: "boolean" },
	},
	required: ["ok"],
};

/**
 * Strictly validate a user-supplied `scheduledFor` for queue_schedule.
 *
 * Requires a full ISO 8601 datetime WITH an explicit timezone (a trailing `Z`
 * or a `±HH:MM` offset). Without a timezone the moment is ambiguous — the
 * server would silently interpret it in its own zone (UTC on the host), which
 * rarely matches what the user meant — so we reject it and tell the agent to
 * convert the user's local time to an offset. Also rejects times in the past
 * or within 5 minutes, because HighLevel will not accept that `scheduleDate`.
 *
 * Returns the normalized UTC ISO string to persist.
 */
function parseScheduledFor(raw: string): string {
	const s = raw.trim();
	// YYYY-MM-DDTHH:MM(:SS)(.fff)? followed by Z or ±HH:MM (colon optional).
	const ISO_WITH_TZ =
		/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})$/;
	if (!ISO_WITH_TZ.test(s)) {
		throw new McpToolError(
			`scheduledFor must be an ISO 8601 datetime WITH a timezone, e.g. "2026-07-15T14:30:00Z" (UTC) or "2026-07-15T10:30:00-04:00". Convert the user's local time to a UTC "Z" time or an explicit ±HH:MM offset. Received: ${JSON.stringify(raw)}.`,
			400,
		);
	}
	const t = new Date(s);
	if (Number.isNaN(t.getTime())) {
		throw new McpToolError(
			`scheduledFor "${raw}" is not a real calendar date/time.`,
			400,
		);
	}
	// HighLevel rejects scheduleDate inside a 5-minute lead. Near-term times
	// must go through queue_post_now so the caller is not told the post is scheduled.
	if (t.getTime() <= Date.now() + GHL_SCHEDULE_BUFFER_MS) {
		throw new McpToolError(
			`scheduledFor (${t.toISOString()}) is in the past or within 5 minutes. HighLevel cannot schedule that close. Use queue_post_now to publish immediately.`,
			400,
		);
	}
	return t.toISOString();
}

/** A queue row with its social_meta (used by set_social_meta / set_platform_settings). */
const QUEUE_ITEM_SOCIAL: JsonSchemaNode = {
	type: "object",
	properties: {
		id: { type: "string" },
		social_meta: { type: ["object", "null"], additionalProperties: true },
	},
	required: ["id"],
};

/** Platforms whose per-post settings live under social_meta.platform_settings. */
const KNOWN_PLATFORMS = [
	"facebook",
	"instagram",
	"youtube",
	"tiktok",
	"linkedin",
	"pinterest",
	"google_business",
] as const;

async function resolveActor(
	ctx: McpToolContext,
	pipelineId: string | null,
	role: "owner" | "editor" | "viewer",
) {
	try {
		return await resolvePipelineQueueActor(ctx.supabase, pipelineId, ctx.userId, role);
	} catch (e) {
		if (e instanceof PipelineAccessError) throw new McpToolError(e.message, e.status);
		throw e;
	}
}

/** Delete a queue row once its posts are taken back (lib/posting/delete-item.ts). Shared by queue_reject / queue_delete. */
async function deleteQueueRow(ctx: McpToolContext, args: Record<string, unknown>) {
	const id = reqString(args, "id");
	const { effectiveUserId, row } = await resolveRowActor(ctx, id, "editor");
	const { deleteQueueItem } = await import("@/lib/posting/delete-item");
	const deleted = await deleteQueueItem(
		ctx.supabase,
		{
			id,
			user_id: effectiveUserId,
			status: String(row.status ?? ""),
			clip_title: (row.clip_title as string | null) ?? null,
			pipeline_id: (row.pipeline_id as string | null) ?? null,
		},
		{ decidedBy: ctx.userId, anyway: args.anyway === true },
	);
	if (!deleted.ok) {
		throw new McpToolError(deleted.code ? `${deleted.error} Only when the user says so: anyway:true deletes the clip all the same.` : deleted.error, deleted.status);
	}
	return { ok: true, id };
}

/** Resolve the effective owner for an existing queue row, enforcing role. */
/** A check already queued or running for this clip in the last while: one that looks at the pictures, as this call does, not the quick one queued by itself. */
async function activeQcJob(
	ctx: McpToolContext,
	queueItemId: string,
	ownerId: string,
): Promise<RunningJobHandle | null> {
	const since = new Date(Date.now() - 15 * 60_000).toISOString();
	const users = [...new Set([ctx.userId, ownerId])];
	const { data } = await ctx.supabase
		.from("mcp_jobs")
		.select("id, progress")
		.in("user_id", users)
		.eq("tool", "queue_qc_render")
		.in("status", ["pending", "running"])
		.eq("args->>queueItemId", queueItemId)
		.is(`args->>${QC_QUICK_ARG}`, null)
		.gte("created_at", since)
		.order("created_at", { ascending: false })
		.limit(1);
	const found = data?.[0];
	if (!found) return null;
	const jobId = String(found.id);
	const { nextStepPollJob } = await import("../workflow");
	return {
		status: "running",
		jobId,
		progress: (found.progress as RunningJobHandle["progress"]) ?? null,
		note: `This clip is already being checked (job ${jobId}). Poll mcp_job_status with that jobId instead of starting another check.`,
		nextStep: nextStepPollJob(jobId, "queue_qc_render"),
	};
}

async function resolveRowActor(
	ctx: McpToolContext,
	id: string,
	role: "owner" | "editor" | "viewer",
): Promise<{ effectiveUserId: string; row: Record<string, unknown> }> {
	const { data: row } = await ctx.supabase
		.from("pipeline_queue")
		.select("*")
		.eq("id", id)
		.maybeSingle();
	if (!row) throw new McpToolError("Queue item not found", 404);
	if (row.user_id === ctx.userId) {
		return { effectiveUserId: ctx.userId, row };
	}
	const actor = await resolveActor(ctx, (row.pipeline_id as string) || null, role);
	if (actor.effectiveUserId !== row.user_id) {
		throw new McpToolError("Queue item not found", 404);
	}
	return { effectiveUserId: actor.effectiveUserId, row };
}

/**
 * Approve a clip as it stands. Where the pipeline posts by itself, Auto post works on the same clip in the same
 * seconds, so the write holds only for the status that was read. Null: the clip has moved on since.
 */
async function approveAsRead(ctx: McpToolContext, id: string, accountIds: string[] | undefined, args: Record<string, unknown>) {
	const userApproved = optBool(args, "userApproved");
	const { effectiveUserId, row } = await resolveRowActor(ctx, id, "editor");
	if (await clipHasGoneOut(ctx.supabase, { ...row, ...(accountIds ? { selected_account_ids: accountIds } : {}), id, user_id: effectiveUserId })) {
		throw new McpToolError(GONE_OUT_MESSAGE, 409);
	}
	await requireApproval(ctx, row, { userApproved, accountIds });

	const update: Record<string, unknown> = {
		status: "approved",
		updated_at: new Date().toISOString(),
	};
	if (accountIds) update.selected_account_ids = accountIds;

	if (row.status === "scheduled") {
		const chosen = (row.selected_account_ids as string[] | null) ?? [];
		if (!accountIds || (accountIds.length === chosen.length && accountIds.every((a) => chosen.includes(a)))) {
			// Approved, and it has its time: nothing to change.
			return {
				id,
				status: "scheduled",
				scheduled_for: (row.scheduled_for as string | null) ?? null,
				selected_account_ids: chosen,
				pipeline_id: (row.pipeline_id as string | null) ?? null,
			};
		}
		// For other accounts it needs a new time, and the publisher still holds the posts for the old ones.
		const { cancelQueueItemPosts, leaveOutTakenBack } = await import("@/lib/posting/queue");
		const { failed, takenBack } = await cancelQueueItemPosts(id, effectiveUserId, ctx.supabase);
		if (failed > 0) {
			await leaveOutTakenBack(ctx.supabase, id, effectiveUserId, takenBack);
			const kept = takenBack.length > 0 ? "so the clip keeps that account; the accounts whose post was taken back were left out" : "so its accounts were not changed";
			throw new McpToolError(`Could not cancel the post that is already scheduled, ${kept}. Try again in a moment.`, 502);
		}
		update.scheduled_for = null;
	}

	const { data, error } = await ctx.supabase
		.from("pipeline_queue")
		.update(update)
		.eq("id", id)
		.eq("user_id", effectiveUserId)
		.eq("status", row.status as string)
		.select("id, status, selected_account_ids, pipeline_id")
		.maybeSingle();
	if (error) throw new McpToolError(error.message, 500);
	if (data) await noteApproval(ctx, row, args);
	return data;
}

export const queueTools: ToolDef[] = [
	{
		name: "queue_list",
		description:
			"List clips in the pipeline queue: your own, or a shared pipeline's when you pass its pipelineId. Filter by status (e.g. reviewing, approved, scheduled, posted) and/or pipelineId. planAnswer: what a client said of it on the pipeline's plan page; not the user's yes.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				status: {
					type: "string",
					description: "Optional. Comma-separated statuses allowed.",
				},
				pipelineId: { type: "string" },
				limit: { type: "number" },
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				items: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
			},
			required: ["items"],
		},
		async handler(args, ctx) {
			const pipelineId = optString(args, "pipelineId") ?? null;
			const status = optString(args, "status");
			const limit = Math.min(Number(args.limit) || 50, 200);

			let effectiveUserId = ctx.userId;
			if (pipelineId) {
				const actor = await resolveActor(ctx, pipelineId, "viewer");
				effectiveUserId = actor.effectiveUserId;
			}

			let query = ctx.supabase
				.from("pipeline_queue")
				.select(
					"id, status, clip_title, clip_score, source_video_url, trimmed_video_url, start_sec, end_sec, suggested_platform, scheduled_for, selected_account_ids, pipeline_id, social_meta, qc, created_at",
				)
				.eq("user_id", effectiveUserId)
				.order("created_at", { ascending: false })
				.limit(limit);
			if (pipelineId) query = query.eq("pipeline_id", pipelineId);
			if (status) {
				const statuses = status.split(",").map((s) => s.trim()).filter(Boolean);
				query = statuses.length === 1 ? query.eq("status", statuses[0]) : query.in("status", statuses);
			}

			const { data, error } = await query;
			if (error) throw new McpToolError(error.message, 500);
			const said = await saidOfVideos(ctx.supabase, (data ?? []).flatMap((item) => item.pipeline_id ?? []));
			const items = (data ?? []).map((item) => {
				const gaps = footageGapsFromSocialMeta(item.social_meta);
				const planAnswer = said.get(item.id);
				// The gaps are said in a sentence, as the run that made the video says them.
				return { ...item, ...(gaps.length ? { footageWarning: footageGapWarning(gaps) } : {}), ...(planAnswer ? { planAnswer } : {}) };
			});
			return { items };
		},
	},
	{
		name: "queue_approve",
		description:
			"PUBLISH WORKFLOW step 6: Approve a clip in the review queue after generate_social_meta, once the user said yes to it (userApproved). Pass id (queueItemId). Assign the target social accounts via accountIds (user_social_connections ids from social_accounts_list) — without accounts the clip can't publish. Returns { item, nextStep }; nextStep defaults to queue_auto_schedule (next open slot) and lists alternatives queue_schedule (specific time) and queue_post_now (immediate), plus an askUser prompt for the desired time. Read action-editor://skills/publish-workflow.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "string", description: "pipeline_queue item id" },
				accountIds: {
					type: "array",
					items: { type: "string" },
					description: "user_social_connections ids to post to",
				},
				userApproved: USER_APPROVED,
			},
			required: ["id"],
		},
		outputSchema: {
			type: "object",
			properties: {
				item: {
					type: "object",
					properties: {
						id: { type: "string" },
						status: { type: "string" },
						selected_account_ids: {
							type: ["array", "null"],
							items: { type: "string" },
						},
						pipeline_id: { type: ["string", "null"] },
					},
					additionalProperties: true,
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["item"],
		},
		async handler(args, ctx) {
			const id = reqString(args, "id");
			const accountIds = Array.isArray(args.accountIds)
				? (args.accountIds as unknown[]).map((a) => String(a))
				: undefined;
			const data = (await approveAsRead(ctx, id, accountIds, args)) ?? (await approveAsRead(ctx, id, accountIds, args));
			if (!data) throw new McpToolError("This clip is being changed right now. Look at it with queue_list, and approve it if it still needs it.", 409);
			// It has its time: there is no next step.
			if (data.status === "scheduled") return { item: data };

			const { nextStepAfterQueueApprove } = await import("../workflow");
			let leaveInReview = true;
			const pipelineId = (data.pipeline_id as string | null) ?? undefined;
			if (pipelineId) {
				const { data: pipe } = await ctx.supabase
					.from("pipeline_configs")
					.select("generation_settings")
					.eq("id", pipelineId)
					.maybeSingle();
				leaveInReview = !autoPostSettings(pipe?.generation_settings).on;
			}
			return {
				item: data,
				// queue_auto_schedule is scoped by pipelineId.
				nextStep: nextStepAfterQueueApprove(data.id, pipelineId, leaveInReview),
			};
		},
	},
	{
		name: "queue_schedule",
		description:
			'Schedule a clip for a SPECIFIC date/time and sync it to the GHL Social Planner. Takes a clip that is approved, scheduled or failed, or one in review that the user said yes to (userApproved) — pending, trimming, posting, and posted are rejected. `scheduledFor` must be ISO 8601 WITH a timezone (e.g. "2026-07-15T14:30:00Z" or "2026-07-15T10:30:00-04:00"); naive/local times and times within 5 minutes are rejected — convert the user\'s local time to a UTC "Z" or ±HH:MM offset, or use queue_post_now. Use queue_auto_schedule to auto-fill the next open slot. Optionally set `accountIds` (from social_accounts_list) — if the clip has no social accounts assigned, it is saved as scheduled but won\'t sync/post anywhere (see `warning`). Requires editor access.',
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				scheduledFor: {
					type: "string",
					description:
						'ISO 8601 datetime WITH timezone, e.g. "2026-07-15T14:30:00Z" (UTC) or "2026-07-15T10:30:00-04:00". Must be in the future.',
				},
				accountIds: {
					type: "array",
					items: { type: "string" },
					description:
						"user_social_connections ids to post to (from social_accounts_list). Overrides any accounts set at approve time.",
				},
				userApproved: USER_APPROVED,
			},
			required: ["id", "scheduledFor"],
		},
		outputSchema: {
			type: "object",
			properties: {
				item: {
					type: "object",
					properties: {
						id: { type: "string" },
						status: { type: "string" },
						scheduled_for: { type: ["string", "null"] },
					},
				},
				ghlSync: GHL_SYNC,
				warning: { type: "string" },
			},
			required: ["item"],
		},
		async handler(args, ctx) {
			const id = reqString(args, "id");
			const scheduledFor = parseScheduledFor(reqString(args, "scheduledFor"));
			const { effectiveUserId, row } = await resolveRowActor(ctx, id, "editor");
			if (!canQueueSchedule(row.status as string | null)) {
				throw new McpToolError(
					`queue_schedule only accepts clips that are reviewing, approved, scheduled, or failed. This clip is "${String(row.status ?? "unknown")}".`,
					409,
				);
			}
			const accountIds = Array.isArray(args.accountIds)
				? (args.accountIds as unknown[]).map((a) => String(a))
				: undefined;
			if (await clipHasGoneOut(ctx.supabase, { ...row, ...(accountIds ? { selected_account_ids: accountIds } : {}), id, user_id: effectiveUserId })) {
				throw new McpToolError(GONE_OUT_MESSAGE, 409);
			}
			await requireApproval(ctx, row, { userApproved: optBool(args, "userApproved"), accountIds });

			const update: Record<string, unknown> = {
				status: "scheduled",
				scheduled_for: scheduledFor,
				updated_at: new Date().toISOString(),
			};
			if (accountIds) update.selected_account_ids = accountIds;
			// An account whose service only posts now is refused before the row is written.
			{
				const { scheduleRefusal } = await import("@/lib/posting/schedule-check");
				const refusal = await scheduleRefusal(
					ctx.supabase,
					effectiveUserId,
					accountIds ?? ((row.selected_account_ids as string[] | null) ?? []),
					scheduledFor,
				);
				if (refusal) throw new McpToolError(`${refusal} social_accounts_list marks such accounts can_schedule: false; use queue_post_now for them.`, 409);
			}
			// Giving a paused post a time ends its pause.
			{
				const { data: metaRow } = await ctx.supabase
					.from("pipeline_queue")
					.select("social_meta")
					.eq("id", id)
					.maybeSingle();
				if (queuePauseOf(metaRow?.social_meta)) update.social_meta = withoutQueuePause(metaRow?.social_meta);
			}

			const { data, error } = await ctx.supabase
				.from("pipeline_queue")
				.update(update)
				.eq("id", id)
				.eq("user_id", effectiveUserId)
				// It can go out while this call reads the accounts.
				.neq("status", "posted")
				.neq("status", "posting")
				.select("*")
				.maybeSingle();
			if (error) throw new McpToolError(error.message, 500);
			if (!data) throw new McpToolError(GONE_OUT_MESSAGE, 409);

			let ghlSync: { ok: boolean; error?: string; postedImmediately?: boolean } | undefined;
			let warning: string | undefined;
			let returned = data;
			if ((data.selected_account_ids as string[] | null)?.length) {
				try {
					const { syncScheduleToGhl } = await import("@/lib/pipeline/ghl-sync");
					const res = await syncScheduleToGhl(data);
					if (res.item) returned = { ...data, ...res.item };
					ghlSync = res.error
						? { ok: false, error: res.error, postedImmediately: res.postedImmediately }
						: { ok: true, postedImmediately: res.postedImmediately };
				} catch (e) {
					ghlSync = { ok: false, error: e instanceof Error ? e.message : String(e) };
				}
			} else {
				warning =
					"Scheduled, but no social account is assigned so this will NOT publish anywhere. Call social_accounts_list and re-run queue_schedule (or queue_approve) with accountIds. If the user has no accounts, share the connectUrl so they connect one.";
			}
			await noteApproval(ctx, row, args);

			return {
				item: { id: returned.id, status: returned.status, scheduled_for: returned.scheduled_for },
				ghlSync,
				...(warning ? { warning } : {}),
			};
		},
	},
	{
		name: "queue_post_now",
		description:
			"Immediately post an approved or scheduled clip to its selected social accounts via GHL. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { id: { type: "string" } },
			required: ["id"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				status: { type: "string", enum: ["posted", "failed"] },
				results: {
					type: "array",
					items: {
						type: "object",
						properties: {
							accountId: { type: "string" },
							ok: { type: "boolean" },
							error: { type: "string" },
							ghlPostId: { type: "string" },
						},
						required: ["accountId", "ok"],
					},
				},
			},
			required: ["ok", "status", "results"],
		},
		async handler(args, ctx) {
			const id = reqString(args, "id");
			const { effectiveUserId } = await resolveRowActor(ctx, id, "editor");
			try {
				return await postPipelineQueueItem(effectiveUserId, id, ctx.supabase);
			} catch (e) {
				if (e instanceof PipelinePostError) throw new McpToolError(e.message, e.status);
				throw e;
			}
		},
	},
	{
		name: "queue_get_social_meta",
		description:
			"Read the saved social copy (per-platform title, description, tags, CTA + platform_settings) for a review-queue clip. Use to inspect what generate_social_meta produced or what was set manually before editing/scheduling. platform_settings that came with AI copy are only a start: what the pipeline's Publish settings say for the account (privacy, post type) goes before them when the clip is posted. low_confidence: true means there was no usable speech to write from: check the text against the video, or write it with queue_set_social_meta. Auto post leaves such a clip in review.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { id: { type: "string" } },
			required: ["id"],
		},
		outputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				socialMeta: { type: ["object", "null"], additionalProperties: true },
			},
			required: ["id", "socialMeta"],
		},
		async handler(args, ctx) {
			const id = reqString(args, "id");
			const { row } = await resolveRowActor(ctx, id, "viewer");
			return { id, socialMeta: row.social_meta ?? null };
		},
	},
	{
		name: "queue_set_social_meta",
		description:
			"Set the post text on a review-queue clip (exact text, no AI). Text is in layers: General (every platform), then a platform, then one account; a layer with text of its own replaces the caption and hashtags above it. platform 'all' (or the clip's first platform) writes General; another platform writes that platform's layer; accountId (a user_social_connections id) writes that account's. Only the fields you pass change; a new layer starts from the text it inherits. clear: true removes the layer so it shows the one above again. Required-text rules are re-applied; `note` says what was added back. Use generate_social_meta to write with AI. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "string", description: "pipeline_queue item id" },
				platform: { type: "string", description: "'all' for General, or a platform id (youtube, tiktok, instagram, facebook, x, threads, linkedin, pinterest, google_business, bluesky, reddit)." },
				accountId: { type: "string", description: "Write this account's own text instead (social_accounts_list id)." },
				title: { type: "string" },
				description: { type: "string", description: "The caption." },
				tags: {
					type: "array",
					items: { type: "string" },
					description: "Hashtags without the # prefix.",
				},
				call_to_action: { type: "string" },
				clear: { type: "boolean", description: "Remove this platform's or account's own text." },
			},
			required: ["id", "platform"],
		},
		outputSchema: {
			type: "object",
			properties: {
				item: QUEUE_ITEM_SOCIAL,
				layer: { type: "string" },
				requiredTextReadded: { type: "array", items: { type: "string" } },
				note: { type: "string" },
			},
			required: ["item"],
		},
		async handler(args, ctx) {
			const id = reqString(args, "id");
			const platform = normalizePlatform(reqString(args, "platform"));
			const accountId = optString(args, "accountId")?.trim() || undefined;
			const { effectiveUserId, row } = await resolveRowActor(ctx, id, "editor");

			const social = (row.social_meta as Record<string, unknown> | null) ?? {};
			const clipTitle = (row.clip_title as string | null) ?? null;
			const copy = readCopy(social, clipTitle);
			const entries = Array.isArray(social.platforms) ? (social.platforms as Array<Record<string, unknown>>) : [];
			const firstPlatform = normalizePlatform((entries[0]?.platform as string) ?? "");
			const target: CopyTarget = accountId
				? { layer: "account", accountId }
				: platform === "all" || !platform || (platform === firstPlatform && !copy.platforms?.[platform])
					? { layer: "general" }
					: { layer: "platform", platform };
			if (target.layer === "platform" && !allPlatforms().some((p) => p.id === platform)) {
				throw new McpToolError(`platform must be 'all' or one of: ${allPlatforms().map((p) => p.id).join(", ")}`, 400);
			}

			let accountPlatform = "";
			if (accountId) {
				const { data: conn } = await ctx.supabase
					.from("user_social_connections")
					.select("id, platform")
					.eq("id", accountId)
					.eq("user_id", effectiveUserId)
					.maybeSingle();
				if (!conn) throw new McpToolError("That account is not one of this user's connected accounts (social_accounts_list).", 404);
				accountPlatform = normalizePlatform(String(conn.platform ?? ""));
			}

			let next: PostCopy;
			if (args.clear === true) {
				if (target.layer === "general") throw new McpToolError("General has no layer above it to fall back to; set its text instead.", 400);
				next = setLayer(copy, target, null);
			} else {
				// A new layer starts from what it shows now (Customize in the review card).
				const shown = resolveCopy(copy, target.layer === "account" ? accountPlatform : target.layer === "platform" ? target.platform : "all", target.layer === "account" ? accountId : null);
				const own = layerAt(copy, target);
				const base = own && hasOwnBlock(own) ? own : { title: shown.title, caption: shown.caption, hashtags: shown.hashtags };
				const title = optString(args, "title");
				const description = optString(args, "description");
				next = setLayer(copy, target, {
					title: title ?? base.title,
					caption: description ?? base.caption,
					hashtags: Array.isArray(args.tags) ? normalizeTagList((args.tags as unknown[]).map((t) => String(t))) : (base.hashtags ?? []),
					by: "person",
				});
			}

			// A save never drops the clip's required text: put back what the
			// edit removed (exactly once, in the rule's own field).
			const rules = await loadRulesForQueueItem(ctx.supabase, row as Record<string, unknown>);
			const applied = applyRulesToCopy(next, rules, accountId ? { [accountId]: accountPlatform } : {});
			let nextSocial = writeCopy(social, applied.copy);
			const cta = optString(args, "call_to_action");
			if (cta !== undefined) {
				// The call to action is not part of the layers: it stays on the platform's entry.
				const key = target.layer === "platform" ? target.platform : null;
				const list = (nextSocial.platforms as Array<Record<string, unknown>>).map((e) => ({ ...e }));
				const entry = (key && list.find((e) => normalizePlatform(e.platform as string) === key)) || list[0];
				if (entry) entry.call_to_action = cta;
				nextSocial = { ...nextSocial, platforms: list };
			}
			nextSocial = {
				...nextSocial,
				generated_by: (social.generated_by as string) || "mcp:manual",
				generated_at: new Date().toISOString(),
			};

			const { data, error } = await ctx.supabase
				.from("pipeline_queue")
				.update({
					social_meta: nextSocial,
					updated_at: new Date().toISOString(),
				})
				.eq("id", id)
				.eq("user_id", effectiveUserId)
				.select("id, social_meta")
				.maybeSingle();
			if (error) throw new McpToolError(error.message, 500);
			if (!data) throw new McpToolError("Queue item not found", 404);
			const note = readdedNote(applied.readded);
			const layer = target.layer === "general" ? "general" : target.layer === "platform" ? `platform:${target.platform}` : `account:${target.accountId}`;
			return {
				item: data,
				layer,
				...(applied.readded.length ? { requiredTextReadded: applied.readded.map((r) => `${r.where}: ${r.text}`), note } : {}),
			};
		},
	},
	{
		name: "queue_set_platform_settings",
		description:
			"Set per-post publishing options (post type, privacy, and platform toggles) for ONE platform on a review-queue clip. They hold for this clip alone and beat the pipeline's Publish settings (pipeline_set_publishing_profiles) and anything set on this clip before, for one account too. Only the keys you pass change; without them the clip posts as the pipeline's settings for the account say, and where those say nothing as a public feed post with comments, duets and stitches allowed.\n\nCommon keys by platform:\n- facebook/instagram: type ('post'|'story'|'reel'). instagram also: showOnFeed (bool, reels), trialReel (bool: a reel shown to non-followers first) with trialReelShare ('auto' = Instagram shares it with followers if it does well | 'manual'), publishViaPushNotification (bool, stories), publisherNote (string).\n- youtube: type ('video'|'short'), privacyLevel ('public'|'unlisted'|'private'), title (string), categoryId (number), defaultLanguage / defaultAudioLanguage (BCP-47 tag of the title+description / of the speech, e.g. 'es-419'; unset lets YouTube guess).\n- tiktok: privacyLevel ('PUBLIC_TO_EVERYONE'|'MUTUAL_FOLLOW_FRIENDS'|'SELF_ONLY'), enableComment/enableDuet/enableStitch (bool), videoDisclosure/promoteYourBrand/promoteOtherBrand (bool).\n- linkedin: postAsPdf (bool), pdfTitle (string).\n- pinterest: title (string), link (url), boardId (string).\n- google_business: gmbEventType ('STANDARD'|'EVENT'|'OFFER'), actionType (CTA), url (the CTA link GHL posts — required when actionType is not 'none'), title/offerTitle/startDate/endDate/couponCode/redeemOnlineUrl/termsConditions.\n\nUse queue_set_social_meta for the caption/title/tags/CTA copy itself. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "string", description: "pipeline_queue item id" },
				platform: { type: "string", enum: [...KNOWN_PLATFORMS] },
				settings: {
					type: "object",
					description:
						"Key/value publishing options to merge into this platform's settings (e.g. { \"type\": \"reel\", \"privacyLevel\": \"public\" }).",
				},
			},
			required: ["id", "platform", "settings"],
		},
		outputSchema: {
			type: "object",
			properties: { item: QUEUE_ITEM_SOCIAL },
			required: ["item"],
		},
		async handler(args, ctx) {
			const id = reqString(args, "id");
			const platform = reqString(args, "platform");
			if (!(KNOWN_PLATFORMS as readonly string[]).includes(platform)) {
				throw new McpToolError(
					`platform must be one of: ${KNOWN_PLATFORMS.join(", ")}`,
					400,
				);
			}
			const settings = args.settings;
			if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
				throw new McpToolError("settings must be an object", 400);
			}
			const problem = privacyProblem(platform, settings as Record<string, unknown>) ?? trialReelProblem(platform, settings as Record<string, unknown>);
			if (problem) throw new McpToolError(problem, 400);
			const { effectiveUserId, row } = await resolveRowActor(ctx, id, "editor");

			const social = (row.social_meta as Record<string, unknown> | null) ?? {};
			let copy = readCopy(social, (row.clip_title as string | null) ?? null);
			// A title is text: it goes to the platform's text, where posting looks for it.
			const { title, ...options } = withTrialReelType(settings as Record<string, unknown>);
			if (typeof title === "string") {
				const target: CopyTarget = { layer: "platform", platform };
				copy = setLayer(copy, target, { ...layerAt(copy, target), title, by: "person" });
			}
			if (Object.keys(options).length > 0) {
				// The accounts this clip has settings of its own for: those on this platform follow.
				const own = Object.keys(copy.accounts ?? {});
				const { data: connections, error: connectionsError } = own.length
					? await ctx.supabase.from("user_social_connections").select("id, platform").in("id", own)
					: { data: [], error: null };
				if (connectionsError) throw new McpToolError(connectionsError.message, 500);
				const onPlatform = (connections ?? []).filter((c) => normalizePlatform(String(c.platform ?? "")) === platform).map((c) => String(c.id));
				copy = setPlatformSettings(copy, platform, options, onPlatform);
			}
			const nextSocial = writeCopy(social, copy);

			const { data, error } = await ctx.supabase
				.from("pipeline_queue")
				.update({
					social_meta: nextSocial,
					updated_at: new Date().toISOString(),
				})
				.eq("id", id)
				.eq("user_id", effectiveUserId)
				.select("id, social_meta")
				.maybeSingle();
			if (error) throw new McpToolError(error.message, 500);
			if (!data) throw new McpToolError("Queue item not found", 404);
			return { item: data };
		},
	},
	{
		name: "queue_reject",
		description:
			"Reject a clip in the review queue: takes back its scheduled posts, then removes it (the UI's Reject button). Kept, with an error, when a post cannot be taken back. For clips you don't want to publish. Irreversible. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { id: { type: "string", description: "pipeline_queue item id" }, anyway: { type: "boolean" } },
			required: ["id"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, id: { type: "string" } },
			required: ["ok", "id"],
		},
		async handler(args, ctx) {
			return deleteQueueRow(ctx, args);
		},
	},
	{
		name: "queue_delete",
		description:
			"Delete ANY queue item regardless of status (reviewing, approved, scheduled, or posted). Takes back its scheduled posts first; kept, with an error, when one cannot be taken back. Same effect as queue_reject, for cleaning up at any stage. Irreversible. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { id: { type: "string", description: "pipeline_queue item id" }, anyway: { type: "boolean" } },
			required: ["id"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, id: { type: "string" } },
			required: ["ok", "id"],
		},
		async handler(args, ctx) {
			return deleteQueueRow(ctx, args);
		},
	},
	{
		name: "queue_render_frames",
		description:
			"QC step after a render finishes and before queue_approve: extracts stills from the clip's PRODUCED video (trimmed_video_url), so you see the real reframe, the row's own merge values and its resolved clip lengths, which a template still cannot show. Pass queueItemId and times in seconds: the opening title, each segment, a mid-transition and the final CTA. For 9:16, critical text stays in the center ~80% (~10–15% top, ~15–20% bottom clear) and nothing clips at transitions; otherwise fix the template and re-render before approving. Needs a signed-in browser tab. Returns { ok, queueItemId, videoUrl, durationSec, frames: [{ time, imageUrl, width, height }], errors }. Read action-editor://skills/publish-workflow",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				queueItemId: {
					type: "string",
					description:
						"pipeline_queue row id of the clip to inspect (from generate_run results or queue_list).",
				},
				pipelineId: {
					type: "string",
					description:
						"Optional. Pass for a shared pipeline so the OWNER-scoped queue row resolves.",
				},
				times: {
					type: "array",
					items: { type: "number", minimum: 0 },
					minItems: 1,
					description:
						"Timestamps in SECONDS to sample. Include the opening title, each slide/segment, a mid-transition, and the final CTA frame.",
				},
				width: {
					type: "number",
					description:
						"Optional downscale width in px for the returned stills (aspect preserved). Omit for source resolution.",
				},
				format: {
					type: "string",
					enum: ["jpg", "png", "webp"],
					default: "jpg",
				},
			},
			required: ["queueItemId", "times"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				queueItemId: { type: "string" },
				videoUrl: { type: "string" },
				durationSec: { type: "number" },
				frames: {
					type: "array",
					items: {
						type: "object",
						properties: {
							time: { type: "number" },
							imageUrl: { type: "string" },
							width: { type: "number" },
							height: { type: "number" },
						},
						required: ["time", "imageUrl"],
					},
				},
				errors: { type: "array", items: { type: "string" } },
			},
			required: ["ok", "queueItemId", "frames"],
			additionalProperties: true,
		}),
	},
	{
		name: "queue_qc_render",
		description:
			"QUALITY-CONTROL step: run AFTER a render finishes and BEFORE queue_approve. Stills from the produced video (trimmed_video_url), a whole-frame NSFW classifier (Marqo NSFW 384) on a 1fps grid (a frame scoring 0.9 or more fails as kind=nudity; 0.7 or more is marked nsfw), and a layout QC on opening/mid/CTA. First, before any model loads, a black, silent (sound due) or shorter-than-its-clip file fails (verdict.render) and skips the layout model. Runs on a vision box, or in your tab or the cloud editor when none is up. Returns { ok, queueItemId, frames, verdict:{ pass, nsfw, issues[] } }. pass is false on that, nudity or layout fail; nsfw:true still passes. Does not auto-approve. Long-running: poll mcp_job_status.",
		runtime: "server",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				queueItemId: {
					type: "string",
					description:
						"pipeline_queue row id (from generate_run results or queue_list).",
				},
				pipelineId: {
					type: "string",
					description:
						"Optional. Pass for a shared pipeline so the OWNER-scoped queue row resolves.",
				},
				times: {
					type: "array",
					items: { type: "number", minimum: 0 },
					description:
						"Optional timestamps in seconds. Omit to use opening / mid / CTA plus a 1fps nudity grid.",
				},
				beats: {
					type: "array",
					description:
						"Clip Spec beats: frames sampled inside each window, the beat's question asked, OCR checks onScreenAny. Issues carry time and beat.",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							label: { type: "string" },
							startSec: { type: "number", minimum: 0 },
							endSec: { type: ["number", "null"], minimum: 0 },
							onScreenAny: { type: "array", items: { type: "string" } },
							visualAny: { type: "array", items: { type: "string" } },
							avoid: { type: "array", items: { type: "string" } },
						},
						required: ["label", "startSec"],
					},
				},
				brandTerms: {
					type: "array",
					items: { type: "string" },
					description:
						"Brand spellings OCR must read exactly; a near miss is a misspelling.",
				},
				question: {
					type: "string",
					description:
						"Optional ask (CTA line + required_on_screen). Omit for the nudity check + layout only.",
				},
			},
			required: ["queueItemId"],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				queueItemId: { type: "string" },
				frames: { type: "array", items: { type: "object", additionalProperties: true } },
				verdict: {
					type: "object",
					properties: {
						pass: { type: "boolean" },
						nsfw: { type: "boolean" },
						kind: { type: ["string", "null"] },
						issues: { type: "array", items: { type: "string" } },
					},
					additionalProperties: true,
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "queueItemId"],
			additionalProperties: true,
		}),
		async handler(args, ctx) {
			const id = reqString(args, "queueItemId");
			const { row, effectiveUserId } = await resolveRowActor(ctx, id, "viewer");
			const videoUrl = String(row.trimmed_video_url ?? "").trim();
			if (!videoUrl) {
				throw new McpToolError(
					"This clip has no rendered video yet (trimmed_video_url is empty). Wait for generate_run to finish, then retry.",
					409,
				);
			}
			// The pipeline agent queues a check the moment a render lands, and the
			// chat asks for one too. Both waited on the same box with the same
			// video, so the second call rides the first job.
			const active = await activeQcJob(ctx, id, effectiveUserId);
			if (active) return active;
			// What the file is held to before any vision model loads: the clip's
			// span and whether footage and sound were due (lib/render/gate.ts).
			const { qcExpectationsFromSocialMeta } = await import("@/lib/render/gate");
			const expect = qcExpectationsFromSocialMeta(row.social_meta);
			return dispatchBrowserJob({
				userId: ctx.userId,
				tool: "queue_qc_render",
				args: {
					...args,
					queueItemId: id,
					videoUrl,
					trimmed_video_url: videoUrl,
					expect,
				},
				idleTimeoutMs: 8 * 60_000,
				hardCapMs: 10 * 60_000,
				handoff: true,
			});
		},
	},
	{
		name: "queue_set_source_spans",
		description:
			"Record where a rendered clip was cut from: the ordered spans [{ provider, providerFileId, fromSec, toSec }] on the review item, so a multi-source cut keeps its provenance. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "string", description: "pipeline_queue item id" },
				spans: {
					type: "array",
					items: {
						type: "object",
						properties: {
							provider: { type: "string" },
							providerFileId: { type: "string" },
							fromSec: { type: "number", minimum: 0 },
							toSec: { type: "number", minimum: 0 },
						},
						required: ["provider", "providerFileId", "fromSec", "toSec"],
					},
				},
			},
			required: ["id", "spans"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, id: { type: "string" }, count: { type: "number" } },
			required: ["ok", "id"],
		},
		async handler(args, ctx) {
			const id = reqString(args, "id");
			const spans = Array.isArray(args.spans)
				? (args.spans as Array<Record<string, unknown>>)
						.filter(
							(s) =>
								s &&
								typeof s.provider === "string" &&
								typeof s.providerFileId === "string" &&
								typeof s.fromSec === "number" &&
								typeof s.toSec === "number" &&
								s.toSec > s.fromSec,
						)
						.map((s) => ({
							provider: String(s.provider),
							providerFileId: String(s.providerFileId),
							fromSec: Number(s.fromSec),
							toSec: Number(s.toSec),
						}))
				: [];
			await resolveRowActor(ctx, id, "editor");
			const { error } = await ctx.supabase
				.from("pipeline_queue")
				.update({ source_spans: spans })
				.eq("id", id);
			if (error) throw new McpToolError(error.message, 500);
			return { ok: true, id, count: spans.length };
		},
	},
	{
		name: "queue_reorder",
		description:
			"Reorder queue items (drag-and-drop). Recomputes scheduled_for from posting rules and the new order; paused items are skipped, and items still in review get no time. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				orderedIds: {
					type: "array",
					items: { type: "string" },
					description: "Queue item ids in the desired order.",
				},
			},
			required: ["pipelineId", "orderedIds"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const requestedIds = Array.isArray(args.orderedIds)
				? args.orderedIds.filter((id): id is string => typeof id === "string" && !!id.trim())
				: [];
			if (requestedIds.length === 0) {
				throw new McpToolError("orderedIds is required", 400);
			}
			let actor;
			try {
				actor = await resolvePipelineQueueActor(
					ctx.supabase,
					pipelineId,
					ctx.userId,
					"editor",
				);
			} catch (e) {
				if (e instanceof PipelineAccessError) {
					throw new McpToolError(e.message, e.status);
				}
				throw e;
			}
			const heldSet = new Set<string>();
			const results: Array<{
				id: string;
				scheduledFor: string | null;
				ghlSynced: boolean;
				error?: string;
			}> = [];
			// A paused post waits until it is resumed (lib/pipeline/queue-pause.ts), one that went out has had its time,
			// and one in review gets none before it is approved.
			const { data: pauseRows } = await ctx.supabase
				.from("pipeline_queue")
				.select("id, status, scheduled_for, social_meta, trimmed_video_url, selected_account_ids, post_result")
				.in("id", requestedIds);
			for (const r of pauseRows ?? []) {
				if (isQueueItemPaused(r)) heldSet.add(r.id as string);
				else if (await clipHasGoneOut(ctx.supabase, { ...r, id: r.id as string, user_id: actor.effectiveUserId })) {
					results.push({ id: r.id as string, scheduledFor: null, ghlSynced: false, error: GONE_OUT_MESSAGE });
				} else if (!wasApproved(r)) results.push({ id: r.id as string, scheduledFor: null, ghlSynced: false, error: IN_REVIEW_MESSAGE });
			}
			const orderedIds = requestedIds.filter((id) => !heldSet.has(id) && !results.some((r) => r.id === id));
			if (orderedIds.length === 0) {
				return {
					ok: results.length === 0,
					results,
					summary: { succeeded: 0, failed: results.length, total: results.length },
					held: heldSet.size,
				};
			}

			const rules = await readPostingSchedule(
				ctx.supabase,
				actor.effectiveUserId,
				pipelineId,
			);
			if (!rules) {
				throw new McpToolError(
					"No posting times set. Set them with schedule_set_rules (Publish → Publish settings → Auto post).",
					400,
				);
			}

			const { data: existingScheduled } = await ctx.supabase
				.from("pipeline_queue")
				.select("id, scheduled_for")
				.eq("user_id", actor.effectiveUserId)
				.eq("pipeline_id", pipelineId)
				.eq("status", "scheduled")
				.not("scheduled_for", "is", null);
			const fixedTimes = (existingScheduled || [])
				.filter((s) => !orderedIds.includes(s.id as string))
				.map((s) => new Date(s.scheduled_for as string));

			// The same video does not go out twice at one time on one platform.
			const { loadDuplicateTimes, slotsForClips } = await import("@/lib/posting/duplicate-times");
			const duplicateTimes = await loadDuplicateTimes(
				ctx.supabase,
				actor.effectiveUserId,
				(pauseRows ?? []).filter((r) => orderedIds.includes(r.id as string)),
			);
			const newSlots = slotsForClips(rules, fixedTimes, orderedIds, duplicateTimes);
			const { cancelAllGhlPostsForItem, syncScheduleToGhl, rescheduleGhlPosts } =
				await import("@/lib/pipeline/ghl-sync");
			for (let i = 0; i < orderedIds.length; i++) {
				const itemId = orderedIds[i];
				const newTime = newSlots[i]?.toISOString() || null;
				try {
					const { data: updatedItem, error: updateErr } = await ctx.supabase
						.from("pipeline_queue")
						.update({
							queue_position: i,
							status: newTime ? "scheduled" : "approved",
							scheduled_for: newTime,
							updated_at: new Date().toISOString(),
						})
						.eq("id", itemId)
						.eq("user_id", actor.effectiveUserId)
						.neq("status", "posted")
						.neq("status", "posting")
						.select()
						.single();
					if (updateErr || !updatedItem) {
						results.push({
							id: itemId,
							scheduledFor: newTime,
							ghlSynced: false,
							error: updateErr?.message || "Update failed",
						});
						continue;
					}
					let ghlSynced = false;
					if (newTime && updatedItem.selected_account_ids?.length > 0) {
						const rescheduleResult = await rescheduleGhlPosts(
							itemId,
							actor.effectiveUserId,
							newTime,
						);
						if (rescheduleResult.rescheduled > 0 && rescheduleResult.failed === 0) {
							ghlSynced = true;
						} else {
							// Takes the earlier posts back itself: an account whose post stays is left out, the others get theirs.
							const syncResult = await syncScheduleToGhl(updatedItem);
							const scheduledForOut = syncResult.item ? syncResult.item.scheduled_for : newTime;
							ghlSynced = !syncResult.error;
							results.push({
								id: itemId,
								scheduledFor: scheduledForOut,
								ghlSynced,
								...(syncResult.error ? { error: syncResult.error } : {}),
							});
							continue;
						}
					} else if (!newTime) {
						const preCancel = await cancelAllGhlPostsForItem(itemId, actor.effectiveUserId);
						if (preCancel.failed > 0) {
							results.push({
								id: itemId,
								scheduledFor: newTime,
								ghlSynced: false,
								error: "Could not cancel the existing HighLevel post.",
							});
							continue;
						}
					}
					results.push({ id: itemId, scheduledFor: newTime, ghlSynced });
				} catch (err) {
					results.push({
						id: itemId,
						scheduledFor: newTime,
						ghlSynced: false,
						error: err instanceof Error ? err.message : "Unknown error",
					});
				}
			}
			const succeeded = results.filter((r) => !r.error).length;
			const failed = results.filter((r) => r.error).length;
			return {
				ok: failed === 0,
				results,
				summary: { succeeded, failed, total: results.length },
			};
		},
	},
];
