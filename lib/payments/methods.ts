import { agentCashPaymentMethod } from "@/integrations/agentcash";
import { isIntegrationEnabled } from "@/integrations";
import { highLevelPaymentMethod } from "@/integrations/highlevel-payments";
import { paypalPaymentMethod } from "@/integrations/paypal";
import { stripePaymentMethod } from "@/integrations/stripe";
import type { CatalogEntry } from "@/lib/payments/catalog";
import type { PaymentMethod, SaleMode } from "@/lib/payments/types";

/**
 * Every payment method the app knows, in the order checkout offers them.
 * Server only: each one's module reaches its provider's API. Adding a method
 * (Stripe, …) is a line here and an `integrations/<id>/` folder.
 */
export const ALL_PAYMENT_METHODS: readonly PaymentMethod[] = [
	paypalPaymentMethod,
	stripePaymentMethod,
	agentCashPaymentMethod,
	highLevelPaymentMethod,
];

/**
 * The methods that are on: the integration is enabled (its manifest's
 * `enabledWhen`) and its own settings are present. `PAYMENT_METHODS` (a
 * comma list of ids, or `none`) narrows them further.
 */
export function activePaymentMethods(
	env: Record<string, string | undefined> = process.env,
	methods: readonly PaymentMethod[] = ALL_PAYMENT_METHODS,
): PaymentMethod[] {
	const raw = env.PAYMENT_METHODS?.trim().toLowerCase();
	const wanted = raw ? new Set(raw.split(",").map((s) => s.trim()).filter(Boolean)) : null;
	return methods.filter(
		(m) =>
			(!wanted || wanted.has(m.id)) &&
			isIntegrationEnabled(m.id, env) &&
			m.configured(env),
	);
}

/** The methods that are on and sell `entry`, each with how it sells it. */
export function methodsForEntry(
	entry: CatalogEntry,
	env: Record<string, string | undefined> = process.env,
	methods: readonly PaymentMethod[] = ALL_PAYMENT_METHODS,
): { method: PaymentMethod; mode: SaleMode }[] {
	const out: { method: PaymentMethod; mode: SaleMode }[] = [];
	for (const method of activePaymentMethods(env, methods)) {
		const mode = method.sells(entry);
		if (mode) out.push({ method, mode });
	}
	return out;
}

export function getPaymentMethod(id: string): PaymentMethod | null {
	return ALL_PAYMENT_METHODS.find((m) => m.id === id) ?? null;
}
