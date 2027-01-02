/**
 * Starting a paid step: what must be true before it runs, its price put aside, and the job it waits for
 * written on its row. Server only. The rules and texts are in paid.ts; what becomes of the run once its
 * job ended is in settle.ts.
 *
 * A read that failed refuses the step: a guess would charge somebody, or run for nothing.
 */

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getValidLocationToken, renewLocationToken } from "@/lib/ghl";
import { ghlAppId } from "@/lib/ghl/webhook-event";
import { cancelOwnedMcpJob } from "@/lib/mcp/job-cancel";
import { siteUrl } from "@/lib/site/app-origin";
import { accountRef } from "@/lib/site/paid-accounts";
import { refreshSiteSettings, siteSettings, siteSettingsLoaded } from "@/lib/site/settings";
import type { WorkflowPrices } from "@/lib/site/workflow-paid";
import { type AiSteps, meterOfAction, pricesInUse } from "@/lib/site/workflow-price-table";
import { isClonedVoiceId } from "@/lib/tts/cloned-voice-ids";
import { loadHouse } from "./backend-store";
import { type BackendRow, forwardingSite, type KindPick, type WorkKind } from "./backends";
import { hasFunds } from "./billing";
import { chooseHouseMachine, hasCard } from "./house";
import { type ActionCall, text } from "./logic";
import {
	anyPaidOffer,
	housePicks,
	houseReady,
	PAID_FAILURES,
	PAID_REFUSALS,
	paidKinds,
	type PaidOffers,
	type PaidParts,
	paidQuote,
	type PaidRefusal,
	pickHouse,
} from "./paid";
import { callKeyOf, holdCharge, loadPaidRule, paidMonth, putChargeJob, readCharge, releaseCharge } from "./paid-store";
import type { LocationAccounts } from "./store";

/** What a test puts in place of HighLevel. */
export interface PaidRunDeps {
	fetch?: typeof fetch;
	/** The token of a location's connection, by ghl_locations.id. */
	token?: (locationRowId: string) => Promise<string>;
	/** A new one from its agency's connection, or null. */
	renew?: (locationRowId: string) => Promise<string | null>;
	appId?: string;
	/** How long a call made twice waits for what the first one answers (actions.ts). */
	firstAnswerMs?: number;
}

// ── What this site offers ───────────────────────────────────────────────────

interface PaidSite {
	appId: string;
	/** Those that count (pricesInUse). */
	prices: WorkflowPrices;
	aiSteps: AiSteps;
	unpaidMicros: number;
}

/** What the site's owner set for paid runs, or null when they are off or something is missing. Throws when it cannot be read. */
async function paidSite(deps: PaidRunDeps = {}): Promise<PaidSite | null> {
	await refreshSiteSettings();
	// By the defaults, which are all a new server has until its first read, paid runs are off.
	if (!siteSettingsLoaded()) throw new Error("the site's settings could not be read");
	const site = siteSettings();
	const appId = deps.appId ?? ghlAppId();
	const prices = pricesInUse(site.workflowPaidPrices, site);
	if (!site.workflowPaid || !prices || !appId) return null;
	return { appId, prices, aiSteps: site.workflowPaidAiSteps, unpaidMicros: site.workflowPaidUnpaidMicros };
}

/**
 * What can be paid for: priced, and with something of this site's to run on. `now`: what a run could start
 * on this moment, so not an account that reached its limit for the month; a step's choices still name those.
 * `action`: for that one alone (anyPaidOffer).
 */
async function offersOf(supabase: SupabaseClient, site: PaidSite, now = false, action?: string): Promise<PaidOffers> {
	return anyPaidOffer(site.prices, site.aiSteps, houseReady(await loadHouse(supabase), now), action);
}

/** The paid choices a location's steps show, or null for none. `action`: those of that step. Throws when something cannot be read. */
export async function paidChoicesAt(supabase: SupabaseClient, companyId: string | null, locationId: string, rows: readonly BackendRow[], action?: string): Promise<PaidOffers | null> {
	// A location with an Action Editor site of its own runs every step there.
	if (!companyId || forwardingSite(rows)) return null;
	const site = await paidSite();
	if (!site) return null;
	const rule = await loadPaidRule(supabase, companyId, locationId);
	return rule?.on ? offersOf(supabase, site, false, action) : null;
}

/** Paid runs as the HighLevel settings page shows them. */
export interface PaidRunsView {
	/** Whether a step at this location may choose a paid run now. */
	on: boolean;
	/** The agency's switch for all its locations. */
	agencyOn: boolean;
	/** This location's own switch; null: it follows the agency. */
	here: boolean | null;
	/** The public price page. */
	pricesUrl: string;
	/** What the site has to offer now. */
	offers: PaidOffers;
	/** For the agency's admins only. */
	money?: { capMicros: number | null; spentMicros: number; owedMicros: number; prices: WorkflowPrices; aiSteps: AiSteps };
}

