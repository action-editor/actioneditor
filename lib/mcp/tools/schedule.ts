/**
 * lib/mcp/tools/schedule.ts — Server-runtime MCP tools for the recurring posting
 * schedule and bulk auto-scheduling of approved clips.
 *
 * A pipeline's schedule is its Auto post times (Publish → Publish settings,
 * `agent.posting`), read and written through lib/posting/schedule.ts, the same
 * as app/api/posting-rules. Without a pipeline, the account default is the
 * legacy posting_rules row. getNextAvailableSlots fills approved clips into the
 * next open slots, syncing each to the GHL Social Planner (via syncScheduleToGhl).
 */

import { OWN_MACHINE_LANGUAGE_ARG } from "@/lib/fleet/own-machine-language";
import {
	cancelScheduledCall,
	listScheduledCalls,
	runScheduledCallNow,
	updateScheduledCall,
} from "@/lib/mcp/scheduled-calls-edit";
import { ScheduleCallError } from "@/lib/mcp/scheduled-calls";
import {
	resolvePipelineQueueActor,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import {
	PostingScheduleError,
	readPostingSchedule,
	savePipelinePostingSchedule,
} from "@/lib/posting/schedule";
import { savePostingRules } from "@/lib/posting/rules-save";
import { normalizeSkipWakes } from "@/lib/pipeline/agent/settings";
import { queuePauseOf } from "@/lib/pipeline/queue-pause";
import { loadDuplicateTimes, slotsForClips } from "@/lib/posting/duplicate-times";
import { getNextAvailableSlots, type PostingRules } from "@/lib/posting/schedule-utils";
import {
	type JsonSchemaNode,
	type McpToolContext,
	type ToolDef,
	McpToolError,
	optNumber,
	optString,
} from "../types";

/** Posting rules cadence. */
const RULES_SCHEMA: JsonSchemaNode = {
	type: "object",
	properties: {
		posts_per_day: { type: "number" },
		time_slots: { type: "array", items: { type: "string" } },
		timezone: { type: "string" },
		active_days: { type: "array", items: { type: "number" } },
	},
	required: ["posts_per_day", "time_slots", "timezone", "active_days"],
};

const DEFAULT_RULES: PostingRules = {
	posts_per_day: 2,
	time_slots: ["10:00", "15:00"],
	timezone: "America/New_York",
	active_days: [1, 2, 3, 4, 5],
};


async function resolveScheduleActor(
	ctx: McpToolContext,
	pipelineId: string | null,
	role: "owner" | "editor" | "viewer",
): Promise<string> {
	if (!pipelineId) return ctx.userId;
	try {
		const actor = await resolvePipelineQueueActor(
			ctx.supabase,
			pipelineId,
			ctx.userId,
			role,
		);
		return actor.effectiveUserId;
	} catch (e) {
		if (e instanceof PipelineAccessError) throw new McpToolError(e.message, e.status);
		throw e;
	}
}

/**
 * The effective posting schedule for an owner: the pipeline's Auto post times,
 * else the legacy rows (lib/posting/schedule.ts), else built-in defaults.
 */
async function loadRules(
	ctx: McpToolContext,
	effectiveUserId: string,
	pipelineId: string | null,
): Promise<PostingRules> {
	const found = await readPostingSchedule(ctx.supabase, effectiveUserId, pipelineId);
	if (!found) return { ...DEFAULT_RULES };
	const { source: _source, ...rules } = found;
	return rules;
}

function sanitizeTimeSlots(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const slots = raw
		.filter((s): s is string => typeof s === "string" && /^\d{2}:\d{2}$/.test(s))
		.filter((s) => {
			const [h, m] = s.split(":").map(Number);
			return h >= 0 && h <= 23 && m >= 0 && m <= 59;
		});
	return slots;
}

function sanitizeActiveDays(raw: unknown): number[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const days = Array.from(
		new Set(
			raw
				.map((d) => Number(d))
				.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
		),
	).sort((a, b) => a - b);
	return days;
}

export const scheduleTools: ToolDef[] = [
	{
		name: "schedule_get_rules",
		description:
			"Read the recurring posting schedule (cadence) for your account or a specific pipeline: posts_per_day (frequency), time_slots (24h 'HH:MM'), timezone (IANA), active_days (0=Sun..6=Sat). With pipelineId these are the pipeline's Auto post times (Publish settings); omit it for the account default. Falls back to defaults if none are set.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: { rules: RULES_SCHEMA },
			required: ["rules"],
		},
		async handler(args, ctx) {
			const pipelineId = optString(args, "pipelineId") ?? null;
			const effectiveUserId = await resolveScheduleActor(ctx, pipelineId, "viewer");
			const rules = await loadRules(ctx, effectiveUserId, pipelineId);
			return { rules };
		},
	},
	{
		name: "schedule_set_rules",
		description:
			"Set the recurring posting schedule for a pipeline (its Auto post times under Publish settings) or, without pipelineId, the account default. Partial update — only the fields you pass change. timeSlots as 24h 'HH:MM' strings; on a pipeline they are whole hours at least an hour apart (e.g. ['09:00','17:00']). postsPerDay keeps the earliest N times. timezone as an IANA name, activeDays as 0-6 where 0=Sunday. These drive approve, queue_reorder, queue_auto_schedule and Auto post's next slot. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				postsPerDay: { type: "number", description: "1-10 posts per active day." },
				timeSlots: {
					type: "array",
					items: { type: "string" },
					description: "24h times 'HH:MM', e.g. ['10:00','15:00'].",
				},
				timezone: { type: "string", description: "IANA timezone, e.g. 'America/New_York'." },
				activeDays: {
					type: "array",
					items: { type: "number" },
					description: "Days of week 0=Sun..6=Sat, e.g. [1,2,3,4,5] for weekdays.",
				},
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: { rules: RULES_SCHEMA },
			required: ["rules"],
		},
		async handler(args, ctx) {
			const pipelineId = optString(args, "pipelineId") ?? null;
			const effectiveUserId = await resolveScheduleActor(ctx, pipelineId, "editor");

			const current = await loadRules(ctx, effectiveUserId, pipelineId);

			const postsPerDay = optNumber(args, "postsPerDay");
			const timeSlots = sanitizeTimeSlots(args.timeSlots);
			const timezone = optString(args, "timezone");
			const activeDays = sanitizeActiveDays(args.activeDays);

			if (args.timeSlots !== undefined && (!timeSlots || timeSlots.length === 0)) {
				throw new McpToolError(
					"timeSlots must be a non-empty array of 'HH:MM' strings",
					400,
				);
			}
			if (args.activeDays !== undefined && (!activeDays || activeDays.length === 0)) {
				throw new McpToolError(
					"activeDays must be a non-empty array of integers 0-6",
					400,
				);
			}

			const nextPostsPerDay =
				postsPerDay !== undefined
					? Math.max(1, Math.min(10, Math.round(postsPerDay)))
					: undefined;
			const wantedTimes = timeSlots ?? (nextPostsPerDay !== undefined ? current.time_slots : undefined);
			const keptTimes = wantedTimes
				? [...wantedTimes].sort().slice(0, nextPostsPerDay ?? wantedTimes.length)
				: undefined;

			if (pipelineId) {
				try {
					const rules = await savePipelinePostingSchedule(ctx.supabase, pipelineId, {
						// A legacy fallback is copied in on the first save.
						timeSlots: keptTimes ?? current.time_slots,
						timezone: timezone ?? current.timezone,
						activeDays: activeDays ?? current.active_days,
					});
					return { rules };
				} catch (e) {
					if (e instanceof PostingScheduleError) throw new McpToolError(e.message, e.status);
					throw e;
				}
			}

			const next: PostingRules = {
				posts_per_day: nextPostsPerDay ?? current.posts_per_day,
				time_slots: keptTimes ?? current.time_slots,
				timezone: timezone ?? current.timezone,
				active_days: activeDays ?? current.active_days,
			};
			const { data, error } = await savePostingRules(ctx.supabase, {
				user_id: effectiveUserId,
				pipeline_id: null,
				posts_per_day: next.posts_per_day,
				time_slots: next.time_slots,
				timezone: next.timezone,
				active_days: next.active_days,
			});
			if (error || !data) throw new McpToolError(error?.message || "Could not save posting rules", 500);
			return {
				rules: {
					posts_per_day: data.posts_per_day,
					time_slots: data.time_slots,
					timezone: data.timezone,
					active_days: data.active_days,
				},
			};
		},
	},
	{
		name: "queue_auto_schedule",
		description:
			"PUBLISH WORKFLOW step 7 (final): Auto-schedule approved clips into the next open posting slots from schedule rules, then sync to GHL Social Planner. Call after queue_approve. Pass pipelineId to schedule one pipeline's clips; omit it for every approved clip on your account. Configure rules first via schedule_set_rules if no slots are available. Read action-editor://skills/publish-workflow.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				limit: { type: "number", description: "Max clips to schedule this run." },
				ids: { type: "array", items: { type: "string" }, description: "Schedule only these approved clips." },
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				scheduled: {
					type: "array",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							scheduled_for: { type: "string" },
							ghlSync: {
								type: "object",
								properties: {
									ok: { type: "boolean" },
									error: { type: "string" },
								},
								required: ["ok"],
							},
						},
						required: ["id", "scheduled_for"],
					},
				},
				count: { type: "number" },
				rules: RULES_SCHEMA,
				message: { type: "string" },
				warning: { type: "string" },
			},
			required: ["scheduled", "count"],
		},
		async handler(args, ctx) {
			const pipelineId = optString(args, "pipelineId") ?? null;
			const effectiveUserId = await resolveScheduleActor(ctx, pipelineId, "editor");

			const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 200);

			const rules = await loadRules(ctx, effectiveUserId, pipelineId);

			// Approved clips awaiting a slot, in the order the bar's "Waiting for a
			// time" list shows (queue_position, which dragging a row there sets;
			// oldest first among rows never moved).
			let approvedQuery = ctx.supabase
				.from("pipeline_queue")
				.select("id, selected_account_ids, scheduled_for, social_meta, trimmed_video_url")
				.eq("user_id", effectiveUserId)
				.eq("status", "approved")
				.order("queue_position", { ascending: true, nullsFirst: false })
				.order("created_at", { ascending: true })
				.limit(limit);
			if (pipelineId) approvedQuery = approvedQuery.eq("pipeline_id", pipelineId);
			// A caller that just approved some clips schedules those, not the oldest.
			const ids = Array.isArray(args.ids)
				? args.ids.filter((x): x is string => typeof x === "string" && !!x.trim())
				: [];
			if (ids.length) approvedQuery = approvedQuery.in("id", ids);
			const { data: approvedRows, error: approvedErr } = await approvedQuery;
			if (approvedErr) throw new McpToolError(approvedErr.message, 500);
			// A paused post waits until it is resumed (lib/pipeline/queue-pause.ts).
			const approved = (approvedRows ?? []).filter((r) => !queuePauseOf(r.social_meta));
			if (!approved?.length) {
				return { scheduled: [], count: 0, message: "No approved clips to schedule." };
			}

			// Times already taken by scheduled/posting items are excluded from slots.
			let takenQuery = ctx.supabase
				.from("pipeline_queue")
				.select("scheduled_for")
				.eq("user_id", effectiveUserId)
				.in("status", ["scheduled", "posting"])
				.not("scheduled_for", "is", null);
			if (pipelineId) takenQuery = takenQuery.eq("pipeline_id", pipelineId);
			const { data: takenRows } = await takenQuery;
			const taken = (takenRows ?? [])
				.map((r) => r.scheduled_for as string | null)
				.filter((s): s is string => !!s);
			// A posting time the owner skipped under Upcoming is not given out.
			if (pipelineId) {
				const { data: cfg } = await ctx.supabase
					.from("pipeline_configs")
					.select("generation_settings")
					.eq("id", pipelineId)
					.maybeSingle();
				const agentRaw = (cfg?.generation_settings as { agent?: { skipWakes?: unknown } } | null)?.agent;
				for (const skip of normalizeSkipWakes(agentRaw?.skipWakes)) {
					if (skip.kind === "post") taken.push(skip.at);
				}
			}

			// The same video does not go out twice at one time on one platform.
			const duplicateTimes = await loadDuplicateTimes(ctx.supabase, effectiveUserId, approved);
			if (!getNextAvailableSlots(rules, taken, 1).length) {
				throw new McpToolError(
					"No available posting slots found in the next 90 days for the current rules.",
					409,
				);
			}

			const { syncScheduleToGhl } = await import("@/lib/pipeline/ghl-sync");
			const scheduled: Array<{
				id: string;
				scheduled_for: string | null;
				ghlSync?: { ok: boolean; error?: string };
			}> = [];
			let noAccountCount = 0;

			const localTaken = [...taken];
			for (const clip of approved) {
				let placed = false;
				while (!placed) {
					const [slot] = slotsForClips(rules, localTaken, [clip.id as string], duplicateTimes);
					if (!slot) break;
					const scheduledFor = slot.toISOString();
					localTaken.push(scheduledFor);
					const { data: updated, error: updErr } = await ctx.supabase
						.from("pipeline_queue")
						.update({
							status: "scheduled",
							scheduled_for: scheduledFor,
							updated_at: new Date().toISOString(),
						})
						.eq("id", clip.id)
						.eq("user_id", effectiveUserId)
						// Auto post, or a person, may have placed it since it was read.
						.eq("status", "approved")
						.select("*")
						.maybeSingle();
					// Another post took that time first: try the next.
					if (updErr && (updErr as { code?: string }).code === "23505") continue;
					if (updErr || !updated) break;

					let ghlSync: { ok: boolean; error?: string } | undefined;
					let returnedFor: string | null = scheduledFor;
					if ((updated.selected_account_ids as string[] | null)?.length) {
						try {
							const res = await syncScheduleToGhl(updated);
							if (res.item) returnedFor = res.item.scheduled_for;
							ghlSync = res.error ? { ok: false, error: res.error } : { ok: true };
						} catch (e) {
							ghlSync = { ok: false, error: e instanceof Error ? e.message : String(e) };
						}
					} else {
						noAccountCount++;
					}
					scheduled.push({ id: clip.id, scheduled_for: returnedFor, ghlSync });
					placed = true;
				}
			}

			const warning =
				noAccountCount > 0
					? `${noAccountCount} of ${scheduled.length} scheduled clip(s) have no social account assigned and will NOT publish. Assign accounts via queue_approve (accountIds from social_accounts_list) before scheduling, or connect an account if the user has none.`
					: undefined;

			return {
				scheduled,
				count: scheduled.length,
				rules,
				...(warning ? { warning } : {}),
			};
		},
	},
	{
		name: "scheduled_call",
		description:
			"Calls kept to run later (sent with scheduledFor). op 'list' shows waiting and paused ones and what ran or failed in the last day; 'update' changes scheduledFor, replaces args (checked like a fresh call) and/or sets runOn (where that one call runs; each call lists its runOnChoices); 'pause' holds one (it keeps its time and is not run) and 'resume' lets it run again (pass scheduledFor if its time passed); 'cancel' drops one; 'run_now' makes it immediately. Only a call that has not started can change.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				op: { type: "string", enum: ["list", "update", "pause", "resume", "cancel", "run_now"] },
				scheduledId: { type: "string", description: "From the scheduled answer or op list. Not for list." },
				scheduledFor: { type: "string", description: "update or resume: new ISO 8601 time with offset." },
				args: { type: "object", description: "update: the tool's full new arguments (they replace the stored ones)." },
				runOn: {
					type: "string",
					enum: ["auto", "tab", "cloud", "machine"],
					description:
						"update: where this call runs. auto = the account's settings at that time; tab = a tab of the user's (one must be open then); cloud = a cloud machine; machine = the user's own GPU machine (it must be on then).",
				},
			},
			required: ["op"],
		},
		async handler(args, ctx) {
			const op = optString(args, "op") ?? "list";
			const id = optString(args, "scheduledId");
			try {
				if (op === "list") {
					const calls = await listScheduledCalls(ctx.supabase, ctx.userId, { includeRecent: true });
					return { calls: calls.map(({ fields: _fields, ...c }) => c) };
				}
				if (!id) throw new McpToolError("scheduledId is required for this op.");
				if (op === "update") {
					if (args.scheduledFor === undefined && args.args === undefined && args.runOn === undefined) {
						throw new McpToolError("Pass scheduledFor, args and/or runOn to change.");
					}
					const { fields: _fields, ...call } = await updateScheduledCall(ctx.supabase, ctx.userId, id, {
						scheduledFor: args.scheduledFor,
						args: args.args,
						runOn: args.runOn,
					});
					return { ok: true, call };
				}
				if (op === "pause" || op === "resume") {
					const { fields: _fields, ...call } = await updateScheduledCall(ctx.supabase, ctx.userId, id, {
						paused: op === "pause",
						...(op === "resume" && args.scheduledFor !== undefined ? { scheduledFor: args.scheduledFor } : {}),
					});
					return { ok: true, call };
				}
				if (op === "cancel") {
					await cancelScheduledCall(ctx.supabase, ctx.userId, id);
					return { ok: true, cancelled: id };
				}
				if (op === "run_now") {
					// A HighLevel workflow step's signed stamps go on to the saved call, so it runs on the
					// agency's backend (integrations/highlevel-workflows/actions.ts). Forged ones count for nothing there.
					const stamps: Record<string, unknown> = {};
					for (const key of ["__workflowKey", "__workflowMachine", "__workflowSave"]) if (args[key] !== undefined) stamps[key] = args[key];
					// Without a key, that backend's own models write it (lib/fleet/own-machine-language.ts).
					if (stamps.__workflowMachine !== undefined && args[OWN_MACHINE_LANGUAGE_ARG] === true) stamps[OWN_MACHINE_LANGUAGE_ARG] = true;
					const ran = await runScheduledCallNow(ctx.supabase, ctx.userId, id, undefined, Object.keys(stamps).length ? stamps : undefined);
					return {
						ok: ran.status !== "error",
						...ran,
						...(ran.jobId
							? { nextStep: { tool: "mcp_job_status", args: { jobId: ran.jobId, waitMs: 55000 }, why: "Poll the started job." } }
							: {}),
					};
				}
				throw new McpToolError(`Unknown op ${op}; use list, update, pause, resume, cancel or run_now.`);
			} catch (e) {
				if (e instanceof ScheduleCallError) throw new McpToolError(e.message, e.status);
				throw e;
			}
		},
	},
];
