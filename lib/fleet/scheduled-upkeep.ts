/**
 * Work that is due by the clock, run in the upkeep pass (./upkeep.ts): what
 * seven cron routes did while something called them (app/api/cron/*, which
 * stay as a way to run one by hand with CRON_SECRET).
 *
 *   - the HighLevel payment sweep (a buyer who paid after closing the checkout);
 *   - HighLevel tokens about to expire are refreshed;
 *   - prepaid-month reminders;
 *   - downgrade grace months that ran out are ended;
 *   - HighLevel referral welcomes and reminders;
 *   - the storage ledger is filled from the shared HighLevel location;
 *   - marketing status is read again from the providers that keep their own.
 *
 * One job a pass, the first in JOBS that is due, and it stops before
 * SCHEDULED_BUDGET_MS: work after a reply is cut off at 30 s on AI Studio. A
 * job that ran out of time says so (`more`) and is due again in
 * MORE_AFTER_MS, where it carries on with what it left (each takes its oldest
 * rows first).
 *
 * "Due" is read from `upkeep_runs`, not from this process's memory: the site
 * runs several server processes, and an hourly email job must not run once
 * in each. A process takes a job by moving its row's `started_at` forward only
 * while the row still holds the value it read, so one process runs it. The
 * rows are read at most once per CHECK_EVERY_MS in a process. Without the
 * table (a database older than supabase/schema.sql) nothing here runs, and one
 * line says so.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

const RUNS = "upkeep_runs";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** How long one job may run in a pass. */
export const SCHEDULED_BUDGET_MS = 20_000;
/** This process reads the runs table at most this often. */
export const CHECK_EVERY_MS = MINUTE;
/** A job that ran out of time is due again after this long. */
export const MORE_AFTER_MS = 2 * MINUTE;

export interface ScheduledJob {
	name: string;
	/** Due again this long after its last start. */
	everyMs: number;
	/** Do a slice of the work, stopping by `deadline` (ms since the epoch). `more`: work was left. */
	run(supabase: SupabaseClient, deadline: number): Promise<{ more?: boolean } | undefined | void>;
}

/** In priority order: money first, then access, then mail, then records. */
export const JOBS: readonly ScheduledJob[] = [
	{
		name: "highlevel-payments-sweep",
		everyMs: 10 * MINUTE,
		async run(_supabase, deadline) {
			const { sweepHighLevelPaymentsNow } = await import("@/integrations/highlevel-payments");
			await sweepHighLevelPaymentsNow(deadline - Date.now());
		},
	},
	{
		name: "ghl-token-refresh",
		everyMs: HOUR,
		async run(supabase, deadline) {
			const { refreshExpiringGhlTokens } = await import("@/lib/ghl/token-refresh-sweep");
			const run = await refreshExpiringGhlTokens(supabase, { deadline });
			return { more: run.left > 0 };
		},
	},
	{
		name: "entitlement-grace",
		everyMs: HOUR,
		async run(supabase, deadline) {
			const { endRunOutGrace } = await import("@/lib/plan/entitlement-grace-sweep");
			const run = await endRunOutGrace(supabase, { deadline });
			return { more: run.due > run.ended + run.failed.length };
		},
	},
	{
		name: "prepaid-reminders",
		everyMs: HOUR,
		async run(supabase, deadline) {
			const [{ applyStoredSettings }, { sendPrepaidReminders }] = await Promise.all([
				import("@/lib/settings/store"),
				import("@/lib/payments/prepaid-reminder"),
			]);
			await applyStoredSettings();
			await sendPrepaidReminders(supabase, { budgetMs: deadline - Date.now() });
		},
	},
	{
		name: "ghl-referral-dunning",
		everyMs: 24 * HOUR,
		async run(_supabase, deadline) {
			const { processGhlReferralDunning } = await import("@/lib/ghl/referral-lifecycle");
			const run = await processGhlReferralDunning(new Date(), { deadline });
			return { more: run.left > 0 };
		},
	},
	{
		name: "storage-ledger-sync",
		everyMs: HOUR,
		async run(supabase, deadline) {
			const { syncStorageLedgerSlice } = await import("@/lib/storage/ledger-sweep");
			await syncStorageLedgerSlice(supabase, { deadline });
		},
	},
	{
		name: "marketing-reconcile",
		everyMs: HOUR,
		async run(supabase, deadline) {
			const { reconcileDueMarketing } = await import("@/lib/marketing/reconcile-sweep");
			await reconcileDueMarketing(supabase, { deadline });
		},
	},
];

export type ScheduledUpkeepResult =
	| { status: "skipped"; reason: string }
	| { status: "none" }
	| { status: "taken" }
	| { status: "ran"; name: string; more: boolean }
	| { status: "failed"; name: string; error: string };

