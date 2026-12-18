/**
 * A link that opens one plan's checkout: /upgrade?plan=<product id>. The
 * landing page's buy buttons send a new account there after sign-up
 * (components/guest-editor/guest-landing.tsx), and the upgrade page opens the
 * checkout it names (components/upgrade-plan-from-link.tsx). Browser-safe.
 */

import { UPGRADE_TIERS } from "@/lib/plan/tiers";

export const UPGRADE_PLAN_PATH = "/upgrade";
export const UPGRADE_PLAN_PARAM = "plan";

/** The page that opens `productId`'s checkout: /upgrade?plan=<product id>. */
export function upgradePlanHref(productId: string): string {
	return `${UPGRADE_PLAN_PATH}?${UPGRADE_PLAN_PARAM}=${encodeURIComponent(productId)}`;
}

/** The plan on sale that a page address names (its `?plan=`), or null. */
export function upgradePlanFromSearch(search: string) {
	const productId = new URLSearchParams(search).get(UPGRADE_PLAN_PARAM);
	if (!productId) return null;
	return UPGRADE_TIERS.find((tier) => tier.productId === productId) ?? null;
}
