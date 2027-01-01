/**
 * What paid workflow runs keep: the agency's switch and monthly cap (ghl_workflow_paid), and one row
 * for each run (paid_runs, which runs sold in other ways share: lib/site/paid-runs.ts). Server only. The
 * rules are in paid.ts; what becomes of a row once its run ended is in settle.ts.
 *
 * A read or a write that failed throws, or says so: the caller must not guess, since a wrong guess
 * charges somebody, or runs for nothing. A database without these tables counts as paid runs not
 * being offered.
 */

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { OwnKeyRequest } from "@/lib/llm/own-keys/uses";
import { olderDatabase } from "@/lib/site/paid-runs";
import { HIGHLEVEL_WAY } from "@/lib/site/paid-ways";
import type { MinutePrice } from "@/lib/site/workflow-paid";
import { RUN_ACTION } from "@/lib/site/workflow-price-table";
import { type ActionCall, text } from "./logic";
import { PAID_AI_LIMITS, PAID_LIMITS, type PaidParts, type PaidRefusal } from "./paid";

// ── The agency's rule ───────────────────────────────────────────────────────

export interface PaidRule {
	/** Whether a step at this location may choose a paid run. */
	on: boolean;
	/** The agency's switch, for each of its locations that has none of its own. */
	agencyOn: boolean;
	/** This location's own switch; null when it follows the agency's. */
	here: boolean | null;
	/** The most all of the agency's locations together may spend in a calendar month (UTC). */
	capMicros: number | null;
}

/** The rule at a location; null when the database is older than paid runs. Throws when it cannot be read. */
export async function loadPaidRule(supabase: SupabaseClient, companyId: string, locationId: string): Promise<PaidRule | null> {
	const row = (id: string) => supabase.from("ghl_workflow_paid").select("allowed, cap_micros").eq("company_id", companyId).eq("location_id", id).maybeSingle();
	const [agency, here] = await Promise.all([row(""), row(locationId)]);
	const error = agency.error ?? here.error;
	if (error && olderDatabase(error)) return null;
	if (error) throw new Error(`paid runs: ${error.message}`);
	const all = agency.data as { allowed: boolean; cap_micros: number | string | null } | null;
	const own = (here.data as { allowed: boolean } | null)?.allowed ?? null;
	const capMicros = all?.cap_micros ? Number(all.cap_micros) : null;
	return { on: capMicros !== null && (own ?? all?.allowed ?? false), agencyOn: capMicros !== null && !!all?.allowed, here: own, capMicros };
}

/**
 * Whom a paid step runs as at a location without an account, because nobody has opened the app there yet: the agency
 * admin who saved the setting that turned paid runs on for it. A paid run needs no sign-up, only its payment. Null when
 * paid runs are off there, or that account is gone or no longer linked to the agency. Throws when it cannot be read.
 */
export async function paidRunsAccount(supabase: SupabaseClient, companyId: string, locationId: string): Promise<string | null> {
	const { data, error } = await supabase.from("ghl_workflow_paid").select("location_id, allowed, set_by").eq("company_id", companyId).in("location_id", ["", locationId]);
	if (error && olderDatabase(error)) return null;
	if (error) throw new Error(`paid runs: ${error.message}`);
	// The location's own switch counts before the agency's.
	const rows = ((data ?? []) as Array<{ location_id: string; allowed: boolean; set_by: string | null }>).sort((a, b) => b.location_id.length - a.location_id.length);
	const admins = rows[0]?.allowed ? rows.flatMap((r) => r.set_by ?? []) : [];
	if (admins.length === 0) return null;
	const { data: agency, error: noAgency } = await supabase.from("ghl_connections").select("id").eq("company_id", companyId).maybeSingle();
	if (noAgency) throw new Error(`paid runs: ${noAgency.message}`);
	if (!agency) return null;
	const { data: links, error: noLinks } = await supabase.from("ghl_connection_users").select("user_id").eq("connection_id", agency.id).in("user_id", admins);
	if (noLinks) throw new Error(`paid runs: ${noLinks.message}`);
	const linked = new Set((links ?? []).map((l) => l.user_id));
	return admins.find((id) => linked.has(id)) ?? null;
}

/** What an agency's admin is told who would have paid runs on without a monthly limit. */
export const PAID_NEEDS_CAP = "Enter the most paid runs may cost in a month, in dollars.";

