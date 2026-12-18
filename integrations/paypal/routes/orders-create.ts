import type { AppRequest } from "@/src/web/http";
import { startPayPalOrder } from "../orders";
import { getServiceSupabase } from "@/lib/supabase/service";
import { saleEntry } from "@/lib/access/store";
import { rememberReferrer } from "@/lib/affiliates/store";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { applyStoredSettings } from "@/lib/settings/store";


/**
 * POST /api/paypal/orders/create — `{ productId }` → `{ id }` for a one-time
 * purchase. The amount comes from our catalog, never the
 * browser; `custom_id` carries the buyer, `reference_id` the product. A
 * pending `payment_orders` row keeps what was asked for: the capture route and
 * the webhook grant only an order that has one and still matches it.
 */
export async function POST(request: AppRequest): Promise<Response> {
	// Keys entered on the setup page (lib/settings/store.ts); nothing to do when they are environment variables.
	await applyStoredSettings();
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let productId = "";
	try {
		const body = (await request.json()) as { productId?: unknown };
		productId = typeof body.productId === "string" ? body.productId : "";
	} catch {
		// Handled below.
	}
	// The fixed catalog, or a site owner's access product on sale (lib/access).
	const entry = await saleEntry(productId);
	if (!entry || entry.kind !== "one_time") {
		return Response.json({ error: "Not a one-time product" }, { status: 400 });
	}
	// Who referred this buyer, from their referral cookie (lib/affiliates), before the payment.
	if (entry.key === "ACCESS") await rememberReferrer(userId, request.headers.get("cookie"));
	try {
		const order = await startPayPalOrder(getServiceSupabase(), { userId, entry });
		return Response.json({ id: order.id, status: order.status });
	} catch (err) {
		console.error("[paypal/orders/create] failed", err);
		return Response.json({ error: "Could not start the PayPal order" }, { status: 502 });
	}
}
