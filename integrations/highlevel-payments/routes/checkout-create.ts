import type { AppRequest } from "@/src/web/http";
import { saleEntry } from "@/lib/access/store";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { guestCheckoutEmail, guestCheckoutRateLimited, guestCheckoutUserEmail } from "@/lib/payments/guest-checkout";
import { applyStoredSettings } from "@/lib/settings/store";
import { getServiceSupabase } from "@/lib/supabase/service";
import { highLevelPaymentsConfig } from "../config";
import { highLevelPaymentMethod } from "../method";
import { startHighLevelOrder } from "../orders";

/**
 * POST /api/highlevel-payments/checkout/create — `{ productId }` →
 * `{ orderId, invoiceUrl }`.
 *
 * Makes the invoice in the operator's HighLevel sub-account at the catalog's
 * price (never one the browser sends) for the signed-in account. `invoiceUrl`
 * is null while HighLevel is still making it: the button then asks
 * ./checkout-status until it has one.
 */
export async function POST(request: AppRequest): Promise<Response> {
	// Keys entered on the setup page (lib/settings/store.ts).
	await applyStoredSettings();
	const config = highLevelPaymentsConfig();
	if (!config) return Response.json({ error: "HighLevel payments are not set up here" }, { status: 503 });
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	// Each call can make an invoice in the operator's HighLevel.
	if (guestCheckoutRateLimited(`hlp:${userId}`, Date.now(), 6)) {
		return Response.json({ error: "Too many checkouts started; try again in a few minutes" }, { status: 429 });
	}
	let productId = "";
	try {
		const body = (await request.json()) as { productId?: unknown };
		productId = typeof body.productId === "string" ? body.productId : "";
	} catch {
		// Handled below.
	}
	// The fixed catalog, or a site owner's access product on sale (lib/access).
	const entry = await saleEntry(productId);
	if (!entry || !highLevelPaymentMethod.sells(entry)) return Response.json({ error: "Not a product on sale here" }, { status: 400 });

	const supabase = getServiceSupabase();
	// The invoice goes to the account's address; a placeholder address cannot take one.
	const email = guestCheckoutEmail(await guestCheckoutUserEmail(supabase, userId).catch(() => null));
	if (!email) return Response.json({ error: "Add an email address to your account to pay by invoice" }, { status: 400 });
	try {
		const started = await startHighLevelOrder(supabase, config, {
			userId,
			entry,
			// An access product is the site owner's own: its name as they wrote it.
			itemName: entry.key === "ACCESS" || entry.name === "Action Editor" ? entry.name : `Action Editor ${entry.name}`,
			email,
		});
		return Response.json(started);
	} catch (err) {
		console.error("[highlevel-payments/checkout/create] failed", err);
		return Response.json({ error: "Could not make the invoice" }, { status: 502 });
	}
}
