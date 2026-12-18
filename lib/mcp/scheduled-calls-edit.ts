/**
 * List, change, cancel and run now for scheduled tool calls, shared by
 * /api/scheduled-calls and the scheduled_call MCP tool. Kept apart from
 * lib/mcp/scheduled-calls.ts because it reaches the registry, which imports that
 * module for tools/list. The registry (and invoke-core, which imports it) load
 * lazily: the registry imports tools/schedule.ts, which imports this module.
 */

import { jobToolLabel } from "./job-labels";
import {
	parseScheduledFor,
	pipelineIdOfArgs,
	runScheduledCall,
	ScheduleCallError,
	type ScheduledCallRow,
	type ScheduledRunner,
} from "./scheduled-calls";
import {
	RunOnError,
	routedArgs,
	runOnChoicesFor,
	runOnOf,
	type ScheduledRunOn,
	withRunOn,
} from "./scheduled-run-on";
import type { ToolDef, SupabaseService } from "./types";
import { validateToolArgs } from "./validate-args";

type GetTool = (name: string) => ToolDef | undefined;

async function loadGetTool(): Promise<GetTool> {
	return (await import("./registry")).getTool;
}

const runnerWith =
	(opts: { claimTimeoutMs?: number }): ScheduledRunner =>
	async (userId, tool, args) => {
		const { invokeToolForUser } = await import("./invoke-core");
		// Where this call was set to run, as the stamps the router reads (scheduled-run-on.ts).
		return invokeToolForUser(userId, { tool, args: routedArgs(tool, args) }, { handoff: true, ...opts });
	};

export const runScheduledViaInvoke = runnerWith({});

/**
 * For the upkeep pass, whose work is cut off at 30 s on AI Studio: wait less for
 * a tab or box to claim the job, so the row is written in time. An unclaimed job
 * stays queued and its id is kept all the same.
 */
export const runScheduledInUpkeep = runnerWith({ claimTimeoutMs: 8_000 });

export interface ScheduledCallView {
	id: string;
	tool: string;
	label: string;
	args: Record<string, unknown>;
	scheduledFor: string;
	status: ScheduledCallRow["status"];
	pipelineId: string | null;
	jobId: string | null;
	error: string | null;
	/** Where it was set to run; "auto" is where work runs at that time. */
	runOn: ScheduledRunOn;
	/** The places this tool can be set to run, "auto" first; empty when it has one place only. */
	runOnChoices: ScheduledRunOn[];
	/** The tool's simple fields (string, number, boolean, enum), for the edit form. */
	fields: ScheduledCallField[];
}

export interface ScheduledCallField {
	key: string;
	/**
	 * `text` is a long string (a prompt), `list` an array of strings or numbers
	 * (one per line in the form), `json` any other array or object.
	 */
	type: "string" | "text" | "number" | "boolean" | "list" | "json";
	/** For `list`: what each line is. */
	itemType?: "string" | "number";
	enum?: string[];
	description?: string;
	required: boolean;
}

/** String fields that hold prose, shown as a text area. */
const LONG_TEXT_KEY = /prompt|script|text|notes?|description|instructions|caption|brief|question/i;

/**
 * The fields the bar's Details form can edit without knowing the tool: every
 * top-level argument. Scalars and enums get their own control, a list of
 * strings or numbers is typed one per line, and anything else (a list of
 * scenes, a settings object) is edited as JSON. The tool's own checks run on
 * save either way.
 */
