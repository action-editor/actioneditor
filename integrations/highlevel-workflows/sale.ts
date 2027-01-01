/**
 * Whether the runs of a way other than HighLevel's (lib/site/paid-ways.ts) can be sold right now, and for how
 * much. What a buyer is quoted, the documents that offer the runs and /admin all go by this answer, so none of
 * them offers what another refuses. Server only.
 *
 * What it reads of the database is kept for a moment, so that not every request without a payment costs a read.
 * The sale itself does not go by it: hold_paid_run looks again before a run starts (lib/site/paid-runs.ts).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getPaymentMethod } from "@/lib/payments/methods";
import { type PaidWayState, paidWayState } from "@/lib/site/paid-runs";
import { OTHER_WAYS, wayPrice } from "@/lib/site/paid-ways";
import { refreshSiteSettings, siteSettings, siteSettingsLoaded } from "@/lib/site/settings";
import type { WorkflowPriceKey } from "@/lib/site/workflow-paid";
import { type PricedStep, stepJobs, stepParts, stepPriceKeys } from "@/lib/site/workflow-price-table";
import { loadHouse } from "./backend-store";
import { partsBegunSoon } from "./house";

/** Why a run is not sold right now: the first of these that is so. */
export type NotSold =
	/** The settings or the database could not be read. */
	| "unread"
	/** It has no price in this way. */
	| "unpriced"
	/** What takes the payments is not set up. */
	| "payment"
	/** The database is older than paid runs. */
	| "older"
	/** It runs on this site's machines, whose work is signed with GHL_WORKFLOW_ACTION_SECRET, and that is not set. */
	| "secret"
	/** It needs this site's AI or its machines, and no account of it can begin one that is sold in this way now. */
	| "house"
	/** Too many runs were lost (PaidRunLimits `lostAll`). */
	| "closed"
	/** The same, only because of the runs that go on at this moment. */
	| "busy";

export interface RunSale {
	/** What it costs (a translation: for each language). Null: it has no price in this way. */
	micros: number | null;
	/** Null: it can be sold. */
	not: NotSold | null;
}

export interface WaySale {
	/** Whether a payment can be taken in this way. */
	ready: boolean;
	runs: Partial<Record<PricedStep, RunSale>>;
	/** What each order costs once beside its run: the price of a workflow run itself, which such an order pays within its one price. 0: nothing. */
	feeMicros: number;
	/** The way's runs of the last 24 hours. Null: not looked at, because nothing can be sold there anyway, or not read. */
	state: PaidWayState | null;
}

/** `has`: the parts of a run that an account of this site's can begin now. */
type Read = { at: number; has: ReadonlySet<WorkflowPriceKey> | null; state: PaidWayState | "older" | null };

/** How long what was read is gone by. */
const KEPT_MS = 15_000;
const kept = new Map<string, Read>();

/** Forget what was read (tests). */
export function forgetWaySales(): void {
	kept.clear();
}

async function readWay(way: string, runs: readonly PricedStep[], database: () => SupabaseClient): Promise<Read> {
	const read = async <T>(what: (supabase: SupabaseClient) => Promise<T>): Promise<T | null> => {
		try {
			return await what(database());
		} catch (e) {
			console.warn(`[highlevel-workflows] not known whether runs can be sold over ${way}:`, e instanceof Error ? e.message : e);
			return null;
		}
	};
	const [has, state] = await Promise.all([
		read(async (supabase) => partsBegunSoon(supabase, await loadHouse(supabase, way), runs.flatMap(stepJobs))),
		read((supabase) => paidWayState(supabase, way)),
	]);
	const now: Read = { at: Date.now(), has, state };
	kept.set(way, now);
	return now;
}

/** `database`: made only when it has to be read. `fresh`: not from what was read a moment ago. Never throws. */
export async function waySale(way: string, database: () => SupabaseClient, fresh = false): Promise<WaySale> {
	await refreshSiteSettings();
	const entry = OTHER_WAYS.find((w) => w.id === way);
	const runs = entry?.runs ?? [];
	const { workflowPaidWays: ways, workflowPaidPrices: prices, workflowPaidAiSteps: aiSteps, workflowPaidRunMicros } = siteSettings();
	const priced = runs.map((run) => ({ run, micros: wayPrice(way, run, { ways, prices, aiSteps }) }));
	const ready = !!entry && getPaymentMethod(entry.integration)?.configured(process.env) === true;
	const looked = ready && priced.some((p) => p.micros !== null);
	const last = kept.get(way);
	const read = !looked ? null : last && !fresh && Date.now() - last.at < KEPT_MS ? last : await readWay(way, runs, database);
	const state = read?.state === "older" ? null : (read?.state ?? null);
	const not = (run: PricedStep, micros: number | null): NotSold | null => {
		if (!siteSettingsLoaded()) return "unread";
		if (micros === null) return "unpriced";
		if (!ready) return "payment";
		if (read?.state === "older") return "older";
		if (stepParts(run, aiSteps).machine && !process.env.GHL_WORKFLOW_ACTION_SECRET) return "secret";
		const has = read?.has;
		if (!has || !state) return "unread";
		if (!stepPriceKeys(run, aiSteps).every((part) => has.has(part))) return "house";
		if (state.since) return "closed";
		return state.closed ? "busy" : null;
	};
	return { ready, runs: Object.fromEntries(priced.map(({ run, micros }) => [run, { micros, not: not(run, micros) }])), feeMicros: workflowPaidRunMicros ?? 0, state };
}
