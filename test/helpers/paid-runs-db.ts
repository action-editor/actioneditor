/**
 * The database functions of paid runs, for tables in memory: the same rules in the same order as the SQL
 * (supabase/migrations: paid_runs, paid_accounts, workflow_run_fee), which test/sql/run.sh checks on a Postgres.
 */
import type { FakeTables } from "./fake-tables";

type Row = Record<string, unknown>;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const ms = (v: unknown) => Date.parse(String(v));
const is = (r: Row, ...statuses: string[]) => statuses.includes(String(r.status));
const micros = (rows: Row[]) => rows.reduce((sum, r) => sum + Number(r.unit_micros) * Number(r.units), 0);

/** A row with the table's defaults. */
export function paidRun(over: Row): Row {
	const now = new Date().toISOString();
	return {
		way: "highlevel", company_id: null, location_id: null, payer: null, user_id: null, machine: true, ai: false, job_id: null, call_key: null, units: 1, status: "held", ran: false,
		minute_micros: null, least_micros: null, seconds: null, machine_on: null, ai_on: null,
		counts_for: "all", attempts: 0, next_try_at: null, sent_at: null, meter_id: null, charge_id: null, error: null, ai_calls: 0, ai_input: 0, ai_output: 0, ai_open: 0, created_at: now, updated_at: now, charged_at: null,
		run_id: null, fee_micros: 0, ...over,
	};
}

/** A step's run, and not a workflow run's own charge. */
const ofStep = (r: Row) => !!r.machine || !!r.ai;

/** The next try of what is owed is brought forward: at most one every ten minutes. Whether there was any. */
function sooner(owed: Row[], now: number): boolean {
	for (const r of owed) {
		const soonest = Math.max(now, (r.sent_at ? ms(r.sent_at) : now) + 10 * MIN);
		r.next_try_at = new Date(r.next_try_at ? Math.min(ms(r.next_try_at), soonest) : soonest).toISOString();
	}
	return owed.length > 0;
}

/** charge_workflow_run */
function chargeRun(db: FakeTables, a: Row): "new" | "same" | "owed" {
	const now = Date.now();
	const own = db.tables.paid_runs.filter((r) => r.location_id === a.p_location && !ofStep(r));
	if (own.some((r) => r.call_key === a.p_key && (ms(r.created_at) > now - DAY || (!!a.p_run && r.run_id === a.p_run)))) return "same";
	const owed = own.filter((r) => is(r, "owed")).sort((x, y) => ms(x.next_try_at) - ms(y.next_try_at) || ms(x.created_at) - ms(y.created_at));
	if (owed.length > 0) {
		// One of them, at most every ten minutes from the last try at the location.
		const soonest = Math.max(now, ...owed.map((r) => ms(r.updated_at) + 10 * MIN));
		owed[0].next_try_at = new Date(Math.min(ms(owed[0].next_try_at), soonest)).toISOString();
		return "owed";
	}
	db.tables.paid_runs.push(
		paidRun({
			id: a.p_id, company_id: a.p_company, location_id: a.p_location, action: "workflow_run", machine: false, call_key: a.p_key, run_id: a.p_run,
			unit_micros: a.p_micros, status: "due", next_try_at: new Date(now).toISOString(), meter_id: a.p_meter,
		}),
	);
	return "new";
}

/** workflow_paid_month */
function paidMonth(db: FakeTables, a: Row) {
	const began = ms(`${new Date().toISOString().slice(0, 7)}-01`);
	const theirs = db.tables.paid_runs.filter((r) => r.company_id === a.p_company);
	const counted = theirs.filter((r) => !is(r, "released", "refunded") && ms(r.created_at) >= began);
	const own = counted.filter((r) => !ofStep(r));
	return [{ spent_micros: micros(counted.filter(ofStep)), owed_micros: micros(theirs.filter((r) => ofStep(r) && is(r, "owed"))), runs: own.length, runs_micros: micros(own) }];
}

