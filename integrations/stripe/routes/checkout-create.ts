import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { saleEntry } from "@/lib/access/store";
import { stripePaymentMethod } from "../method";
import { rememberReferrer } from "@/lib/affiliates/store";
import { guestCheckoutEmail, guestCheckoutUserEmail } from "@/lib/payments/guest-checkout";
import { getServiceSupabase } from "@/lib/supabase/service";
import { createCheckoutSession } from "../api";
import { applyStoredSettings } from "@/lib/settings/store";

/**
 * POST /api/stripe/checkout/create — `{ productId }` → `{ clientSecret, sessionId }`.
 *
 * The Stripe button calls this to open Checkout inside the sheet. The session
 * is made on our side: the amount comes from the catalog, never the browser,
 * and the signed-in account rides on it, which the webhook later maps the
 * payment back to.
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
	if (!entry || !stripePaymentMethod.sells(entry)) return Response.json({ error: "Not a product on sale" }, { status: 400 });

	// Who referred this buyer, from their referral cookie (lib/affiliates), before the payment.
	if (entry.key === "ACCESS") await rememberReferrer(userId, request.headers.get("cookie"));
	// Prefill the form with the account's address; a placeholder address is left out.
	const email = guestCheckoutEmail(await guestCheckoutUserEmail(getServiceSupabase(), userId).catch(() => null));
	try {
		const session = await createCheckoutSession({
			userId,
			productId,
			// An access product is the site owner's own: its name as they wrote it.
			name: entry.key === "ACCESS" || entry.name === "Action Editor" ? entry.name : `Action Editor ${entry.name}`,
			amount: entry.amount,
			currency: entry.currency,
			recurring: entry.kind === "subscription",
			email,
		});
		if (!session.client_secret) throw new Error("Stripe returned a session with no client secret");
		return Response.json({ clientSecret: session.client_secret, sessionId: session.id });
	} catch (err) {
		console.error("[stripe/checkout/create] failed", err);
		return Response.json({ error: "Could not start the card checkout" }, { status: 502 });
	}
}