/** Null: not offered on this site, a location without an agency, or one whose steps run on an Action Editor site of its own. */
export async function loadPaidView(supabase: SupabaseClient, at: { companyId: string | null; locationId: string; admin: boolean; forwards: boolean }): Promise<PaidRunsView | null> {
	if (!at.companyId || at.forwards) return null;
	const site = await paidSite();
	const rule = site && (await loadPaidRule(supabase, at.companyId, at.locationId));
	if (!site || !rule) return null;
	const [offers, month] = await Promise.all([offersOf(supabase, site, true), at.admin ? paidMonth(supabase, at.companyId) : null]);
	return {
		on: rule.on,
		agencyOn: rule.agencyOn,
		here: rule.here,
		pricesUrl: siteUrl("/ext/workflow-prices"),
		offers,
		...(month ? { money: { capMicros: rule.capMicros, spentMicros: month.spentMicros, owedMicros: month.owedMicros, prices: site.prices, aiSteps: site.aiSteps } } : {}),
	};
}

// ── Starting one ────────────────────────────────────────────────────────────

/** A paid step that may run: its price is put aside. */
export interface PaidRun {
	/** The run's row (paid_runs). */
	id: string;
	/** The job of the same call's run before this one: nothing is to be started. */
	jobId: string | null;
	/** The same call made before put the price aside, and may still be starting its job. */
	repeat: boolean;
	/** This site's own connections for the paid kinds of work. */
	picks: KindPick[];
	/** The step's input as the price covers it. */
	data: Record<string, unknown>;
}

export interface PaidStop {
	branch: "limit_reached" | "failed";
	reason: string;
}

/** A step that has nothing to do, such as a translation into the language the text is in: it costs nothing. */
export interface PaidNothing {
	nothingToDo: true;
}

export async function startPaidRun(
	supabase: SupabaseClient,
	step: { action: string; kinds: readonly WorkKind[]; parts: PaidParts; call: ActionCall; location: LocationAccounts; userId: string; forwarded: boolean },
	deps: PaidRunDeps = {},
): Promise<PaidRun | PaidStop | PaidNothing> {
	const no = (why: PaidRefusal): PaidStop => ({ branch: "limit_reached", reason: PAID_REFUSALS[why] });
	const { companyId, locationRowId } = step.location;
	try {
		const site = await paidSite(deps);
		if (!site) return no("notOffered");
		if (step.forwarded) return no("forwarded");
		if (!companyId || !locationRowId) return no("noAgency");
		const quote = paidQuote(step.action, step.kinds, step.parts, step.call.data, { ...site, meter: meterOfAction(step.action, siteSettings()) });
		if ("refusal" in quote) return { branch: "limit_reached", reason: quote.refusal };
		const house = pickHouse(step.action, step.parts, site.aiSteps, await loadHouse(supabase));
		if ("refusal" in house) return { branch: "limit_reached", reason: house.refusal };
		const cloned = step.action === "narrate" && isClonedVoiceId(text(step.call.data.voiceId));
		const machines = cloned ? house.machines.filter((m) => hasCard(m)) : house.machines;
		if (cloned && machines.length === 0) return no("noMachines");
		const rule = await loadPaidRule(supabase, companyId, step.call.locationId);
		if (!rule) return no("notOffered");
		if (!rule.on) return no("off");
		if (quote.units === 0) return { nothingToDo: true };
		const funds = await fundsAt(locationRowId, deps);
		if (funds !== "yes") return funds === "unknown" ? { branch: "failed", reason: PAID_FAILURES.funds } : no(funds);
		// Last, because it goes by what the accounts have to do right now.
		const machine = await chooseHouseMachine(supabase, machines);
		const writer = house.ai[0] ?? null;
		const held = await holdCharge(supabase, {
			id: randomUUID(),
			companyId,
			locationId: step.call.locationId,
			userId: step.userId,
			action: step.action,
			parts: step.parts,
			unitMicros: quote.unitMicros,
			units: quote.units,
			minute: quote.minute,
			machineOn: machine && accountRef(machine.provider, machine.keyId),
			aiOn: writer && accountRef(writer.provider, writer.keyId),
			meterId: quote.meterId,
			callKey: callKeyOf(step.action, step.call),
			unpaidMaxMicros: site.unpaidMicros,
		});
		if (!held.granted) return no(held.why);
		return { id: held.id, jobId: held.jobId, repeat: held.repeat, picks: housePicks(paidKinds(step.kinds, step.parts), machine, writer), data: quote.data };
	} catch (e) {
		console.warn("[highlevel-workflows] paid run not started:", e instanceof Error ? e.message : e);
		return { branch: "failed", reason: PAID_FAILURES.unread };
	}
}

