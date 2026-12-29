import type { AppRequest } from "@/src/web/http";
import { createSubscription } from "../api";
import { saleEntry } from "@/lib/access/store";
import { accessProductUuid } from "@/lib/access/types";
import { paypalPlanForAccessProduct } from "../access-plans";
import { rememberStartedSubscription } from "../events";
import { paypalPlanIdForProduct } from "../plans";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { applyStoredSettings } from "@/lib/settings/store";


function requestOrigin(request: AppRequest): string {
	return request.headers.get("origin") || new URL(request.url).origin;
}

/**
 * POST /api/paypal/subscriptions/create — `{ productId }` → `{ id }`.
 *
 * The PayPal button's `createSubscription` calls this; the subscription is
 * created on our side so `custom_id` carries the signed-in user, and a
 * pending `payment_subscriptions` row keeps the buyer, the product and the
 * price asked for: only a subscription with such a row is ever granted
 * (../events.ts), and only once PayPal shows it bills that price.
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
	// The fixed catalog, or a site owner's product on sale. Its price is what is charged, whatever
	// the PayPal plan was created at.
	const entry = await saleEntry(productId).catch(() => null);
	if (!entry || entry.kind !== "subscription") {
		return Response.json({ error: "Not a subscription product" }, { status: 400 });
	}
	try {
		const planId = accessProductUuid(productId) ? await paypalPlanForAccessProduct(getServiceSupabase(), entry) : paypalPlanIdForProduct(productId);
		if (!planId) {
			return Response.json({ error: "No PayPal plan is configured for this product" }, { status: 400 });
		}
		const origin = requestOrigin(request);
		const sub = await createSubscription({
			planId,
			price: { value: entry.amount, currency: entry.currency },
			setupFee: entry.setupFee,
			customId: userId,
			returnUrl: `${origin}/upgrade`,
			cancelUrl: `${origin}/upgrade`,
		});
		await rememberStartedSubscription(getServiceSupabase(), {
			id: sub.id,
			userId,
			productId,
			planId,
			amount: entry.amount,
			currency: entry.currency,
			setupFee: entry.setupFee,
		});
		return Response.json({ id: sub.id, status: sub.status });
	} catch (err) {
		console.error("[paypal/subscriptions/create] failed", err);
		return Response.json({ error: "Could not start the PayPal subscription" }, { status: 502 });
	}
}