export interface ScheduledUpkeepState {
	lastCheckAt: number;
	/** The table was missing when last asked: said once, asked again every ten minutes. */
	missingSaidAt: number;
}

const processState: ScheduledUpkeepState = { lastCheckAt: 0, missingSaidAt: 0 };

export interface ScheduledUpkeepDeps {
	now?: () => number;
	state?: ScheduledUpkeepState;
	jobs?: readonly ScheduledJob[];
}

function isMissingTable(error: { code?: string; message?: string }): boolean {
	return error.code === "42P01" || error.code === "PGRST205" || /upkeep_runs/.test(error.message ?? "") && /does not exist|not find/i.test(error.message ?? "");
}

/** The jobs due at `now`, in JOBS order, with the start each row holds (null: never run). */
export function dueJobs(
	jobs: readonly ScheduledJob[],
	started: ReadonlyMap<string, string>,
	now: number,
): Array<{ job: ScheduledJob; startedAt: string | null }> {
	const due: Array<{ job: ScheduledJob; startedAt: string | null }> = [];
	for (const job of jobs) {
		const at = started.get(job.name) ?? null;
		if (at == null || now - Date.parse(at) >= job.everyMs) due.push({ job, startedAt: at });
	}
	return due;
}

/** Take the job: true when this process moved its start, false when another did first. */
async function claim(supabase: SupabaseClient, name: string, startedAt: string | null, nowIso: string): Promise<boolean> {
	if (startedAt == null) {
		const { error } = await supabase.from(RUNS).insert({ name, started_at: nowIso, finished_at: null, note: null });
		if (!error) return true;
		if (error.code === "23505") return false;
		throw new Error(`${RUNS}: ${error.message}`);
	}
	const { data, error } = await supabase
		.from(RUNS)
		.update({ started_at: nowIso, finished_at: null })
		.eq("name", name)
		.eq("started_at", startedAt)
		.select("name");
	if (error) throw new Error(`${RUNS}: ${error.message}`);
	return Array.isArray(data) && data.length > 0;
}

/**
 * One step: run the first timed job that is due and that this process can
 * take. Throws only when the runs table cannot be read or written.
 */
export async function runScheduledUpkeep(supabase: SupabaseClient, deps: ScheduledUpkeepDeps = {}): Promise<ScheduledUpkeepResult> {
	const now = deps.now ?? Date.now;
	const state = deps.state ?? processState;
	const jobs = deps.jobs ?? JOBS;
	if (now() - state.lastCheckAt < CHECK_EVERY_MS) return { status: "skipped", reason: "checked recently" };
	state.lastCheckAt = now();

	const { data, error } = await supabase.from(RUNS).select("name, started_at");
	if (error) {
		if (!isMissingTable(error)) throw new Error(`${RUNS}: ${error.message}`);
		if (now() - state.missingSaidAt >= 10 * MINUTE) {
			state.missingSaidAt = now();
			console.warn(`[upkeep] no ${RUNS} table: timed jobs are not running`);
		}
		return { status: "skipped", reason: `no ${RUNS} table` };
	}
	const started = new Map<string, string>();
	for (const row of (data ?? []) as Array<{ name?: unknown; started_at?: unknown }>) {
		if (typeof row.name === "string" && typeof row.started_at === "string") started.set(row.name, row.started_at);
	}

	const due = dueJobs(jobs, started, now());
	if (due.length === 0) return { status: "none" };
	for (const { job, startedAt } of due) {
		const startedIso = new Date(now()).toISOString();
		if (!(await claim(supabase, job.name, startedAt, startedIso))) continue;
		// The next pass may take the next due job without waiting a minute.
		if (due.length > 1) state.lastCheckAt = 0;
		let more = false;
		let failure: string | null = null;
		try {
			const ran = await job.run(supabase, now() + SCHEDULED_BUDGET_MS);
			more = ran?.more === true;
		} catch (e) {
			failure = e instanceof Error ? e.message : String(e);
		}
		// Work left: due again soon. Written against this run's start, so a later run's row is left alone.
		const finish: Record<string, unknown> = {
			finished_at: new Date(now()).toISOString(),
			note: failure ? `failed: ${failure}`.slice(0, 500) : more ? "more left" : null,
		};
		if (more && !failure) finish.started_at = new Date(now() - job.everyMs + MORE_AFTER_MS).toISOString();
		const { error: finishError } = await supabase.from(RUNS).update(finish).eq("name", job.name).eq("started_at", startedIso);
		if (finishError) console.warn(`[upkeep] ${job.name}: its run was not recorded: ${finishError.message}`);
		if (failure) return { status: "failed", name: job.name, error: failure };
		return { status: "ran", name: job.name, more };
	}
	return { status: "taken" };
}
