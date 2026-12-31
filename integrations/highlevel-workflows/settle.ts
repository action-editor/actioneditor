/**
 * What becomes of a workflow step's paid run once its job ended: a charge in HighLevel, or nothing. Server only.
 *
 * A part of upkeep of its own (lib/fleet/upkeep.ts), beside the one that resumes paused contacts. It
 * runs whatever the site's switch says: work done before paid runs were turned off is still to be
 * charged, and a run that ended with nothing still holds its part of the agency's monthly cap.
 *
 * First the runs still held are compared with their jobs, in the database alone. Then the charges whose
 * time has come are sent, one after another.
 *
 * HighLevel does not say that it refuses a second charge with the same event id. So a charge that was
 * sent before is looked up by that id before it is sent again, and one whose answer is not known is not
 * sent again within an hour. Every write says which status and attempt it follows, so two servers doing
 * this at once send a charge once.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getValidLocationToken, GhlGrantRevokedError } from "@/lib/ghl";
import { ghlAppId } from "@/lib/ghl/webhook-event";
import { cancelOwnedMcpJob } from "@/lib/mcp/job-cancel";
import { siteName } from "@/lib/site/name";
import { olderDatabase } from "@/lib/site/paid-runs";
import { HIGHLEVEL_WAY } from "@/lib/site/paid-ways";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { priceOfLength } from "@/lib/site/workflow-paid";
import { meterOfAction } from "@/lib/site/workflow-price-table";
import { deleteCharge, findCharge, sendCharge } from "./billing";
import { actionDef } from "./catalog";
import { type JobOutcome, jobOutcomes, worthCharging } from "./job-outcome";
import { chargeDescription, PAID_LIMITS } from "./paid";
import { CHARGE_COLUMNS, finishCharge, type PaidCharge, readCharge, releaseCharge, stepOfCharge } from "./paid-store";
import { type LocationAccounts, loadLocationAccounts } from "./store";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A run whose job has not ended after this long is stopped, and its contact goes on as failed (resume.ts). */
export const RUN_LIMIT_MS = 24 * HOUR;
/** A run put aside whose job was never written on it: the server stopped in between. */
const NO_JOB_MS = 30 * MINUTE;
/** Rows read at once. */
const PAGE = 100;
/** No charge is started after a pass has sent for this long; the next pass takes the rest. */
const SEND_FOR_MS = 10_000;
/** When a charge whose sender stopped in the middle is looked at again. */
const LOOK_AGAIN_MS = 5 * MINUTE;
/** How long a charge whose answer is not known has to appear in HighLevel's list before it is sent again. */
const RESEND_AFTER_MS = HOUR;
/** Sent this often without an answer, a charge counts as owed. */
const UNANSWERED_MAX = 3;
/** When a refused charge is tried again, by how often it was sent. A new paid step at the location brings it forward. */
const OWED_AGAIN_MS = [10 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR];
/** When a charge that could not even be sent is looked at again. */
const OWED_UNSENT_MS = 6 * HOUR;

/** What a test puts in place of HighLevel and the clock. */
export interface SettleDeps {
	fetch?: typeof fetch;
	now?: () => number;
	appId?: string;
	/** The token of a location's connection, by ghl_locations.id. */
	token?: (locationRowId: string) => Promise<string>;
	locations?: (ids: string[]) => Promise<Map<string, LocationAccounts>>;
}

const iso = (ms: number) => new Date(ms).toISOString();
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The site's database had no tables for paid runs when last asked: not asked again for ten minutes. */
let olderUntil = 0;

/** One pass: end the held runs whose jobs ended, then send the charges that are due. */
export async function settlePaidRuns(supabase: SupabaseClient, deps: SettleDeps = {}): Promise<void> {
	const now = deps.now ?? Date.now;
	// No HighLevel app, no runs.
	if (!(deps.appId ?? ghlAppId()) || now() < olderUntil) return;
	if (!(await endHeldRuns(supabase, now()))) {
		olderUntil = now() + 10 * MINUTE;
		return;
	}
	await sendCharges(supabase, deps);
}