export function editableFields(tool: string, getTool: GetTool): ScheduledCallField[] {
	const def = getTool(tool);
	const props = (def?.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
	const required = new Set(def?.inputSchema.required ?? []);
	const out: ScheduledCallField[] = [];
	for (const [key, node] of Object.entries(props)) {
		if (key === "scheduledFor") continue;
		const type = Array.isArray(node?.type) ? node.type.find((t) => t !== "null") : node?.type;
		const common = {
			key,
			...(typeof node?.description === "string" ? { description: node.description.slice(0, 200) } : {}),
			required: required.has(key),
		};
		if (type === "string" || type === "number" || type === "integer" || type === "boolean") {
			const enumValues = Array.isArray(node.enum) ? node.enum.filter((v): v is string => typeof v === "string") : undefined;
			const longText = type === "string" && !enumValues?.length && LONG_TEXT_KEY.test(key);
			out.push({
				...common,
				type: type === "integer" ? "number" : longText ? "text" : type,
				...(enumValues?.length ? { enum: enumValues } : {}),
			});
			continue;
		}
		if (type === "array") {
			const items = (node.items ?? {}) as Record<string, unknown>;
			if (items.type === "string" || items.type === "number" || items.type === "integer") {
				out.push({ ...common, type: "list", itemType: items.type === "string" ? "string" : "number" });
			} else {
				out.push({ ...common, type: "json" });
			}
			continue;
		}
		// An object, or a field with no declared type: JSON keeps it editable.
		out.push({ ...common, type: "json" });
	}
	return out;
}

export function viewOf(row: ScheduledCallRow, getTool: GetTool): ScheduledCallView {
	return {
		id: row.id,
		tool: row.tool,
		label: jobToolLabel(row.tool),
		args: row.args ?? {},
		scheduledFor: row.scheduled_for,
		status: row.status,
		pipelineId: row.pipeline_id,
		jobId: row.job_id,
		error: row.error,
		runOn: runOnOf(row.tool, row.args),
		runOnChoices: runOnChoicesFor(row.tool),
		fields: editableFields(row.tool, getTool),
	};
}

const COLUMNS =
	"id, user_id, tool, args, scheduled_for, status, pipeline_id, job_id, result, error, created_at, updated_at, started_at";

export async function listScheduledCalls(
	supabase: SupabaseService,
	userId: string,
	opts: { until?: Date; includeRecent?: boolean } = {},
): Promise<ScheduledCallView[]> {
	let q = supabase.from("scheduled_tool_calls").select(COLUMNS).eq("user_id", userId);
	if (opts.includeRecent) {
		// Waiting ones, plus what ran or failed in the last day so a failure is seen.
		q = q.or(`status.in.(scheduled,paused,running),updated_at.gte.${new Date(Date.now() - 86_400_000).toISOString()}`);
	} else {
		q = q.in("status", ["scheduled", "paused", "running"]);
	}
	if (opts.until) q = q.lte("scheduled_for", opts.until.toISOString());
	const { data, error } = await q.order("scheduled_for", { ascending: true }).limit(200);
	if (error) throw new ScheduleCallError(error.message, 500);
	const getTool = await loadGetTool();
	return ((data ?? []) as ScheduledCallRow[]).map((row) => viewOf(row, getTool));
}

async function ownRow(supabase: SupabaseService, userId: string, id: string): Promise<ScheduledCallRow> {
	const { data, error } = await supabase
		.from("scheduled_tool_calls")
		.select(COLUMNS)
		.eq("id", id)
		.eq("user_id", userId)
		.maybeSingle();
	if (error) throw new ScheduleCallError(error.message, 500);
	if (!data) throw new ScheduleCallError("No scheduled call with that id.", 404);
	return data as ScheduledCallRow;
}

/** Statuses a call can still be changed in. */
const WAITING: ScheduledCallRow["status"][] = ["scheduled", "paused"];

function stillWaiting(row: ScheduledCallRow): void {
	if (!WAITING.includes(row.status)) {
		throw new ScheduleCallError(
			row.status === "cancelled" ? "It was cancelled." : "It has already started, so it can no longer be changed.",
			409,
		);
	}
}

/**
 * Change the time and/or arguments (`args` replaces the stored ones after the
 * tool's checks), and pause or resume it. A paused call keeps its time; one
 * whose time passed while it was paused needs a new time to resume, so that
 * resuming never starts work the person did not just ask for. `runOn` sets
 * where this one call runs (scheduled-run-on.ts); "auto" hands it back to the
 * account's settings.
 */
export async function updateScheduledCall(
	supabase: SupabaseService,
	userId: string,
	id: string,
	patch: { scheduledFor?: unknown; args?: unknown; paused?: unknown; runOn?: unknown },
): Promise<ScheduledCallView> {
	const row = await ownRow(supabase, userId, id);
	stillWaiting(row);
	const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (patch.scheduledFor !== undefined) update.scheduled_for = parseScheduledFor(patch.scheduledFor).toISOString();
	if (patch.paused === true) update.status = "paused";
	if (patch.paused === false && row.status === "paused") {
		const at = Date.parse((update.scheduled_for as string | undefined) ?? row.scheduled_for);
		if (!(at > Date.now())) {
			throw new ScheduleCallError("Its time passed while it was paused. Pick a new time, or run it now.", 409);
		}
		update.status = "scheduled";
	}
	if (patch.args !== undefined) {
		if (!patch.args || typeof patch.args !== "object" || Array.isArray(patch.args)) {
			throw new ScheduleCallError("args must be an object.");
		}
		const tool = (await loadGetTool())(row.tool);
		if (!tool) throw new ScheduleCallError(`${row.tool} no longer exists.`, 410);
		const raw = patch.args as Record<string, unknown>;
		const internal = Object.fromEntries(Object.entries(row.args ?? {}).filter(([k]) => k.startsWith("__")));
		const declared = Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith("__") && k !== "scheduledFor"));
		const checked = validateToolArgs(tool, declared);
		if (!checked.ok) throw new ScheduleCallError(`Invalid arguments for ${row.tool}: ${checked.problems.join("; ")}.`);
		update.args = { ...checked.args, ...internal };
		update.pipeline_id = pipelineIdOfArgs(checked.args);
	}
	if (patch.runOn !== undefined) {
		try {
			update.args = withRunOn(row.tool, (update.args as Record<string, unknown> | undefined) ?? row.args ?? {}, patch.runOn);
		} catch (e) {
			if (e instanceof RunOnError) throw new ScheduleCallError(e.message);
			throw e;
		}
	}
	const { data, error } = await supabase
		.from("scheduled_tool_calls")
		.update(update)
		.eq("id", id)
		.eq("user_id", userId)
		.eq("status", row.status)
		.select(COLUMNS)
		.maybeSingle();
	if (error) throw new ScheduleCallError(error.message, 500);
	if (!data) throw new ScheduleCallError("It has already started, so it can no longer be changed.", 409);
	return viewOf(data as ScheduledCallRow, await loadGetTool());
}

export async function cancelScheduledCall(supabase: SupabaseService, userId: string, id: string): Promise<void> {
	const row = await ownRow(supabase, userId, id);
	stillWaiting(row);
	const { data } = await supabase
		.from("scheduled_tool_calls")
		.update({ status: "cancelled", updated_at: new Date().toISOString() })
		.eq("id", id)
		.eq("user_id", userId)
		.in("status", WAITING)
		.select("id");
	if (!data?.length) throw new ScheduleCallError("It has already started, so it can no longer be changed.", 409);
}

/** Make the call now instead of at its time. */
export async function runScheduledCallNow(
	supabase: SupabaseService,
	userId: string,
	id: string,
	run: ScheduledRunner = runScheduledViaInvoke,
	extraArgs?: Record<string, unknown>,
): Promise<{ status: string; jobId: string | null; error: string | null }> {
	const row = await ownRow(supabase, userId, id);
	stillWaiting(row);
	const done = await runScheduledCall(supabase, row, run, new Date(), { includePaused: true, extraArgs });
	if (done.status === "skipped") throw new ScheduleCallError("It has already started.", 409);
	const after = await ownRow(supabase, userId, id);
	return { status: after.status, jobId: after.job_id, error: after.error };
}