/**
 * Keep the agency's switch or cap (no locationId), or one location's own switch: only what is in `change`,
 * so that two admins who save at the same time do not undo each other. `allowed` null takes a location's
 * switch away, so it follows the agency again; `capMicros` null takes the agency's cap away. An error
 * message, or null.
 */
export async function savePaidRule(
	supabase: SupabaseClient,
	companyId: string,
	locationId: string | null,
	change: { allowed?: boolean | null; capMicros?: number | null },
	setBy: string | null,
): Promise<string | null> {
	if (change.allowed === null) {
		if (!locationId) return "Choose on or off.";
		const { error } = await supabase.from("ghl_workflow_paid").delete().eq("company_id", companyId).eq("location_id", locationId);
		return error ? error.message : null;
	}
	const values = {
		...(change.allowed === undefined ? {} : { allowed: change.allowed }),
		...(change.capMicros === undefined ? {} : { cap_micros: change.capMicros }),
		set_by: setBy,
		updated_at: new Date().toISOString(),
	};
	const update = () => supabase.from("ghl_workflow_paid").update(values).eq("company_id", companyId).eq("location_id", locationId ?? "").select("location_id");
	const there = await update();
	let error = there.error;
	if (!error && !there.data?.length) {
		({ error } = await supabase.from("ghl_workflow_paid").insert({ company_id: companyId, location_id: locationId ?? "", allowed: false, ...values }));
		// Another admin saved the first one in the meantime.
		if (error?.code === "23505") ({ error } = await update());
	}
	// The table keeps no agency's "on" without a cap: another admin may have changed the other half a moment ago.
	if (error?.code === "23514") return PAID_NEEDS_CAP;
	return error ? error.message : null;
}

/**
 * The app was uninstalled for a whole agency: paid runs are off for it, and stay off when it comes back,
 * until an admin turns them on. A location that was turned off on its own stays off then too.
 */
export async function endPaidRule(supabase: SupabaseClient, companyId: string): Promise<void> {
	const { error } = await supabase
		.from("ghl_workflow_paid")
		.update({ allowed: false, updated_at: new Date().toISOString() })
		.eq("company_id", companyId)
		.eq("location_id", "");
	if (error && olderDatabase(error)) return;
	const { error: rowsError } = await supabase.from("ghl_workflow_paid").delete().eq("company_id", companyId).neq("location_id", "").eq("allowed", true);
	const failed = error ?? rowsError;
	if (failed) throw new Error(failed.message);
}

/** An agency's calendar month (UTC), as the database counts it. */
export interface PaidMonth {
	/** What its paid steps come to, and what of all of them has not gone through. */
	spentMicros: number;
	owedMicros: number;
	/** Its workflow runs that were charged for themselves (run-fee.ts), and what those come to. */
	runs: number;
	runsMicros: number;
}

/** Throws when it cannot be read. */
export async function paidMonth(supabase: SupabaseClient, companyId: string): Promise<PaidMonth> {
	const { data, error } = await supabase.rpc("workflow_paid_month", { p_company: companyId });
	const row = (Array.isArray(data) ? data[0] : null) as Partial<Record<"spent_micros" | "owed_micros" | "runs" | "runs_micros", number | string>> | null;
	if (error || !row) throw new Error(`paid runs this month: ${error?.message ?? "no answer"}`);
	// An older database does not count the runs themselves, and has none.
	return { spentMicros: Number(row.spent_micros), owedMicros: Number(row.owed_micros), runs: Number(row.runs ?? 0), runsMicros: Number(row.runs_micros ?? 0) };
}

// ── One run ─────────────────────────────────────────────────────────────────

/** The row of a workflow step's run, as settle.ts reads it. That of a workflow run itself (RUN_ACTION, run-fee.ts) has neither a machine nor an AI. */
export interface PaidCharge {
	id: string;
	company_id: string;
	location_id: string;
	user_id: string | null;
	action: string;
	machine: boolean;
	ai: boolean;
	job_id: string | null;
	/** What one unit costs. By the minute it is the most it can, until the run has ended. */
	unit_micros: number;
	units: number;
	/** By the minute of its machine's work: micros for each, and the least a run costs. Null: one price, however long it takes. */
	minute_micros: number | null;
	least_micros: number | null;
	/** How long the machine worked on it, once it has ended and when it is known. */
	seconds: number | null;
	status: "held" | "due" | "sending" | "charged" | "owed" | "released" | "refunded";
	ran: boolean;
	attempts: number;
	next_try_at: string | null;
	sent_at: string | null;
	meter_id: string | null;
	charge_id: string | null;
	error: string | null;
	created_at: string;
}