// ── Held runs ───────────────────────────────────────────────────────────────

/** False when the database is older than paid runs. */
async function endHeldRuns(supabase: SupabaseClient, now: number): Promise<boolean> {
	for (let after: string | null = null; ; ) {
		let q = supabase.from("paid_runs").select(CHARGE_COLUMNS).eq("way", HIGHLEVEL_WAY).eq("status", "held");
		if (after) q = q.gt("id", after);
		const { data, error } = await q.order("id", { ascending: true }).limit(PAGE);
		if (error && olderDatabase(error)) return false;
		if (error) throw new Error(`paid runs not read: ${error.message}`);
		const rows = (data ?? []) as unknown as PaidCharge[];
		const jobs = await jobOutcomes(
			supabase,
			rows.flatMap((r) => (r.job_id ? [r.job_id] : [])),
			now,
		);
		for (const row of rows) {
			try {
				await endHeldRun(supabase, row, row.job_id ? jobs.get(row.job_id) : undefined, now);
			} catch (e) {
				console.warn("[highlevel-workflows] paid run", row.id, "not settled:", messageOf(e));
			}
		}
		if (rows.length < PAGE) return true;
		after = rows[rows.length - 1].id;
	}
}

async function endHeldRun(supabase: SupabaseClient, row: PaidCharge, job: JobOutcome | undefined, now: number): Promise<void> {
	if (!row.job_id) {
		if (now - Date.parse(row.created_at) <= NO_JOB_MS) return;
		// A translation has no job: when the write that ends its run did not land, its step's record says that the text was given.
		const translated = row.ai && !row.machine && (await stepOfCharge(supabase, row.location_id, row.id, row.created_at, true)) !== null;
		if (translated) await finishCharge(supabase, row.id, now);
		else await releaseCharge(supabase, row.id, { ran: false, why: "The run was not started.", job: null });
		return;
	}
	if (!job || job.state === "unread") return;
	if (job.state === "gone") {
		await releaseCharge(supabase, row.id, { ran: false, why: "The job is gone." });
		return;
	}
	if (job.state === "failed") {
		await releaseCharge(supabase, row.id, { ran: job.started, why: job.error });
		return;
	}
	if (job.state === "done") {
		const worth = worthCharging(row.action, job.result);
		if (!worth.ok) await releaseCharge(supabase, row.id, worth);
		else if (await stepWaitsFor(supabase, row.job_id)) await finishCharge(supabase, row.id, now, { seconds: worth.seconds, ...costOf(row, worth.seconds) });
		else await releaseCharge(supabase, row.id, { ran: false, why: "The step had answered that the run was not started." });
		return;
	}
	const why = pastLimit(row, job, now);
	if (why) await stopRun(supabase, row, job, why);
}

/** What a run priced by the minute costs, now that its length is known. Nothing for one price, which stays. */
function costOf(row: PaidCharge, seconds: number | null): { unit_micros?: number } {
	if (row.minute_micros === null || row.least_micros === null) return {};
	return { unit_micros: priceOfLength({ minute: Number(row.minute_micros), least: Number(row.least_micros), most: Number(row.unit_micros) }, seconds) };
}

/**
 * Whether a step's record names the job. Written just after the job is put on the run's row: when that fails,
 * the step answers that nothing was run (actions.ts), and stopping its job may have failed the same way.
 */
async function stepWaitsFor(supabase: SupabaseClient, jobId: string): Promise<boolean> {
	const { data, error } = await supabase.from("ghl_workflow_runs").select("id").eq("job_id", jobId).limit(1);
	if (error) throw new Error(`the step's record was not read: ${error.message}`);
	return !!data && data.length > 0;
}

type WaitingJob = Extract<JobOutcome, { state: "waiting" }>;

/** Why a run that is still going is stopped now, or null. */
function pastLimit(row: PaidCharge, job: WaitingJob, now: number): string | null {
	if (row.action === "add_source" && job.pieces > PAID_LIMITS.transcriptPieces) return "The file is longer than two hours, the most a paid transcript may have.";
	if (job.startedAt !== null && now - job.startedAt > PAID_LIMITS.runningMs) return `The run took longer than ${PAID_LIMITS.runningMs / HOUR} hours.`;
	return now - Date.parse(row.created_at) > RUN_LIMIT_MS ? "The run did not finish within a day." : null;
}

