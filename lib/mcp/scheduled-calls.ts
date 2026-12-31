/**
 * Run later: a tool call kept with a time and made then.
 *
 * A call sent with `scheduledFor` is checked as if it ran now (the tool exists,
 * the arguments pass, the account's catalog allows it), then stored in
 * `scheduled_tool_calls` instead of run. Once its time has come the upkeep pass
 * (lib/fleet/upkeep.ts, run on traffic) makes the same call the app makes
 * (invokeToolForUser), so where it runs and whether the account has the
 * credits are decided then, not frozen at the moment it was scheduled. A
 * browser tool's call returns once a tab or box claims the job; the started
 * job's id is kept on the row and the job shows in the bar like any other.
 *
 * Only tools that do not need an open editor session can wait: a scheduled
 * call has no session to land in.
 */

import type { SupabaseService } from "./types";
import { withoutWorkflowStamps } from "./workflow-args";

/** Tools a caller may send with `scheduledFor`. */
export const SCHEDULABLE_TOOLS: ReadonlySet<string> = new Set([
	"editor_generate_image",
	"editor_compose_image",
	"editor_animate_scene",
	"editor_upscale_video",
	"editor_generate_mesh",
	"editor_generate_product_mesh",
	"pipeline_generate_ai_content",
	"ai_content_generate_scenes",
	"ai_content_compose_still",
	"clip_generate_ideas",
	"pipeline_plan_from_sources",
	"generate_social_meta",
	"template_render_video",
	"template_render_image",
	"template_render_gif",
	"template_render_audio",
	"generate_videos_from_clips",
	"generate_run",
	"narrate",
	"talking_scene",
]);

export const SCHEDULED_FOR_ARG = "scheduledFor";

/** How the argument is described in tools/list. */
export const SCHEDULED_FOR_SCHEMA = {
	type: "string",
	description:
		"Run later: an ISO 8601 time with offset (e.g. 2026-12-01T15:00:00-05:00), at least a minute and at most 60 days ahead. The call is checked now, kept, and made at that time; the answer is { status: 'scheduled', scheduledId }. List, change or cancel it with scheduled_call.",
} as const;

const MIN_LEAD_MS = 60_000;
const MAX_LEAD_MS = 60 * 24 * 60 * 60_000;
/** A row left "running" this long was cut off mid-start (the function ended). */
export const STUCK_RUNNING_MS = 10 * 60_000;
/**
 * A call this late is marked missed, not made. Upkeep runs on traffic, so after
 * a quiet spell old calls would otherwise all start at once and spend credits.
 */
export const MISSED_AFTER_MS = 24 * 60 * 60_000;

/** `paused` waits like `scheduled` but the sweep passes over it until it is resumed. */
export type ScheduledCallStatus = "scheduled" | "paused" | "running" | "started" | "done" | "error" | "cancelled";

export interface ScheduledCallRow {
	id: string;
	user_id: string;
	tool: string;
	args: Record<string, unknown>;
	scheduled_for: string;
	status: ScheduledCallStatus;
	pipeline_id: string | null;
	job_id: string | null;
	result: unknown;
	error: string | null;
	created_at: string;
	updated_at: string;
	started_at: string | null;
}

export class ScheduleCallError extends Error {
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = "ScheduleCallError";
		this.status = status;
	}
}

/** The time a caller asked for, or an error that says what is wrong with it. */
export function parseScheduledFor(value: unknown, now = new Date()): Date {
	if (typeof value !== "string" || !value.trim()) {
		throw new ScheduleCallError("scheduledFor must be an ISO 8601 time, e.g. 2026-12-01T15:00:00-05:00.");
	}
	const raw = value.trim();
	// A time with no offset would be read in the server's zone, which is not the caller's.
	if (/T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(raw)) {
		throw new ScheduleCallError("scheduledFor needs a timezone offset or Z, e.g. 2026-12-01T15:00:00-05:00.");
	}
	const at = new Date(raw);
	if (Number.isNaN(at.getTime())) {
		throw new ScheduleCallError(`scheduledFor "${raw}" is not a time. Use ISO 8601, e.g. 2026-12-01T15:00:00-05:00.`);
	}
	const lead = at.getTime() - now.getTime();
	if (lead < MIN_LEAD_MS) {
		throw new ScheduleCallError("scheduledFor is less than a minute away. Leave it out to run now.");
	}
	if (lead > MAX_LEAD_MS) throw new ScheduleCallError("scheduledFor is more than 60 days away.");
	return at;
}