function holdStep(db: FakeTables, a: Row) {
	const rows = db.tables.paid_runs;
	const now = Date.now();
	const say = (granted: boolean, why: string, row?: Row) => [{ granted, why, held: row?.id ?? null, job: row?.job_id ?? null }];
	const rule = (place: unknown) => db.tables.ghl_workflow_paid.find((r) => r.company_id === a.p_company && r.location_id === place);
	const agency = rule("");
	if (!agency) return say(false, "off");
	const same = rows.find((r) => r.id === a.p_id);
	if (same) return say(is(same, "held"), is(same, "held") ? "ok" : "ended", same);
	const here = rows.filter((r) => r.location_id === a.p_location);
	const [twin] = here
		.filter((r) => a.p_call_key && r.company_id === a.p_company && r.call_key === a.p_call_key && !is(r, "released") && (is(r, "held") || ms(r.created_at) > now - 10 * MIN))
		.sort((x, y) => ms(y.created_at) - ms(x.created_at));
	if (twin) return say(true, "repeat", twin);
	if (!agency.cap_micros || !(rule(a.p_location)?.allowed ?? agency.allowed)) return say(false, "off");
	if (sooner(here.filter((r) => ofStep(r) && is(r, "owed")), now)) return say(false, "owed");
	if (here.filter((r) => is(r, "held")).length >= Number(a.p_waiting_max)) return say(false, "busy");
	const today = here.filter((r) => ofStep(r) && ms(r.created_at) > now - DAY);
	const failed = today.filter((r) => is(r, "released") && r.ran).length;
	if (failed >= Number(a.p_failed_max) && failed >= today.filter((r) => is(r, "due", "sending", "charged", "owed")).length) return say(false, "failing");
	const cost = Number(a.p_unit_micros) * Number(a.p_units);
	const agencys = rows.filter((r) => r.company_id === a.p_company && ofStep(r));
	if (micros(agencys.filter((r) => is(r, "held", "due", "sending", "owed"))) + cost > Number(a.p_unpaid_max)) return say(false, "unpaid");
	const month = ms(`${new Date(now).toISOString().slice(0, 7)}-01`);
	if (micros(agencys.filter((r) => is(r, "held", "due", "sending", "owed", "charged") && ms(r.created_at) >= month)) + cost > Number(agency.cap_micros)) return say(false, "cap");
	const row = paidRun({
		id: a.p_id, company_id: a.p_company, location_id: a.p_location, user_id: a.p_user, action: a.p_action, machine: a.p_machine, ai: a.p_ai, call_key: a.p_call_key,
		unit_micros: a.p_unit_micros, units: a.p_units, meter_id: a.p_meter,
	});
	rows.push(row);
	return say(true, "ok", row);
}

/** hold_workflow_run */
function holdRun(db: FakeTables, a: Row) {
	const answer = holdStep(db, a);
	const own = db.tables.paid_runs.find((r) => r.id === a.p_id && is(r, "held") && !r.job_id);
	if (own) Object.assign(own, { minute_micros: a.p_minute, least_micros: a.p_least, machine_on: a.p_machine_on, ai_on: a.p_ai_on });
	return answer;
}

/** paid_account_load */
function accountLoad(db: FakeTables) {
	const began = ms(`${new Date().toISOString().slice(0, 7)}-01`);
	const load = new Map<string, { open: number; runs: number }>();
	/** When the account that has this name now was connected. */
	const since = (account: unknown) => {
		const own = db.tables.ghl_workflow_backends?.find((b) => b.company_id === "house" && account === `${b.provider}${b.key_id ? `:${b.key_id}` : ""}`);
		return own?.created_at ? ms(own.created_at) : Number.NEGATIVE_INFINITY;
	};
	for (const r of db.tables.paid_runs) {
		for (const [account, machine] of [[r.machine_on, true], [r.ai_on, false]] as const) {
			if (!account || (!is(r, "held") && ms(r.created_at) < began)) continue;
			const of = load.get(String(account)) ?? { open: 0, runs: 0 };
			if (machine && is(r, "held")) of.open += 1;
			if (ms(r.created_at) >= Math.max(began, since(account)) && (!is(r, "released") || r.ran)) of.runs += 1;
			load.set(String(account), of);
		}
	}
	return [...load].map(([account, of]) => ({ account, ...of }));
}

/** paid_run_standing */
function standing(r: Row, now: number): "going" | "unknown" | "paid" | "over" {
	if (is(r, "held")) return "going";
	if (is(r, "sending")) return !r.error && ms(r.sent_at) > now - 10 * MIN ? "going" : "unknown";
	return is(r, "charged") ? "paid" : "over";
}

/** end_stopped_paid_runs */
function endStopped(db: FakeTables, way: unknown, now: number): void {
	for (const r of db.tables.paid_runs) {
		if (r.way !== way || !is(r, "held") || r.job_id || ms(r.created_at) >= now - 30 * MIN) continue;
		const updated_at = new Date(ms(r.created_at) + 30 * MIN).toISOString();
		Object.assign(r, { status: "released", ran: Number(r.ai_output) > 0 || Number(r.ai_open) > 0, error: "The run did not finish.", updated_at });
	}
}

/** paid_way_runs */
function wayRuns(db: FakeTables, way: unknown, since: number, now: number) {
	return db.tables.paid_runs.flatMap((r) => {
		const stands = standing(r, now);
		const costNothing = !r.ran && !(Number(r.attempts) > 0);
		if (r.way !== way || ms(r.created_at) <= since || (stands === "over" && (costNothing || r.counts_for === "nobody"))) return [];
		const ended = ms(stands === "paid" ? (r.charged_at ?? r.updated_at) : (r.sent_at ?? r.updated_at));
		return [{ r, stands: stands === "going" || stands === "paid" ? stands : "lost", forAll: (r.counts_for ?? "all") === "all", started: ms(r.created_at), ended }];
	});
}