/** Cancel a run's job, then let the run go. False: the job had just ended, which the next pass reads. */
async function stopRun(supabase: SupabaseClient, row: PaidCharge, job: WaitingJob, why: string): Promise<boolean> {
	if (!(await cancelOwnedMcpJob(supabase, { userId: job.userId, jobId: job.jobId }))) return false;
	await releaseCharge(supabase, row.id, { ran: job.startedAt !== null, why });
	return true;
}

/**
 * Let a run go for a contact that goes on as failed, stopping its job when that has not ended. True:
 * nothing will be charged for it. False: it has ended otherwise, or its job could not be read; ask again later.
 */
export async function stopPaidRun(supabase: SupabaseClient, id: string, why: string, now = Date.now()): Promise<boolean> {
	const row = await readCharge(supabase, id);
	if (!row || row.status === "released" || row.status === "refunded") return true;
	if (row.status !== "held") return false;
	if (!row.job_id) return (await releaseCharge(supabase, id, { ran: false, why, job: null })) === true;
	const job = (await jobOutcomes(supabase, [row.job_id], now)).get(row.job_id);
	if (job?.state === "gone") return (await releaseCharge(supabase, id, { ran: false, why })) === true;
	if (job?.state === "failed") return (await releaseCharge(supabase, id, { ran: job.started, why: job.error })) === true;
	return job?.state === "waiting" && (await stopRun(supabase, row, job, why));
}

// ── Charges ─────────────────────────────────────────────────────────────────

async function sendCharges(supabase: SupabaseClient, deps: SettleDeps): Promise<void> {
	const now = deps.now ?? Date.now;
	const started = now();
	const { data, error } = await supabase
		.from("paid_runs")
		.select(CHARGE_COLUMNS)
		.eq("way", HIGHLEVEL_WAY)
		.in("status", ["due", "sending", "owed"])
		.lte("next_try_at", iso(started))
		.order("next_try_at", { ascending: true })
		.limit(PAGE);
	if (error) throw new Error(`charges not read: ${error.message}`);
	const rows = (data ?? []) as unknown as PaidCharge[];
	if (rows.length === 0) return;
	await refreshSiteSettings();
	const locations = await locationsOf(supabase, rows, deps);
	for (const row of rows) {
		if (now() - started >= SEND_FOR_MS) return;
		try {
			await chargeRun(supabase, row, locations.get(row.location_id), deps);
		} catch (e) {
			console.warn("[highlevel-workflows] charge", row.id, "not sent:", messageOf(e));
		}
	}
}

const locationsOf = (supabase: SupabaseClient, rows: readonly PaidCharge[], deps: SettleDeps) =>
	(deps.locations ?? ((ids) => loadLocationAccounts(supabase, ids)))([...new Set(rows.map((r) => r.location_id))]);

/** Change a charge's row unless another server changed it since it was read. */
async function change(supabase: SupabaseClient, row: Pick<PaidCharge, "id" | "status" | "attempts">, patch: Partial<PaidCharge>): Promise<boolean> {
	const { data, error } = await supabase
		.from("paid_runs")
		.update({ ...patch, updated_at: new Date().toISOString() })
		.eq("id", row.id)
		.eq("status", row.status)
		.eq("attempts", row.attempts)
		.select("id");
	if (error) throw new Error(error.message);
	return !!data && data.length > 0;
}

/** HighLevel holds the charge, or gave it back: written whatever the row says by now, save that a charge given back stays so. */
async function closeCharge(supabase: SupabaseClient, id: string, end: { status: "charged" | "refunded"; chargeId: string; note?: string }): Promise<void> {
	const at = new Date().toISOString();
	const patch = {
		status: end.status,
		charge_id: end.chargeId,
		error: end.note ?? null,
		next_try_at: null,
		updated_at: at,
		...(end.status === "charged" ? { charged_at: at } : {}),
	};
	let failed = "";
	for (let tries = 0; tries < 3; tries++) {
		let q = supabase.from("paid_runs").update(patch).eq("id", id);
		if (end.status === "charged") q = q.neq("status", "refunded");
		const { error } = await q;
		if (!error) return;
		failed = error.message;
	}
	// The row still says it was sent: the next look finds the charge by its event id.
	throw new Error(`charge ${end.chargeId} is ${end.status}, which could not be written: ${failed}`);
}