export const CHARGE_COLUMNS =
	"id, company_id, location_id, user_id, action, machine, ai, job_id, unit_micros, units, minute_micros, least_micros, seconds, status, ran, attempts, next_try_at, sent_at, meter_id, charge_id, error, created_at";

/** The same step of the same workflow run with the same input, as one key. Null when HighLevel did not say which run and step it is. */
export function callKeyOf(action: string, call: Pick<ActionCall, "extras" | "data">): string | null {
	const run = text(call.extras.statusId);
	const step = text(call.extras.stepId);
	if (!run || !step) return null;
	return createHash("sha256").update(JSON.stringify([run, step, action, call.data])).digest("hex");
}

export type HoldAnswer =
	| {
			granted: true;
			/** The run's row: a new one, or the one the same call made before. */
			id: string;
			/** The job of the same call's run: nothing new is to be started. */
			jobId: string | null;
			/** The same call made before put the price aside: the row is that one's to let go. */
			repeat: boolean;
	  }
	| { granted: false; why: PaidRefusal };

/** Put a run's price aside before it starts, or by the minute the most it can cost (hold_workflow_run). Throws when the answer cannot be read, twice. */
export async function holdCharge(
	supabase: SupabaseClient,
	run: {
		/** Made by the caller, and the same when it asks again: a hold whose answer was lost is found by it. */
		id: string;
		companyId: string;
		locationId: string;
		userId: string;
		action: string;
		parts: PaidParts;
		unitMicros: number;
		units: number;
		minute: MinutePrice | null;
		/** The account of ours whose machine runs it (lib/site/paid-accounts.ts); null when no machine of ours does. */
		machineOn: string | null;
		/** The one whose AI is to write it; null when none of ours does. */
		aiOn: string | null;
		meterId: string;
		callKey: string | null;
		/** The most this agency may have started and not paid. */
		unpaidMaxMicros: number;
	},
): Promise<HoldAnswer> {
	for (let tries = 1; ; tries++) {
		const { data, error } = await supabase.rpc("hold_workflow_run", {
			p_id: run.id,
			p_company: run.companyId,
			p_location: run.locationId,
			p_user: run.userId,
			p_action: run.action,
			p_machine: run.parts.machine,
			p_ai: run.parts.ai,
			p_unit_micros: run.unitMicros,
			p_units: run.units,
			p_minute: run.minute?.minute ?? null,
			p_least: run.minute?.least ?? null,
			p_machine_on: run.machineOn,
			p_ai_on: run.aiOn,
			p_meter: run.meterId,
			p_call_key: run.callKey,
			p_unpaid_max: run.unpaidMaxMicros,
			p_waiting_max: PAID_LIMITS.waiting,
			p_failed_max: PAID_LIMITS.failed,
		});
		if (error && olderDatabase(error)) return { granted: false, why: "notOffered" };
		const row = (Array.isArray(data) ? data[0] : null) as { granted: boolean; why: string; held: string | null; job: string | null } | null;
		if (!error && row?.granted === true && row.held) return { granted: true, id: row.held, jobId: row.job ?? null, repeat: row.why === "repeat" };
		if (!error && row?.granted === false && row.why !== "ended") return { granted: false, why: row.why as PaidRefusal };
		if (tries >= 2) throw new Error(`paid run not put aside: ${error?.message ?? row?.why ?? "no answer"}`);
	}
}

/** What one of this site's own accounts has to do (lib/site/paid-accounts.ts accountRef). */
export interface PaidAccountLoad {
	/** Runs that its machines have not finished. */
	open: number;
	/** Runs of this calendar month (UTC). */
	runs: number;
}

/** The same for every account that has any, by its name. Throws when it cannot be read. */
export async function paidAccountLoad(supabase: SupabaseClient): Promise<Map<string, PaidAccountLoad>> {
	const { data, error } = await supabase.rpc("paid_account_load");
	if (error) throw new Error(`the runs of each account were not read: ${error.message}`);
	const rows = (data ?? []) as Array<{ account: string; open: number | string; runs: number | string }>;
	return new Map(rows.map((r) => [r.account, { open: Number(r.open), runs: Number(r.runs) }]));
}

/** Note on a run's row which of this site's AI accounts writes it. The answer it gave counts for more: a note that cannot be written is left. */
export async function noteAiAccount(supabase: SupabaseClient, id: string, account: string): Promise<void> {
	const { error } = await supabase.from("paid_runs").update({ ai_on: account }).eq("id", id);
	if (error) console.warn("[highlevel-workflows] a paid run's AI account not noted:", error.message);
}

