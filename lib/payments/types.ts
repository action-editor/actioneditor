import type { CatalogEntry } from "@/lib/payments/catalog";
import type { PaymentSubscriptionRow } from "@/lib/payments/status";

/**
 * How a payment method sells one catalog entry:
 *   - `subscription`: it bills monthly on its own until cancelled (PayPal).
 *   - `prepaid`: each payment buys one month; nothing renews (AgentCash).
 *   - `one_time`: a single purchase.
 */
export type SaleMode = "subscription" | "prepaid" | "one_time";

/**
 * A way to pay. It lives in
 * integrations/<id>/, takes the money with its own routes and browser button
 * (`integrations/<id>/client.tsx`, `CheckoutButton`), and reports what happened
 * through lib/payments (`reportOrder`, `reportSubscription`,
 * `reportSubscriptionPayment`, `reportPrepaidPeriod`). It never writes the
 * payment tables or the plan itself.
 */
export interface PaymentMethod {
	/** Stored in `payment_*.provider`; named in PAYMENT_METHODS. */
	id: string;
	/** What the buyer sees on its button. */
	label: string;
	/** Its settings are present in this environment (beyond its manifest's `enabledWhen`). */
	configured(env: Record<string, string | undefined>): boolean;
	/** How it sells this entry, or null when it does not. */
	sells(entry: CatalogEntry): SaleMode | null;
	/**
	 * Stop a subscription renewing. Access runs to the end of the paid period
	 * (the caller records `cancelled`). Absent for a method that never renews.
	 * Throws when the provider refuses.
	 */
	cancelSubscription?(sub: PaymentSubscriptionRow, reason: string): Promise<void>;
	/** Where the buyer manages what this method bills, if it has such a page. */
	manageUrl?(): string | null;
}