/**
 * Split `scheduledFor` off a call's arguments. A tool that declares its own
 * `scheduledFor` (queue_schedule: when to post) keeps it: that is its argument,
 * not Run later.
 */
export function takeScheduledFor(
	args: Record<string, unknown>,
	toolSchema?: { properties?: Record<string, unknown> },
): {
	scheduledFor: unknown;
	rest: Record<string, unknown>;
} {
	if (!(SCHEDULED_FOR_ARG in args)) return { scheduledFor: undefined, rest: args };
	if (toolSchema?.properties && SCHEDULED_FOR_ARG in toolSchema.properties) return { scheduledFor: undefined, rest: args };
	const { [SCHEDULED_FOR_ARG]: scheduledFor, ...rest } = args;
	return { scheduledFor, rest };
}

/** The pipeline a call works for, when its arguments name one. */
export function pipelineIdOfArgs(args: Record<string, unknown>): string | null {
	const v = args.pipelineId ?? args.pipeline_id;
	return typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null;
}

export interface ScheduledAnswer {
	status: "scheduled";
	scheduledId: string;
	tool: string;
	scheduledFor: string;
	note: string;
	nextStep: { tool: string; args: Record<string, unknown>; why: string };
}

export async function scheduleToolCall(
	supabase: SupabaseService,
	opts: { userId: string; tool: string; args: Record<string, unknown>; at: Date },
): Promise<ScheduledAnswer> {
	if (!SCHEDULABLE_TOOLS.has(opts.tool)) {
		throw new ScheduleCallError(`${opts.tool} cannot be scheduled; call it without scheduledFor.`);
	}
	const { data, error } = await supabase
		.from("scheduled_tool_calls")
		.insert({
			user_id: opts.userId,
			tool: opts.tool,
			// A HighLevel workflow's stamps are never kept: a step that runs the saved call brings its own (runScheduledCall).
			args: withoutWorkflowStamps(opts.args),
			scheduled_for: opts.at.toISOString(),
			status: "scheduled",
			pipeline_id: pipelineIdOfArgs(opts.args),
		})
		.select("id, scheduled_for")
		.single();
	if (error || !data) throw new ScheduleCallError(error?.message ?? "Could not schedule the call", 500);
	return {
		status: "scheduled",
		scheduledId: data.id as string,
		tool: opts.tool,
		scheduledFor: data.scheduled_for as string,
		note: "Scheduled. It starts at that time or soon after (later if the site is quiet; more than a day late it is marked missed and not run), where work runs then; credits are checked when it runs. It shows under Upcoming in the bottom bar.",
		nextStep: {
			tool: "scheduled_call",
			args: { op: "list" },
			why: "List, change or cancel scheduled calls.",
		},
	};
}

export type ScheduledRunner = (
	userId: string,
	tool: string,
	args: Record<string, unknown>,
) => Promise<{ status: number; body: Record<string, unknown> }>;

/** What a finished invoke means for the row. */
export function outcomeOfInvoke(outcome: { status: number; body: Record<string, unknown> }): {
	status: "started" | "done" | "error";
	jobId: string | null;
	result: unknown;
	error: string | null;
} {
	if (outcome.status !== 200) {
		const upgrade = outcome.body.upgrade as { message?: unknown } | undefined;
		const message =
			(typeof outcome.body.error === "string" && outcome.body.error) ||
			(typeof upgrade?.message === "string" && upgrade.message) ||
			(outcome.status === 402 ? "Your plan or credits did not cover this when it ran." : `Failed (${outcome.status}).`);
		return { status: "error", jobId: null, result: null, error: message };
	}
	const result = outcome.body.result as Record<string, unknown> | null | undefined;
	if (result && typeof result === "object") {
		if (result.ok === false || result.status === "error") {
			const message = typeof result.error === "string" ? result.error : "The tool reported a failure.";
			return { status: "error", jobId: null, result: compactResult(result), error: message };
		}
		if (result.status === "running" && typeof result.jobId === "string") {
			return { status: "started", jobId: result.jobId, result: compactResult(result), error: null };
		}
		const jobId = typeof result.jobId === "string" ? result.jobId : null;
		return { status: jobId ? "started" : "done", jobId, result: compactResult(result), error: null };
	}
	return { status: "done", jobId: null, result: result ?? null, error: null };
}