/** too_many_lost_runs */
const tooMany = (lost: number, paid: number, most: unknown) => lost >= Number(most) && lost >= paid;

function holdSold(db: FakeTables, a: Row): string {
	const now = Date.now();
	const same = db.tables.paid_runs.find((r) => r.id === a.p_id);
	if (same) return is(same, "held") ? "ok" : "repeat";
	if (db.tables.paid_runs.some((r) => r.way === a.p_way && r.call_key === a.p_payment)) return "repeat";
	endStopped(db, a.p_way, now);
	const today = wayRuns(db, a.p_way, now - DAY, now);
	const theirs = today.filter((w) => w.r.payer === a.p_payer);
	const many = (of: typeof today, stands: string) => of.filter((w) => w.stands === stands).length;
	if (many(theirs, "going") >= Number(a.p_open_max)) return "busy";
	if (tooMany(many(theirs, "lost"), many(theirs, "paid"), a.p_lost_max)) return "unpaid";
	if (tooMany(today.filter((w) => w.forAll && w.stands !== "paid").length, many(today, "paid"), a.p_lost_all_max)) return "stopped";
	db.tables.paid_runs.push(paidRun({ id: a.p_id, way: a.p_way, payer: a.p_payer, action: a.p_action, machine: a.p_machine, ai: a.p_ai, call_key: a.p_payment, unit_micros: a.p_unit_micros, units: a.p_units }));
	return "ok";
}

/** hold_paid_order */
function holdOrder(db: FakeTables, a: Row): string {
	const answer = holdSold(db, a);
	const own = answer === "ok" && db.tables.paid_runs.find((r) => r.id === a.p_id);
	if (own) own.fee_micros = a.p_fee_micros;
	return answer;
}

/** paid_way_state */
function wayState(db: FakeTables, a: Row) {
	const now = Date.now();
	endStopped(db, a.p_way, now);
	const runs = wayRuns(db, a.p_way, now - 2 * DAY, now)
		.filter((w) => w.forAll || w.stands === "paid")
		.map((w) => ({ stands: w.stands, from: w.stands === "going" ? now : Math.min(w.ended, w.started + DAY), to: w.started + DAY }));
	const many = (stands: string, at?: number) => runs.filter((w) => w.stands === stands && (at === undefined ? w.to > now : w.from <= at && at < w.to)).length;
	const [lost, going, paid] = [many("lost"), many("going"), many("paid")];
	const openAt = (at: number) => !tooMany(many("lost", at) + many("going", at), many("paid", at), a.p_lost_max);
	const moments = [...new Set(runs.flatMap((w) => [w.from, w.to]))].sort((x, y) => x - y);
	const wasOpen = moments.filter((at) => at <= now && openAt(at)).at(-1) ?? Number.NEGATIVE_INFINITY;
	const alone = tooMany(lost, paid, a.p_lost_max);
	const iso = (at: number | undefined) => (!alone || at === undefined ? null : new Date(at).toISOString());
	return [{ lost, going, paid, closed: tooMany(lost + going, paid, a.p_lost_max), since: iso(moments.find((at) => at > wasOpen)), until: iso(moments.find((at) => at > now && openAt(at))) }];
}

function openWay(db: FakeTables, a: Row): null {
	const now = Date.now();
	endStopped(db, a.p_way, now);
	for (const w of wayRuns(db, a.p_way, now - DAY, now)) if (w.stands === "lost" && w.forAll) w.r.counts_for = "payer";
	return null;
}

function runOf(db: FakeTables, a: Row) {
	const now = Date.now();
	endStopped(db, a.p_way, now);
	return db.tables.paid_runs.filter((r) => r.way === a.p_way && r.call_key === a.p_payment).map((r) => ({ id: r.id, standing: standing(r, now), error: r.error }));
}

function settleRun(db: FakeTables, a: Row): true | null {
	const r = db.tables.paid_runs.find((row) => row.id === a.p_id && row.way !== "highlevel");
	if (!r || standing(r, Date.now()) !== "unknown") return null;
	Object.assign(r, { status: a.p_paid ? "charged" : "released", charged_at: a.p_paid ? r.sent_at : null, ran: !a.p_paid, error: a.p_note, updated_at: new Date().toISOString() });
	return true;
}

export function playPaidRuns(db: FakeTables): void {
	db.rpc.hold_workflow_run = (a) => holdRun(db, a);
	db.rpc.paid_account_load = () => accountLoad(db);
	db.rpc.charge_workflow_run = (a) => chargeRun(db, a);
	db.rpc.workflow_paid_month = (a) => paidMonth(db, a);
	db.rpc.hold_paid_run = (a) => holdSold(db, a);
	db.rpc.hold_paid_order = (a) => holdOrder(db, a);
	db.rpc.paid_way_state = (a) => wayState(db, a);
	db.rpc.open_paid_way = (a) => openWay(db, a);
	db.rpc.paid_run_of = (a) => runOf(db, a);
	db.rpc.settle_paid_run = (a) => settleRun(db, a);
}
