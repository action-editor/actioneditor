/**
 * The record of a run sold in a way that is paid within its request, such as x402 (./paid-ways.ts): one row
 * of `paid_runs`, written before the run starts and closed when its payment was made, or was not. The
 * integration that takes the payment calls this. Server only.
 *
 *   held      the payment was checked and the run goes on
 *   sending   it gave what was asked for, and its payment is being collected
 *   charged   paid (charge_id names the payment)
 *   released  nothing was paid: the run gave nothing, its buyer went away, or its payment did not go through
 *             (then attempts is 1)
 *
 * A row left at `sending` says that nobody knows: the server stopped, or the payment service did not answer.
 * It counts as not paid for the way's limits (PaidRunLimits), until the site's owner says in /admin what came of
 * it. One left at `held` for half an hour is let go by whoever looks at the way's rows next.
 *
 * HighLevel's runs are rows of the same table, so that what any run asks this site's AI is counted in one
 * place and /admin lists them all. They have rules of their own (an agency's switch and monthly cap, charges
 * that are sent again): integrations/highlevel-workflows/paid-store.ts and settle.ts.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { PAID_WAYS, type PaidRunLimits } from "@/lib/site/paid-ways";

/** Why a run may not start. */
export type HoldRefusal = "repeat" | "busy" | "unpaid" | "stopped" | "older";

export interface PaidRunHold {
	/** Made by the caller. */
	id: string;
	/** The way's id (./paid-ways.ts). */
	way: string;
	/** Who pays, as the way knows them: a wallet's address. */
	payer: string;
	action: string;
	/** What of the run is this site's. */
	machine: boolean;
	ai: boolean;
	unitMicros: number;
	units: number;
	/** What the payment holds for the run itself, beside its units (`workflowPaidRunMicros`). 0: nothing. */
	feeMicros: number;
	/** The payment, so that it pays for one run only. */
	payment: string;
}

/** How many runs of a way may be lost, by its entry (./paid-ways.ts). */
export function limitsOf(way: string): PaidRunLimits {
	const limits = PAID_WAYS.find((w) => w.id === way)?.shop?.limits;
	if (!limits) throw new Error(`${way} is no way to sell a run that is paid within its request`);
	return limits;
}

/** Whether an error says the database is older than paid runs: a table, a column or a function it does not have. */
export function olderDatabase(error: { code?: string } | null | undefined): boolean {
	return !!error?.code && ["42P01", "PGRST205", "42883", "PGRST202", "42703", "PGRST204"].includes(error.code);
}

/** Write the run down before it starts. Null: it may start. Throws when the database does not answer. */
export async function holdPaidRun(supabase: SupabaseClient, run: PaidRunHold): Promise<HoldRefusal | null> {
	const limits = limitsOf(run.way);
	for (let tries = 1; ; tries++) {
		// With no price for the run itself it is asked as before, which an older database answers too.
		const { data, error } = await supabase.rpc(run.feeMicros > 0 ? "hold_paid_order" : "hold_paid_run", {
			p_id: run.id,
			p_way: run.way,
			p_payer: run.payer,
			p_action: run.action,
			p_machine: run.machine,
			p_ai: run.ai,
			p_unit_micros: run.unitMicros,
			p_units: run.units,
			p_payment: run.payment,
			p_open_max: limits.open,
			p_lost_max: limits.lost,
			p_lost_all_max: limits.lostAll,
			...(run.feeMicros > 0 ? { p_fee_micros: run.feeMicros } : {}),
		});
		if (!error && data === "ok") return null;
		if (!error && (data === "repeat" || data === "busy" || data === "unpaid" || data === "stopped")) return data;
		if (olderDatabase(error)) return "older";
		// Asked again with the same id: a hold whose answer was lost is found by it.
		if (tries >= 2) throw new Error(`paid run not written down: ${error?.message ?? "no answer"}`);
	}
}

/** Change a run's row while it is in one of these states. False: it is not. Tried again when the database does not answer; throws when it still does not. */
async function change(supabase: SupabaseClient, id: string, from: string[], patch: Record<string, unknown>): Promise<boolean> {
	for (let tries = 1; ; tries++) {
		const { data, error } = await supabase
			.from("paid_runs")
			.update({ ...patch, updated_at: new Date().toISOString() })
			.eq("id", id)
			.in("status", from)
			.select("id");
		if (!error) return !!data && data.length > 0;
		if (tries >= 3) throw new Error(`paid run ${id} not written: ${error.message}`);
		await new Promise((done) => setTimeout(done, tries * 250));
	}
}

