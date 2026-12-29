import type { CatalogEntry } from "@/lib/payments/catalog";
import type { PaymentMethod, SaleMode } from "@/lib/payments/types";
import { cancelSubscriptionAtPeriodEnd, StripeApiError } from "./api";
import { STRIPE } from "./events";

/**
 * Stripe as a payment method (lib/payments): cards through Stripe Checkout.
 * A monthly plan is a Stripe subscription, a one-time product a single
 * payment. The price is the catalog's, sent with each checkout, so every
 * catalog entry is sold without anything set up per plan in Stripe.
 */
export const stripePaymentMethod: PaymentMethod = {
	id: STRIPE,
	label: "Card",
	configured: (env) => Boolean(env.PUBLIC_STRIPE_PUBLISHABLE_KEY?.trim() && env.STRIPE_SECRET_KEY?.trim()),
	sells(entry: CatalogEntry): SaleMode | null {
		// Its checkout charges the price alone.
		if (entry.setupFee) return null;
		return entry.kind === "one_time" ? "one_time" : "subscription";
	},
	async cancelSubscription(sub) {
		try {
			await cancelSubscriptionAtPeriodEnd(sub.id);
		} catch (err) {
			// Already ended on Stripe's side (it answers 400 or 404); the caller records it.
			if (!(err instanceof StripeApiError && (err.status === 400 || err.status === 404))) throw err;
		}
	},
	manageUrl: () => process.env.STRIPE_PORTAL_URL?.trim() || null,
};
