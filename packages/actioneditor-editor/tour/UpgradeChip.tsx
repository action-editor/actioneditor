"use client";

/**
 * The plan the chat needs for part of what was asked, with the free
 * alternative in the same breath. Each plan opens the same checkout sheet the
 * sign-up flow uses; nothing leaves the page.
 */

import type { DirectorUpgrade } from "@/lib/ai-director/entitlement-gate";
import { openCheckoutForProduct } from "@/lib/plan/open-checkout";
import { useTranslations } from "use-intl";

export function UpgradeChip({ upgrade }: { upgrade: DirectorUpgrade }) {
	const t = useTranslations("tourHub.upgrade");
	return (
		<div className="mt-2 w-full rounded-xl border border-amber-8/40 bg-amber-9/5 p-2 text-1 text-text-primary">
			{/* No offers: nothing for this is on sale (lib/plan/tiers.ts UPGRADE_TIERS), and the body says where it runs instead. */}
			<p className="font-medium">{t(upgrade.offers.length > 0 ? "title" : "notOffered", { title: upgrade.title })}</p>
			<p className="mt-0.5 text-11px text-text-secondary">{upgrade.body}</p>
			{upgrade.offers.length > 0 && (
				<div className="mt-1.5 flex flex-wrap gap-1">
					{upgrade.offers.map((offer) => (
						<button
							key={offer.productId}
							type="button"
							onClick={() => openCheckoutForProduct(offer.productId)}
							className="rounded-full bg-primary px-2.5 py-1 text-11px font-medium text-primary-foreground hover:bg-primary/90"
						>
							{offer.name} · {offer.priceLabel}
						</button>
					))}
				</div>
			)}
			{upgrade.alternative && <p className="mt-1.5 text-10px text-text-muted">{upgrade.alternative}</p>}
		</div>
	);
}