/** The run gave what was asked for, and its payment is collected next. Throws when that cannot be written: do not collect it then. */
export async function notePaymentSent(supabase: SupabaseClient, id: string): Promise<void> {
	if (!(await change(supabase, id, ["held", "sending"], { status: "sending", attempts: 1, sent_at: new Date().toISOString() }))) throw new Error(`paid run ${id} is over already`);
}

/** The payment was made. `reference` names it: a transaction, for example. */
export async function notePaid(supabase: SupabaseClient, id: string, reference: string | null): Promise<void> {
	await change(supabase, id, ["held", "sending"], { status: "charged", charge_id: reference, error: null, charged_at: new Date().toISOString() });
}

/** Whether the payment was made is not known. The row stays as sent, with what is known of it. */
export async function notePaymentUnknown(supabase: SupabaseClient, id: string, why: string): Promise<void> {
	await change(supabase, id, ["sending"], { error: why.slice(0, 500) });
}

/**
 * Nothing was paid for the run: it gave nothing, its buyer went away, or its payment was refused after it did.
 * `nobody`: it counts for no limit, because what kept it from ending well was this site's: the service of its AI did
 * not work, or its machine began too late.
 */
export async function dropPaidRun(supabase: SupabaseClient, id: string, why: string, countsFor: "all" | "nobody" = "all"): Promise<void> {
	const { data, error } = await supabase.from("paid_runs").select("ran, ai_output, ai_open").eq("id", id).maybeSingle();
	const row = data as { ran?: boolean; ai_output?: number | string; ai_open?: number } | null;
	// A machine had begun it (`ran`), or the AI wrote for it. Unread, it counts as such a run, and so does one with a question whose end was not written down.
	const ran = !!error || row?.ran === true || Number(row?.ai_output ?? 0) > 0 || Number(row?.ai_open ?? 0) > 0;
	await change(supabase, id, ["held", "sending"], { status: "released", ran, counts_for: countsFor, error: why.slice(0, 500) });
}

/** How a run stands: it is being made or paid for, nobody knows whether it was paid for, it was, or it was let go. */
export type PaidRunStanding = "going" | "unknown" | "paid" | "over";

/** The run a payment was used for. Null: it was used for none. Throws when the database does not answer. */
export async function paidRunOf(supabase: SupabaseClient, way: string, payment: string): Promise<{ id: string; standing: PaidRunStanding; error: string | null } | null> {
	const { data, error } = await supabase.rpc("paid_run_of", { p_way: way, p_payment: payment });
	if (olderDatabase(error)) return null;
	if (error) throw new Error(`the run of a payment not read: ${error.message}`);
	return ((data ?? []) as Array<{ id: string; standing: PaidRunStanding; error: string | null }>)[0] ?? null;
}

/**
 * The site's owner has looked whether the payment of a run was made of which nobody knew. False: there is no such
 * run, its payment is being collected right now, or it is known already how it ended. Moves no money.
 */
export async function settlePaidRun(supabase: SupabaseClient, id: string, paid: boolean): Promise<boolean> {
	const { data, error } = await supabase.rpc("settle_paid_run", { p_id: id, p_paid: paid, p_note: `This site's owner looked: the payment was ${paid ? "" : "not "}made.` });
	if (error) throw new Error(`paid run ${id} not written: ${error.message}`);
	return data === true;
}

/** How a way stands for everybody, by its runs of the last 24 hours. */
export interface PaidWayState {
	/** Runs that were lost and count for all payers, runs that go on, and runs that were paid for. */
	lost: number;
	going: number;
	paid: number;
	/** No run of anybody's is started right now: too many are lost or going on (PaidRunLimits `lostAll`). */
	closed: boolean;
	/** The lost ones alone are too many: since when, and when runs start again at the latest. Null otherwise. */
	since: string | null;
	until: string | null;
}

/** "older": the database has no paid runs. Throws when it does not answer. */
export async function paidWayState(supabase: SupabaseClient, way: string): Promise<PaidWayState | "older"> {
	const { data, error } = await supabase.rpc("paid_way_state", { p_way: way, p_lost_max: limitsOf(way).lostAll });
	if (olderDatabase(error)) return "older";
	const row = ((data ?? []) as PaidWayState[])[0];
	if (error || !row) throw new Error(`the runs over ${way} not read: ${error?.message ?? "no answer"}`);
	return { lost: Number(row.lost), going: Number(row.going), paid: Number(row.paid), closed: row.closed, since: row.since, until: row.until };
}

/** The site's owner lets runs start again after too many were lost: those count for their payers alone from now on. */
export async function openPaidWay(supabase: SupabaseClient, way: string): Promise<void> {
	const { error } = await supabase.rpc("open_paid_way", { p_way: way });
	if (error) throw new Error(`${way} not opened again: ${error.message}`);
}