/** Until when a location's wallet is taken to have funds, by ghl_locations.id: a list of contacts asks once a minute. */
const funded = new Map<string, number>();
const FUNDED_MS = 60_000;
/** Until when a location's token is not renewed again to ask it, by ghl_locations.id. */
const renewed = new Map<string, number>();
const RENEWED_MS = 10 * 60_000;

/** Note a time by location, in a map that does not grow without end. */
function noteUntil(map: Map<string, number>, id: string, until: number): void {
	if (map.size > 5_000) map.clear();
	map.set(id, until);
}

/** Whether the wallet HighLevel bills for a location can be charged now. A token from before the permission to charge is renewed first, when its agency has allowed it since. */
export async function fundsAt(locationRowId: string, deps: Pick<PaidRunDeps, "fetch" | "token" | "renew">): Promise<"yes" | "noFunds" | "reinstall" | "notConnected" | "unknown"> {
	const now = Date.now();
	if ((funded.get(locationRowId) ?? 0) > now) return "yes";
	let token: string;
	try {
		token = await (deps.token ?? getValidLocationToken)(locationRowId);
	} catch (e) {
		// Linked to an account without the app being installed there.
		return /placeholder/i.test(e instanceof Error ? e.message : "") ? "notConnected" : "unknown";
	}
	let has = await hasFunds(token, deps.fetch);
	if ((has === "not_allowed" || has === "not_accepted") && (renewed.get(locationRowId) ?? 0) <= now) {
		// The agency may have installed the app again since: a location keeps the permissions its token was made with.
		noteUntil(renewed, locationRowId, now + RENEWED_MS);
		const next = await (deps.renew ?? ((id) => renewLocationToken(id, "charges.write")))(locationRowId).catch(() => null);
		if (next) has = await hasFunds(next, deps.fetch);
	}
	if (has === "yes") noteUntil(funded, locationRowId, now + FUNDED_MS);
	// Too many calls at this moment says nothing of the wallet; the charge itself is what counts.
	return has === "yes" || has === "busy" ? "yes" : has === "no" ? "noFunds" : has === "not_allowed" ? "reinstall" : "unknown";
}

// ── Keeping its row in step ─────────────────────────────────────────────────

/** Do a write that must not be lost up to three times, over two and a half seconds: a database that is away comes back. */
export async function insist<T>(write: () => Promise<T>): Promise<T> {
	for (let tries = 1; ; tries++) {
		try {
			return await write();
		} catch (e) {
			if (tries >= 3) throw e;
			await new Promise((done) => setTimeout(done, tries * tries * 500));
		}
	}
}

/**
 * Write the job a run waits for on its row. Of two equal calls that each started one, the second to
 * write stops its own and waits for the first's. Null: the run was let go meanwhile, and its job stopped.
 */
export async function keepPaidJob(supabase: SupabaseClient, runId: string, job: { id: string; userId: string }): Promise<string | null> {
	if (await insist(() => putChargeJob(supabase, runId, job.id))) return job.id;
	await cancelOwnedMcpJob(supabase, { userId: job.userId, jobId: job.id });
	const row = await readCharge(supabase, runId);
	return row && row.status !== "released" ? row.job_id : null;
}

/**
 * Nothing is charged for a run that did not start, or that ended in the call. Never throws: upkeep lets go
 * of what is left. Of two equal calls only the first, which put the price aside, lets go of it, and not
 * once the second has a job going for it. The answer is that job of the other call's, which goes on, or null.
 */
export async function dropPaidRun(supabase: SupabaseClient, run: Pick<PaidRun, "id" | "repeat">, why: string, job?: { id: string; userId: string }): Promise<string | null> {
	const note = (e: unknown) => {
		console.warn("[highlevel-workflows] paid run", run.id, "not let go:", e instanceof Error ? e.message : e);
		return null;
	};
	if (job) await cancelOwnedMcpJob(supabase, { userId: job.userId, jobId: job.id }).catch(note);
	if (!run.repeat && (await insist(() => releaseCharge(supabase, run.id, { ran: false, why, job: job?.id ?? null })).catch(note))) return null;
	const row = await readCharge(supabase, run.id).catch(note);
	return row && row.status !== "released" && row.job_id !== (job?.id ?? null) ? row.job_id : null;
}

/** A failed run's reason, saying that it cost nothing. `repeat`: the call was made twice and the first one's run may be charged, so that is not said. */
export function unpaidReason(reason: string, repeat = false): string {
	if (repeat) return reason.replace(/\s*Nothing was (run or )?charged\./gi, "");
	return /nothing was (run or )?charged/i.test(reason) ? reason : `${reason.replace(/([^.!?])$/, "$1.")} Nothing was charged.`;
}
