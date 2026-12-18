"use client";

import { useEffect } from "react";
import { UPGRADE_PLAN_PARAM, upgradePlanFromSearch } from "@/lib/plan/upgrade-link";
import { openCheckoutForProduct } from "@/lib/plan/open-checkout";

/**
 * On /upgrade?plan=<product id>, opens that plan's checkout once the page is
 * up, as if its "Choose" button had been pressed. The plan is taken out of
 * the address afterwards, so a reload does not open the checkout again.
 * Renders nothing.
 */
export function UpgradePlanFromLink() {
	useEffect(() => {
		const tier = upgradePlanFromSearch(window.location.search);
		if (!tier) return;
		// The checkout host (root layout) starts listening in its own effect; give it a moment.
		const timer = window.setTimeout(() => {
			openCheckoutForProduct(tier.productId);
			const url = new URL(window.location.href);
			url.searchParams.delete(UPGRADE_PLAN_PARAM);
			window.history.replaceState(window.history.state, "", url);
		}, 400);
		return () => window.clearTimeout(timer);
	}, []);
	return null;
}