/** Keep a stored result small: the job row holds the full one. */
function compactResult(result: Record<string, unknown>): unknown {
	const text = JSON.stringify(result);
	if (text.length <= 4000) return result;
	const keep: Record<string, unknown> = {};
	for (const key of ["status", "jobId", "note", "url", "fileUrl", "templateId", "mediaId"]) {
		if (key in result) keep[key] = result[key];
	}
	return { ...keep, truncated: true };
}

/** Claim one row; false when another sweep took it or it was changed. Run now also claims a paused one. */
async function claim(supabase: SupabaseService, id: string, now: Date, includePaused: boolean): Promise<boolean> {
	const { data } = await supabase
		.from("scheduled_tool_calls")
		.update({ status: "running", started_at: now.toISOString(), updated_at: now.toISOString() })
		.eq("id", id)
		.in("status", includePaused ? ["scheduled", "paused"] : ["scheduled"])
		.select("id");
	return (data?.length ?? 0) > 0;
}

export async function runScheduledCall(
	supabase: SupabaseService,
	row: Pick<ScheduledCallRow, "id" | "user_id" | "tool" | "args">,
	run: ScheduledRunner,
	now = new Date(),
	/** extraArgs: added to this run only, never stored (a HighLevel workflow step's signed stamps). One found in the row counts for nothing. */
	opts: { includePaused?: boolean; extraArgs?: Record<string, unknown> } = {},
): Promise<{ id: string; status: string; error?: string | null }> {
	if (!(await claim(supabase, row.id, now, opts.includePaused === true))) return { id: row.id, status: "skipped" };
	let outcome: ReturnType<typeof outcomeOfInvoke>;
	try {
		outcome = outcomeOfInvoke(await run(row.user_id, row.tool, { ...withoutWorkflowStamps(row.args ?? {}), ...(opts.extraArgs ?? {}) }));
	} catch (e) {
		outcome = { status: "error", jobId: null, result: null, error: e instanceof Error ? e.message : String(e) };
	}
	await supabase
		.from("scheduled_tool_calls")
		.update({
			status: outcome.status,
			job_id: outcome.jobId,
			result: outcome.result,
			error: outcome.error,
			updated_at: new Date().toISOString(),
		})
		.eq("id", row.id);
	return { id: row.id, status: outcome.status, error: outcome.error };
}

/** Make every call whose time has come; mark ones cut off mid-start and ones a day late. */
export async function runDueScheduledCalls(
	supabase: SupabaseService,
	run: ScheduledRunner,
	now = new Date(),
	limit = 20,
): Promise<{ due: number; results: Array<{ id: string; status: string; error?: string | null }> }> {
	await supabase
		.from("scheduled_tool_calls")
		.update({
			status: "error",
			error: "It stopped while starting. Schedule it again or run it now.",
			updated_at: now.toISOString(),
		})
		.eq("status", "running")
		.lt("started_at", new Date(now.getTime() - STUCK_RUNNING_MS).toISOString());

	await supabase
		.from("scheduled_tool_calls")
		.update({
			status: "error",
			error: "Missed: it could not start within a day of its time. Schedule it again.",
			updated_at: now.toISOString(),
		})
		.eq("status", "scheduled")
		.lt("scheduled_for", new Date(now.getTime() - MISSED_AFTER_MS).toISOString());

	const { data, error } = await supabase
		.from("scheduled_tool_calls")
		.select("id, user_id, tool, args")
		.eq("status", "scheduled")
		.lte("scheduled_for", now.toISOString())
		.order("scheduled_for", { ascending: true })
		.limit(limit);
	if (error) throw new Error(error.message);
	const rows = (data ?? []) as Array<Pick<ScheduledCallRow, "id" | "user_id" | "tool" | "args">>;
	const results = await Promise.all(rows.map((row) => runScheduledCall(supabase, row, run, now)));
	return { due: rows.length, results };
}
