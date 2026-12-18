import type { AppRequest } from "@/src/web/http";
import { getEntitlements } from "@/lib/plan/entitlements-read";
import { capturePayPalOrder } from "../orders";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { applyStoredSettings } from "@/lib/settings/store";


/**
 * POST /api/paypal/orders/capture — `{ orderId }` → `{ features }`.
 *
 * Called from the PayPal button's `onApprove`: captures the payment, records
 * the order and unlocks what it bought at once. The capture webhook that
 * follows finds the row already complete. Only an order our server started
 * (../orders.ts) is captured, and only a capture for its price is granted.
 */
export async function POST(request: AppRequest): Promise<Response> {
	// Keys entered on the setup page (lib/settings/store.ts); nothing to do when they are environment variables.
	await applyStoredSettings();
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
	const result = await capturePayPalOrder(supabase, { userId, orderId });
	if (!result.ok) {
		return Response.json(
			{ error: result.error, ...(result.paypalStatus ? { status: result.paypalStatus } : {}) },
			{ status: result.status },
		);
	}
	const order = result.order;
	try {
		const e = await getEntitlements(userId, supabase);
		return Response.json({ features: e.features, status: order.status });
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : "Could not read your plan" },
			{ status: 500 },
		);
	}
}