/** The location's token, or why there is none: `gone` when the connection itself has ended. */
async function tokenFor(location: LocationAccounts | undefined, deps: SettleDeps): Promise<{ token: string } | { gone: boolean; why: string }> {
	const gone = `${siteName()} is not connected to this HighLevel location any more. Install it there again.`;
	if (!location?.locationRowId) return { gone: true, why: gone };
	try {
		return { token: await (deps.token ?? getValidLocationToken)(location.locationRowId) };
	} catch (e) {
		const why = messageOf(e);
		return e instanceof GhlGrantRevokedError || /not found|inactive|placeholder/i.test(why) ? { gone: true, why: gone } : { gone: false, why };
	}
}

/** Look a charge up when it was sent before, and send it when it is known not to be there. */
async function chargeRun(supabase: SupabaseClient, row: PaidCharge, location: LocationAccounts | undefined, deps: SettleDeps): Promise<void> {
	const now = (deps.now ?? Date.now)();
	const appId = deps.appId ?? ghlAppId();
	if (!appId) return;
	const access = await tokenFor(location, deps);
	if (!("token" in access)) {
		// Sent within the hour and not answered, it may have been taken. It is not owed yet: what is owed is sent again at the next chance.
		const open = row.status === "sending" && now - (Date.parse(row.sent_at ?? "") || now) < RESEND_AFTER_MS;
		await change(supabase, row, access.gone && !open ? { status: "owed", error: access.why, next_try_at: iso(now + OWED_UNSENT_MS) } : { error: access.why, next_try_at: iso(now + 10 * MINUTE) });
		return;
	}
	const { token } = access;
	if (row.attempts > 0) {
		const sentAt = Date.parse(row.sent_at ?? "") || now;
		const seen = await findCharge(token, row.id, deps.fetch);
		if (seen.kind === "found") return closeCharge(supabase, row.id, { status: seen.refunded ? "refunded" : "charged", chargeId: seen.chargeId });
		if (seen.kind !== "none") {
			// Whether it is there is not known, so it is not sent. After a day it counts as owed.
			const owed = row.status === "owed" || (row.status === "sending" && now - sentAt > 24 * HOUR);
			const again = seen.kind === "busy" ? MINUTE : owed ? OWED_UNSENT_MS : 10 * MINUTE;
			await change(supabase, row, { ...(owed ? { status: "owed" as const } : {}), ...("message" in seen ? { error: seen.message } : {}), next_try_at: iso(now + again) });
			return;
		}
		if (row.status === "sending" && now - sentAt < RESEND_AFTER_MS) {
			await change(supabase, row, { next_try_at: iso(sentAt + RESEND_AFTER_MS) });
			return;
		}
		if (row.status === "sending" && row.attempts >= UNANSWERED_MAX) {
			await change(supabase, row, { status: "owed", error: "HighLevel did not say whether it took this charge.", next_try_at: iso(now + OWED_UNSENT_MS) });
			return;
		}
	}
	const meterId = (row.attempts > 0 ? meterOfAction(row.action, siteSettings())?.id : null) ?? row.meter_id;
	if (!meterId) return;
	const sent = { id: row.id, status: "sending" as const, attempts: row.attempts + 1 };
	const claimed = await change(supabase, row, { status: sent.status, attempts: sent.attempts, meter_id: meterId, sent_at: iso(now), next_try_at: iso(now + LOOK_AGAIN_MS) });
	if (!claimed) return;
	const answer = await sendCharge(
		token,
		{
			appId,
			meterId,
			eventId: row.id,
			locationId: row.location_id,
			companyId: row.company_id,
			description: chargeDescription(actionDef(row.action)?.name ?? row.action, row, row.minute_micros === null || row.seconds === null ? null : Number(row.seconds)),
			unitMicros: Number(row.unit_micros),
			units: row.units,
		},
		deps.fetch,
	);
	if (answer.kind === "charged") return closeCharge(supabase, row.id, { status: "charged", chargeId: answer.chargeId });
	if (answer.kind === "refused") {
		await change(supabase, sent, { status: "owed", error: answer.message, next_try_at: iso(now + OWED_AGAIN_MS[Math.min(sent.attempts, OWED_AGAIN_MS.length) - 1]) });
	} else if (answer.kind === "busy") {
		// Refused before it was read: nothing was charged.
		await change(supabase, sent, { status: row.status === "owed" ? "owed" : "due", next_try_at: iso(now + MINUTE) });
	} else {
		await change(supabase, sent, { error: answer.message });
	}
}

