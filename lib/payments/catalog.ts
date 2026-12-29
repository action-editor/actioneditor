/**
 * What we sell, priced as the plan cards say (lib/plan/tiers.ts). Pure and
 * browser-safe. Every payment method sells from this list and charges its
 * `amount`, never a price the browser sends.
 *
 * `key` names the plan to the marketing providers (`paid` events) and to
 * PayPal's plan env vars (`PUBLIC_PAYPAL_PLAN_<key>`). `name` is also the
 * PayPal catalog product name, which `ensurePayPalCatalog`
 * (integrations/paypal/setup.ts) matches on exactly, so renaming an entry
 * creates a new PayPal product.
 *
 * Lifetime plans (lib/plan/lifetime.ts) are not on sale until they have a
 * price here.
 *
 * Nothing is on sale since 2026-12-11: Action Editor and Team were retired with backend generation, so
 * every checkout route refuses every product (`catalogEntry` is null) and
 * their keys moved to {@link RETIRED_PLAN_KEYS}, where a payment on an old
 * subscription still finds its name.
 */

import { CREATOR_AI_PRODUCT_ID, STARTER_PRODUCT_ID, TEAM_PRODUCT_ID } from "@/lib/plan/grants";

export type CatalogKind = "subscription" | "one_time";

export interface CatalogEntry {
	productId: string;
	/** The plan's name to the marketing providers and PayPal's plan env vars ("STARTER"). */
	key: string;
	name: string;
	/** Decimal string, two places: "20.00". A subscription's is per month. */
	amount: string;
	currency: "USD";
	/** Paid once with a subscription's first month: "500.00". Only a method that can charge it sells the product. */
	setupFee?: string;
	/** A monthly plan, or a one-time purchase. */
	kind: CatalogKind;
}

/** Keyed by our product id (lib/plan/grants.ts). Empty: nothing is on sale. */
export const CATALOG: Readonly<Record<string, CatalogEntry>> = {};

export function catalogEntry(productId: string | null | undefined): CatalogEntry | null {
	if (!productId) return null;
	return CATALOG[productId] ?? null;
}

/**
 * The plan key a payment announces (`paid` marketing events). Products no
 * longer on sale (AI Image and Video Generation, Monetize With Ads) still have
 * one, so a payment on an old subscription or order announces something.
 */
export function planKeyForProduct(productId: string): string {
	// A site owner's access product (lib/access, `access_<id>`).
	if (productId.startsWith("access_")) return "ACCESS";
	return catalogEntry(productId)?.key ?? RETIRED_PLAN_KEYS[productId] ?? "OTHER";
}

const RETIRED_PLAN_KEYS: Readonly<Record<string, string>> = {
	// Action Editor ($20/month) and Team ($97/month), no longer sold since 2026-12-11.
	[STARTER_PRODUCT_ID]: "STARTER",
	[TEAM_PRODUCT_ID]: "TEAM",
	[CREATOR_AI_PRODUCT_ID]: "CREATOR_AI",
	// Monetize With Ads, the one-time add-on removed 2026-12-02.
	prod_EUDcsEq4LvfC4: "CONTENT_REWARDS",
};
