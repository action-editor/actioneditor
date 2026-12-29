/**
 * Which PayPal plan sells which of our products, and the other way round.
 * Pure and browser-safe: the checkout button reads it. What is on sale and
 * at what price is core's (lib/payments/catalog.ts).
 *
 * Plan ids are public (`PUBLIC_PAYPAL_PLAN_*`) because PayPal's JS SDK
 * needs them in the browser. They are read as literal property accesses: Next
 * inlines only static `process.env.PUBLIC_*` references into the bundle.
 * A value entered on the setup page after the build comes through
 * `publicSetting` (lib/settings/public.ts).
 */

import { accessProductUuid } from "@/lib/access/types";
import { catalogEntry } from "@/lib/payments/catalog";
import type { SaleMode } from "@/lib/payments/types";
import { publicSetting } from "@/lib/settings/public";
import { STARTER_PRODUCT_ID, TEAM_PRODUCT_ID } from "@/lib/plan/grants";

export type PayPalPlanKey = "STARTER" | "TEAM";

/**
 * Product id → the `PUBLIC_PAYPAL_PLAN_<key>` that holds its PayPal plan
 * id.
 */
export const PAYPAL_PLAN_KEYS: Readonly<Record<string, PayPalPlanKey>> = {
	[STARTER_PRODUCT_ID]: "STARTER",
	[TEAM_PRODUCT_ID]: "TEAM",
};

function planIdForKey(key: PayPalPlanKey): string | null {
	switch (key) {
		case "STARTER":
			return publicSetting("PUBLIC_PAYPAL_PLAN_STARTER", process.env.PUBLIC_PAYPAL_PLAN_STARTER) || null;
		case "TEAM":
			return publicSetting("PUBLIC_PAYPAL_PLAN_TEAM", process.env.PUBLIC_PAYPAL_PLAN_TEAM) || null;
	}
}

/** The PayPal plan (`P-…`) that bills `productId` monthly, or null when unset or not a subscription. */
export function paypalPlanIdForProduct(productId: string | null | undefined): string | null {
	if (!productId) return null;
	const key = PAYPAL_PLAN_KEYS[productId];
	return key ? planIdForKey(key) : null;
}

/** Our product id for a PayPal plan id, or null when no configured plan matches. */
export function productIdForPayPalPlan(planId: string | null | undefined): string | null {
	if (!planId) return null;
	for (const [productId, key] of Object.entries(PAYPAL_PLAN_KEYS)) {
		if (planIdForKey(key) === planId) return productId;
	}
	return null;
}

export type PayPalCheckoutKind = "subscription" | "order";

/**
 * How `productId` is bought through PayPal, or null when it is not on sale:
 * a one-time catalog entry is an order, a monthly one a subscription on its
 * PayPal plan.
 */
export function paypalCheckoutKind(productId: string | null | undefined): PayPalCheckoutKind | null {
	const entry = catalogEntry(productId);
	if (!entry) return null;
	if (entry.kind === "one_time") return "order";
	return entry.productId in PAYPAL_PLAN_KEYS ? "subscription" : null;
}

/**
 * The same for the checkout button, which also knows how the server said the
 * product sells (`mode`, /api/payments/methods). A site owner's access product
 * (lib/access) is in the database, not in the catalog the browser has, so how
 * the server sells one is what the button does.
 */
export function paypalButtonKind(productId: string, mode: SaleMode): PayPalCheckoutKind | null {
	if (mode === "one_time") return paypalCheckoutKind(productId) ?? "order";
	return paypalCheckoutKind(productId) ?? (mode === "subscription" && accessProductUuid(productId) ? "subscription" : null);
}

export type PayPalEnv = "sandbox" | "live";

export function paypalEnv(): PayPalEnv {
	return publicSetting("PUBLIC_PAYPAL_ENV", process.env.PUBLIC_PAYPAL_ENV) === "live" ? "live" : "sandbox";
}

/** Where a buyer sees and cancels their PayPal subscriptions. */
export function paypalManageUrl(): string {
	return paypalEnv() === "live"
		? "https://www.paypal.com/myaccount/autopay/"
		: "https://www.sandbox.paypal.com/myaccount/autopay/";
}
