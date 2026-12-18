import type { CatalogEntry } from "@/lib/payments/catalog";
import type { PaymentMethod, SaleMode } from "@/lib/payments/types";
import { HIGHLEVEL_PAYMENTS, highLevelPaymentsConfig } from "./config";

/**
 * HighLevel as a payment method (lib/payments): the buyer pays an invoice in
 * the operator's own HighLevel sub-account, through whatever payment provider
 * that sub-account has connected. The price is the catalog's, sent as the
 * invoice's one item, so nothing is set up per product in HighLevel.
 *
 * Stage 1 sells one-time purchases only. Monthly plans come with stage 3, as
 * HighLevel invoice schedules that charge the card of the first invoice.
 */
export const highLevelPaymentMethod: PaymentMethod = {
	id: HIGHLEVEL_PAYMENTS,
	label: "Pay by invoice",
	configured: (env) => highLevelPaymentsConfig(env) !== null,
	sells(entry: CatalogEntry): SaleMode | null {
		return entry.kind === "one_time" ? "one_time" : null;
	},
	manageUrl: () => null,
};