/** The job a held run waits for. False: the row is not held any more, or has another call's job. Throws when it cannot be written. */
export async function putChargeJob(supabase: SupabaseClient, id: string, jobId: string): Promise<boolean> {
	const { data, error } = await supabase
		.from("paid_runs")
		.update({ job_id: jobId, updated_at: new Date().toISOString() })
		.eq("id", id)
		.eq("status", "held")
		.is("job_id", null)
		.select("id");
	if (error) throw new Error(`paid run's job not written: ${error.message}`);
	if (data && data.length > 0) return true;
	// Asked again after a lost answer, the job may be there already.
	const row = await readCharge(supabase, id);
	return row?.status === "held" && row.job_id === jobId;
}

/** One run's row, or null when there is none that HighLevel charges. Throws when it cannot be read. */
export async function readCharge(supabase: SupabaseClient, id: string): Promise<PaidCharge | null> {
	const { data, error } = await supabase.from("paid_runs").select(CHARGE_COLUMNS).eq("id", id).eq("way", HIGHLEVEL_WAY).maybeSingle();
	if (error) throw new Error(`paid run not read: ${error.message}`);
	return (data as PaidCharge | null) ?? null;
}

/** What a step's row in the list of runs says of the run it names. */
export interface ChargeStep {
	status: string;
	error: string | null;
	result: { fields?: Record<string, unknown>; charge?: string } | null;
}

/** The first row that names this run and was written after `since`: what its step answered. `done`: only one that says so. Null when there is none. Throws when that cannot be read. */
export async function stepOfCharge(supabase: SupabaseClient, locationId: string, id: string, since: string, done = false): Promise<ChargeStep | null> {
	let q = supabase.from("ghl_workflow_runs").select("status, error, result").eq("location_id", locationId).eq("result->>charge", id).gte("created_at", since);
	if (done) q = q.eq("status", "done");
	const { data, error } = await q.order("created_at", { ascending: true }).limit(1).maybeSingle();
	if (error) throw new Error(`the step's record was not read: ${error.message}`);
	return (data as ChargeStep | null) ?? null;
}

/**
 * The run ended with something useful: it is to be charged now. `end`: how long the machine worked on it, and by the minute
 * what it costs, in place of the most it could. Null: the row was not held any more. Throws when it cannot be written.
 */
export async function finishCharge(supabase: SupabaseClient, id: string, now = Date.now(), end: { seconds?: number | null; unit_micros?: number } = {}): Promise<true | null> {
	const at = new Date(now).toISOString();
	const { data, error } = await supabase
		.from("paid_runs")
		.update({ ...end, status: "due", next_try_at: at, updated_at: at })
		.eq("id", id)
		.eq("status", "held")
		.select("id");
	if (error) throw new Error(`paid run not finished: ${error.message}`);
	return data && data.length > 0 ? true : null;
}

/**
 * Nothing is charged for the run. `ran`: one of our machines had started it; a run our AI wrote for counts
 * as one too. `job`: the caller's own, or null when it has none; a run that another call gave a job in the
 * meantime goes on. Null: the row was not held any more, or has such a job. Throws when it cannot be written.
 */
export async function releaseCharge(supabase: SupabaseClient, id: string, end: { ran: boolean; why: string; job?: string | null }): Promise<true | null> {
	const { data: row, error: readError } = await supabase.from("paid_runs").select("ai_output").eq("id", id).maybeSingle();
	if (readError) throw new Error(`paid run not read: ${readError.message}`);
	const wrote = Number((row as { ai_output?: number | string } | null)?.ai_output ?? 0) > 0;
	let q = supabase
		.from("paid_runs")
		.update({ status: "released", ran: end.ran || wrote, error: end.why.slice(0, 500), next_try_at: null, updated_at: new Date().toISOString() })
		.eq("id", id)
		.eq("status", "held");
	if (end.job !== undefined) q = end.job === null ? q.is("job_id", null) : q.or(`job_id.is.null,job_id.eq.${end.job}`);
	const { data, error } = await q.select("id");
	if (error) throw new Error(`paid run not let go: ${error.message}`);
	return data && data.length > 0 ? true : null;
}

/** A run's row as /admin lists it: one of any way (lib/site/paid-ways.ts). */
export type ListedRun = Omit<PaidCharge, "company_id" | "location_id"> & {
	way: string;
	/** HighLevel's runs only. */
	company_id: string | null;
	location_id: string | null;
	/** Who pays for a run of any other way. */
	payer: string | null;
	/** What its one payment holds for the run itself, beside the price of its units. */
	fee_micros: number | string;
};

