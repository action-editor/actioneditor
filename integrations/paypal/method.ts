import type { CatalogEntry } from "@/lib/payments/catalog";
import type { PaymentMethod, SaleMode } from "@/lib/payments/types";
import { cancelSubscription, PayPalApiError } from "./api";
import { PAYPAL } from "./events";
import { paypalManageUrl, paypalPlanIdForProduct } from "./plans";

/**
 * PayPal as a payment method (lib/payments): monthly plans as PayPal
 * subscriptions on the plans in `PUBLIC_PAYPAL_PLAN_*`, one-time
 * purchases as PayPal orders.
 */
export const paypalPaymentMethod: PaymentMethod = {
	id: PAYPAL,
	label: "PayPal",
	configured: (env) => Boolean(env.PUBLIC_PAYPAL_CLIENT_ID?.trim() && env.PAYPAL_CLIENT_SECRET?.trim()),
	sells(entry: CatalogEntry): SaleMode | null {
		if (entry.kind === "one_time") return "one_time";
		return paypalPlanIdForProduct(entry.productId) ? "subscription" : null;
	},
	async cancelSubscription(sub, reason) {
		try {
			await cancelSubscription(sub.id, reason);
		} catch (err) {
			// Already cancelled on PayPal's side: PayPal answers 422; the caller records it.
			if (!(err instanceof PayPalApiError && err.status === 422)) throw err;
		}
	},
	manageUrl: () => paypalManageUrl(),
};
