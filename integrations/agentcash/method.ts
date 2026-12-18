import type { CatalogEntry } from "@/lib/payments/catalog";
import type { PaymentMethod, SaleMode } from "@/lib/payments/types";
import { agentCashConfigured } from "./config";

/** The `provider` AgentCash's payment rows carry. */
export const AGENTCASH = "agentcash";

/**
 * AgentCash as a payment method (lib/payments): USDC on Base over x402 (or
 * MPP), from a browser wallet or an agent's AgentCash wallet, through
 * `POST /api/agent/checkout` (checkout-routes.ts). A stablecoin payment cannot
 * be pulled again next month, so a monthly plan is sold as a prepaid month and
 * a one-time product once. Nothing renews and there is nothing to cancel.
 */
export const agentCashPaymentMethod: PaymentMethod = {
	id: AGENTCASH,
	label: "USDC",
	configured: (env) => agentCashConfigured(env),
	sells(entry: CatalogEntry): SaleMode | null {
		// Its routes price from the fixed catalog only; a site owner's access product is sold by card or PayPal.
		if (entry.key === "ACCESS") return null;
		return entry.kind === "one_time" ? "one_time" : "prepaid";
	},
};