/** The older runs /admin lists besides the newest: a database answers no more rows at once. */
const OPEN_LISTED = 1_000;

/**
 * For /admin: the newest runs, and the older ones that still wait for their job or their charge or, in the other
 * ways, for somebody to say whether they were paid. As many again of the charges for workflow runs themselves, which
 * would otherwise push the others out of the list. `acted`: one more that is listed whatever has become of it.
 * Null when the database is older than what paid runs need now.
 */
export async function listPaidRuns(supabase: SupabaseClient, acted: string | null = null, limit = 100): Promise<ListedRun[] | null> {
	const runs = () => supabase.from("paid_runs").select(`${CHARGE_COLUMNS}, way, payer, fee_micros`);
	const listed = (some: () => ReturnType<typeof runs>) => [
		some().order("created_at", { ascending: false }).limit(limit),
		// By name from the last: sending and owed, which the owner may have to act on, come before held and due.
		some().in("status", ["sending", "owed", "held", "due"]).order("status", { ascending: false }).order("created_at", { ascending: false }).limit(OPEN_LISTED),
	];
	const answers = await Promise.all([
		...listed(() => runs().neq("action", RUN_ACTION)),
		...listed(() => runs().eq("action", RUN_ACTION)),
		...(acted ? [runs().eq("id", acted)] : []),
	]);
	const error = answers.find((a) => a.error)?.error;
	if (error && olderDatabase(error)) return null;
	if (error) throw new Error(`paid runs: ${error.message}`);
	const rows = new Map(answers.flatMap((a) => (a.data ?? []) as unknown as ListedRun[]).map((r) => [r.id, r]));
	return [...rows.values()].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

/**
 * A location's newest runs since then that gave nothing although one of our machines or our AI had worked for them,
 * each with its reason: what the refusal `failing` counts (hold_workflow_run), and as many as it takes for one.
 */
export async function paidForNothing(supabase: SupabaseClient, locationId: string, since: string): Promise<Array<{ id: string; error: string | null }>> {
	const { data, error } = await supabase
		.from("paid_runs")
		.select("id, error")
		.eq("way", HIGHLEVEL_WAY)
		.eq("location_id", locationId)
		.eq("status", "released")
		.eq("ran", true)
		.gt("created_at", since)
		.order("created_at", { ascending: false })
		.limit(PAID_LIMITS.failed);
	if (error) throw new Error(`paid runs: ${error.message}`);
	return (data ?? []) as Array<{ id: string; error: string | null }>;
}

// ── What a run asks our AI ──────────────────────────────────────────────────

/** A question's length in tokens, before the provider counts it. */
function estimatedInput(request: OwnKeyRequest): number {
	const characters = request.prompt.length + (request.systemPrompt?.length ?? 0) + (request.schema ? JSON.stringify(request.schema).length : 0);
	return Math.ceil(characters / 3);
}

/** Count a question on its run before it is asked. "no": the run used what one run may, or was let go. "unread": the database did not answer. */
export async function beginAiCall(supabase: SupabaseClient, chargeId: string, request: OwnKeyRequest): Promise<"yes" | "no" | "unread"> {
	const { data, error } = await supabase.rpc("begin_paid_ai_call", {
		p_id: chargeId,
		p_input: estimatedInput(request),
		p_calls_max: PAID_AI_LIMITS.calls,
		p_input_max: PAID_AI_LIMITS.input,
		p_output_max: PAID_AI_LIMITS.output,
		p_open_max: PAID_AI_LIMITS.open,
	});
	if (error) {
		console.warn("[highlevel-workflows] a paid run's question was not counted:", error.message);
		return "unread";
	}
	return data === true ? "yes" : "no";
}

/** The question ended: add what it used. Never throws: the answer is there already. */
export async function endAiCall(supabase: SupabaseClient, chargeId: string, request: OwnKeyRequest, used: { input: number; output: number }): Promise<void> {
	const { error } = await supabase
		.rpc("end_paid_ai_call", { p_id: chargeId, p_output: Math.round(used.output), p_input_more: Math.max(0, Math.round(used.input) - estimatedInput(request)) })
		.then((r) => r, (e: unknown) => ({ error: { message: e instanceof Error ? e.message : String(e) } }));
	if (error) console.warn("[highlevel-workflows] a paid run's answer was not counted:", error.message);
}
