import { applyStoredSettings } from "@/lib/settings/store";
import { getServiceSupabase } from "@/lib/supabase/service";
import { highLevelPaymentsConfig } from "../config";
import { sweepHighLevelOrders } from "../orders";

/**
 * The 10-minute sweep behind GET /api/cron/highlevel-payments-sweep: read back
 * every pending HighLevel order of the last 30 days and report what its
 * invoice says, for buyers who paid after closing the checkout. The route
 * file runs the CRON_SECRET guard before calling this. Does nothing where
 * HighLevel payments are not set up.
 */
const BUDGET_MS = 240_000;

/**
 * The sweep itself, for the upkeep pass (lib/fleet/scheduled-upkeep.ts, every
 * 10 minutes): null where HighLevel payments are not set up. Throws what the
 * sweep throws.
 */
export async function sweepHighLevelPaymentsNow(budgetMs: number): Promise<{ checked: number; changed: number; failed: number } | null> {
	await applyStoredSettings();
	const config = highLevelPaymentsConfig();
	if (!config) return null;
	return sweepHighLevelOrders(getServiceSupabase(), config, { budgetMs });
}

export async function runHighLevelPaymentsSweep(): Promise<Response> {
	await applyStoredSettings();
	const config = highLevelPaymentsConfig();
	if (!config) return Response.json({ ok: true, skipped: "not set up" });
	try {
		const run = await sweepHighLevelOrders(getServiceSupabase(), config, { budgetMs: BUDGET_MS });
		return Response.json({ ok: true, ...run });
	} catch (err) {
		console.error("[highlevel-payments-sweep] failed", err);
		return Response.json({ error: "Sweep failed" }, { status: 500 });
	}
}
