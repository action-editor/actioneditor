"use client";

/**
 * The site's credit packs on sale (Admin → Access products that add cloud credits, lib/access/types.ts),
 * with a Buy button each that opens the site's own checkout without leaving the page, and the
 * bought credits the account has left. Shows nothing when no pack is on sale. On Settings → Plan and
 * in the upgrade prompt.
 */

import { useFormatter, useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import type { AccessOffer } from "@/lib/access/types";
import { openCheckoutForProduct } from "@/lib/plan/open-checkout";
import { ENTITLEMENTS_CHANGED_EVENT } from "@/lib/plan/upgrade-offers";

type PackOffer = AccessOffer & { credits: number };

interface Loaded {
	offers: PackOffer[];
	signedIn: boolean;
	left: number;
}

export function CreditPackOffers({ className = "" }: { className?: string }) {
	const t = useTranslations("access.creditPacks");
	const format = useFormatter();
	const [data, setData] = useState<Loaded | null>(null);

	useEffect(() => {
		let live = true;
		const load = () =>
			fetch("/api/access/credit-packs", { credentials: "include", cache: "no-store" })
				.then((r) => (r.ok ? r.json() : null))
				.then((body: Partial<Loaded> | null) => {
					if (!live) return;
					setData({
						offers: Array.isArray(body?.offers) ? body.offers : [],
						signedIn: body?.signedIn === true,
						left: Number(body?.left ?? 0) || 0,
					});
				})
				.catch(() => {
					if (live) setData({ offers: [], signedIn: false, left: 0 });
				});
		void load();
		// The checkout host says when a payment went through: read the credits again.
		window.addEventListener(ENTITLEMENTS_CHANGED_EVENT, load);
		return () => {
			live = false;
			window.removeEventListener(ENTITLEMENTS_CHANGED_EVENT, load);
		};
	}, []);

	if (!data || (data.offers.length === 0 && data.left <= 0)) return null;
	return (
		<section className={`flex flex-col gap-2 ${className}`} aria-label={t("title")} data-credit-packs>
			<h4 className="text-2 font-semibold text-text-primary">{t("title")}</h4>
			<p className="text-1 text-text-muted">{t("intro")}</p>
			{data.left > 0 ? (
				<p className="text-1 text-text-primary" data-credits-left={data.left}>
					{t("left", { count: data.left })}
				</p>
			) : null}
			{data.offers.length > 0 ? (
				<ul className="grid gap-2 sm:grid-cols-2">
					{data.offers.map((offer) => {
						const price = format.number(Number(offer.amount), { style: "currency", currency: offer.currency });
						return (
							<li key={offer.productId} data-product-id={offer.productId} className="flex flex-col gap-2 rounded-lg border border-border bg-background-secondary p-3">
								<div>
									<p className="text-2 font-semibold text-text-primary">{offer.name}</p>
									{offer.summary ? <p className="text-1 text-text-muted mt-0.5">{offer.summary}</p> : null}
								</div>
								{data.signedIn ? (
									<button
										type="button"
										onClick={() => openCheckoutForProduct(offer.productId)}
										className="mt-auto w-full text-2 px-3 py-2 rounded-md bg-primary text-primary-foreground hover:bg-primary/80"
									>
										{t("buy", { credits: offer.credits, price })}
									</button>
								) : (
									<a href="/login" className="mt-auto w-full text-center text-2 px-3 py-2 rounded-md bg-primary text-primary-foreground hover:bg-primary/80">
										{t("signIn")}
									</a>
								)}
							</li>
						);
					})}
				</ul>
			) : null}
		</section>
	);
}