// ── What the site's owner does with one run ─────────────────────────────────

const CANCELLED = "Cancelled by the site's owner.";
const cancelledUnasked = () => `${CANCELLED} HighLevel could not be asked, because ${siteName()} is not installed at the location any more. Should HighLevel show this charge, give it back there.`;
const CHANGED = "This run has just changed. Look at it again.";

/** Give a run's charge back, or drop it before it is made. An error message, or null. */
export async function cancelPaidCharge(supabase: SupabaseClient, id: string, deps: SettleDeps = {}): Promise<string | null> {
	const now = (deps.now ?? Date.now)();
	const row = await readCharge(supabase, id);
	if (!row) return "There is no such run.";
	if (row.status === "released" || row.status === "refunded") return null;
	if (row.status === "held") return (await stopPaidRun(supabase, id, CANCELLED, now)) ? null : CHANGED;
	const drop = async (note = CANCELLED) => ((await change(supabase, row, { status: "released", error: note, next_try_at: null })) ? null : CHANGED);
	if (row.attempts === 0) return drop();
	const open = row.status === "sending" && now - Date.parse(row.sent_at ?? "") < RESEND_AFTER_MS;
	const OPEN = "HighLevel has not said yet whether it took this charge. Try again in an hour.";
	const access = await tokenFor((await locationsOf(supabase, [row], deps)).get(row.location_id), deps);
	if (!("token" in access)) {
		// Where the app is gone, a charge that did not go through can never be sent or asked about again. One that did cannot be given back from here.
		if (!access.gone || row.status === "charged") return access.why;
		return open ? OPEN : drop(cancelledUnasked());
	}
	let chargeId = row.charge_id;
	if (!chargeId) {
		const seen = await findCharge(access.token, id, deps.fetch);
		if (seen.kind === "none") return open ? OPEN : drop();
		if (seen.kind !== "found") return "message" in seen ? seen.message : "HighLevel is busy. Try again in a minute.";
		chargeId = seen.chargeId;
	}
	const gone = await deleteCharge(access.token, chargeId, deps.fetch);
	if (gone.kind !== "refunded") {
		// No answer, or that it is not there: what HighLevel lists for the run decides.
		const seen = await findCharge(access.token, id, deps.fetch);
		if (!(seen.kind === "found" && seen.refunded)) return `The charge was not given back. ${"message" in gone ? gone.message : "Try again in a minute."}`;
	}
	await closeCharge(supabase, id, { status: "refunded", chargeId, note: CANCELLED });
	return null;
}

/** Send a refused charge again now. An error message (what HighLevel said this time), or null when it went through. */
export async function retryPaidCharge(supabase: SupabaseClient, id: string, deps: SettleDeps = {}): Promise<string | null> {
	const row = await readCharge(supabase, id);
	if (row?.status !== "owed") return "Only a charge that has not gone through can be tried again.";
	await refreshSiteSettings();
	await chargeRun(supabase, row, (await locationsOf(supabase, [row], deps)).get(row.location_id), deps);
	const after = await readCharge(supabase, id);
	return after?.status === "charged" || after?.status === "refunded" ? null : (after?.error ?? "HighLevel has not answered yet.");
}
