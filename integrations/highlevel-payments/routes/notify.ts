import { applyStoredSettings } from "@/lib/settings/store";
import { getServiceSupabase } from "@/lib/supabase/service";
import { highLevelPaymentsConfig } from "../config";
import { sweepHighLevelOrders } from "../orders";

/**
 * POST /api/highlevel-payments/notify — an optional nudge from the operator's
 * own HighLevel workflow (trigger: invoice paid → action: webhook), so a
 * payment is seen before the next sweep.
 *
 * It believes nothing it is sent: it only reads the pending orders' invoices
 * back from HighLevel with the operator's token, so a forged call does no
 * more than an early sweep. At most one run per instance every 15 seconds.
 */
const MIN_GAP_MS = 15_000;
let lastRun = 0;

export async function POST(): Promise<Response> {
	await applyStoredSettings();
	const config = highLevelPaymentsConfig();
	if (!config) return Response.json({ error: "HighLevel payments are not set up here" }, { status: 503 });
	const now = Date.now();
	if (now - lastRun < MIN_GAP_MS) return Response.json({ ok: true, skipped: "ran moments ago" });
	lastRun = now;
	try {
		const run = await sweepHighLevelOrders(getServiceSupabase(), config, { budgetMs: 20_000, limit: 25 });
		return Response.json({ ok: true, ...run });
	} catch (err) {
		console.error("[highlevel-payments/notify] failed", err);
		return Response.json({ error: "Read-back failed" }, { status: 500 });
	}
}
