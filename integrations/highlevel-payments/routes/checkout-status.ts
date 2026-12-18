import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getEntitlements } from "@/lib/plan/entitlements-read";
import { applyStoredSettings } from "@/lib/settings/store";
import { getServiceSupabase } from "@/lib/supabase/service";
import { highLevelPaymentsConfig } from "../config";
import { readHighLevelOrder, reconcileHighLevelOrder } from "../orders";

/**
 * POST /api/highlevel-payments/checkout/status — `{ orderId }` →
 * `{ status, invoiceUrl, features? }`.
 *
 * The button asks this every few seconds while the buyer pays in HighLevel's
 * tab. Each call reads the invoice back from HighLevel and reports it to core,
 * so a paid invoice unlocks the purchase here and then. `status` is pending,
 * paid, refunded, voided or mismatch; `features` comes with paid.
 */
export async function POST(request: AppRequest): Promise<Response> {
	await applyStoredSettings();
	const config = highLevelPaymentsConfig();
	if (!config) return Response.json({ error: "HighLevel payments are not set up here" }, { status: 503 });
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let orderId = "";
	try {
		const body = (await request.json()) as { orderId?: unknown };
		orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
	} catch {
		// Handled below.
	}
	if (!orderId) return Response.json({ error: "orderId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		const row = await readHighLevelOrder(supabase, orderId);
		if (!row) return Response.json({ error: "No such order" }, { status: 404 });
		if (row.user_id !== userId) return Response.json({ error: "This order belongs to another account" }, { status: 403 });
		const { result, invoiceUrl } = await reconcileHighLevelOrder(supabase, config, row);
		const status = result === "skipped" ? "pending" : result;
		if (status !== "paid") return Response.json({ status, invoiceUrl });
		const e = await getEntitlements(userId, supabase);
		return Response.json({ status, invoiceUrl, features: e.features });
	} catch (err) {
		console.error("[highlevel-payments/checkout/status] failed", err);
		return Response.json({ error: "Could not read the invoice from HighLevel" }, { status: 502 });
	}
}
