"use client";

/**
 * A person's search storage, on Settings → Plan (GET /api/store/account).
 *
 * Two parts, each shown only where the site uses it:
 *   - their own balance, where the site passes its search store's cost on to
 *     users (lib/store-billing): what is left, what they keep, the month's
 *     use, the prices, and the products that add to it;
 *   - their hosted search store, where the site hosts the store for other
 *     sites (lib/store-hosting): its key (made here, shown once), its
 *     prepaid balance, and the products that add to it.
 * Shows nothing on a site that does neither.
 */

import { useCallback, useEffect, useId, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import type { AccessOffer } from "@/lib/access/types";
import { openCheckoutForProduct } from "@/lib/plan/open-checkout";
import { ENTITLEMENTS_CHANGED_EVENT } from "@/lib/plan/upgrade-offers";

type Offer = AccessOffer & { dollars: number };

interface Prices {
	indexedHour: number;
	keptHourMonth: number;
	searchPerThousandPerHour: number;
	searchFloorPerThousand: number;
	freeKeptHours: number;
	freeSearchesPerMonth: number;
}

interface Loaded {
	account: {
		balance: number;
		keptHours: number;
		month: { indexedHours: number; searches: number; charged: number };
		prices: Prices;
		creditDollars: number;
		creditsLeft: number;
		offers: Offer[];
	} | null;
	hosting: {
		sites: Array<{ id: string; name: string; origin: string; keyPrefix: string; balance: number; keptHours: number }>;
		prices: Prices;
		offers: Offer[];
	} | null;
}

const BUTTON = "w-full text-2 px-3 py-2 rounded-md bg-primary text-primary-foreground hover:bg-primary/80 disabled:opacity-50";
const QUIET = "text-2 px-3 py-2 rounded-md border border-border text-text-primary hover:bg-background-secondary disabled:opacity-50";
const FIELD = "rounded-md border border-border bg-background px-2 py-1.5 text-2 text-text-primary";

export function SearchStoragePanel({ className = "" }: { className?: string }) {
	const t = useTranslations("access.searchStorage");
	const format = useFormatter();
	const base = useId();
	const [data, setData] = useState<Loaded | null>(null);
	const [site, setSite] = useState({ name: "", origin: "" });
	const [key, setKey] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const load = useCallback(
		() =>
			fetch("/api/store/account", { credentials: "include", cache: "no-store" })
				.then((r) => (r.ok ? r.json() : null))
				.then((body: Partial<Loaded> | null) => setData({ account: body?.account ?? null, hosting: body?.hosting ?? null }))
				.catch(() => setData({ account: null, hosting: null })),
		[],
	);
	useEffect(() => {
		void load();
		// The checkout host says when a payment went through: read the balances again.
		const again = () => void load();
		window.addEventListener(ENTITLEMENTS_CHANGED_EVENT, again);
		return () => window.removeEventListener(ENTITLEMENTS_CHANGED_EVENT, again);
	}, [load]);

	const act = async (body: Record<string, unknown>) => {
		setBusy(true);
		setError(null);
		try {
			const res = await fetch("/api/store/account", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
			const answer = (await res.json().catch(() => ({}))) as { key?: string; error?: string };
			if (!res.ok) throw new Error(answer.error || t("failed"));
			setKey(answer.key ?? null);
			await load();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("failed"));
		} finally {
			setBusy(false);
		}
	};

	if (!data || (!data.account && !data.hosting)) return null;
	const usd = (n: number, digits = 2) => format.number(n, { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: Math.max(digits, 3) });
	const prices = (p: Prices) => (
		<ul className="text-1 text-text-muted list-disc pl-4">
			<li>{t("free", { hours: p.freeKeptHours, searches: p.freeSearchesPerMonth })}</li>
			<li>{t("priceIndexed", { price: usd(p.indexedHour) })}</li>
			<li>{t("priceKept", { price: usd(p.keptHourMonth, 3) })}</li>
			<li>{t("priceSearch", { price: usd(p.searchPerThousandPerHour, 3), floor: usd(p.searchFloorPerThousand) })}</li>
		</ul>
	);
	const offers = (list: Offer[]) =>
		list.length > 0 ? (
			<ul className="grid gap-2 sm:grid-cols-2">
				{list.map((offer) => (
					<li key={offer.productId} data-product-id={offer.productId} className="flex flex-col gap-2 rounded-lg border border-border bg-background-secondary p-3">
						<div>
							<p className="text-2 font-semibold text-text-primary">{offer.name}</p>
							{offer.summary ? <p className="text-1 text-text-muted mt-0.5">{offer.summary}</p> : null}
						</div>
						<button type="button" onClick={() => openCheckoutForProduct(offer.productId)} className={`mt-auto ${BUTTON}`}>
							{t("buy", { amount: usd(offer.dollars), price: format.number(Number(offer.amount), { style: "currency", currency: offer.currency }) })}
						</button>
					</li>
				))}
			</ul>
		) : null;
	const { account, hosting } = data;
	return (
		<div className={`flex flex-col gap-4 ${className}`} data-search-storage>
			{account && (
				<section className="flex flex-col gap-2" aria-label={t("title")}>
					<h4 className="text-2 font-semibold text-text-primary">{t("title")}</h4>
					<p className="text-1 text-text-muted">{t("intro")}</p>
					<p className="text-1 text-text-primary" data-storage-balance={account.balance}>
						{t("balance", { balance: usd(account.balance) })} · {t("kept", { hours: account.keptHours })}
					</p>
					<p className="text-1 text-text-muted">{t("month", { indexed: account.month.indexedHours, searches: account.month.searches, charged: usd(account.month.charged) })}</p>
					{account.balance <= 0 && account.keptHours >= account.prices.freeKeptHours ? (
						<p role="status" className="text-1 text-text-primary">
							{t("usedUp")}
						</p>
					) : null}
					{prices(account.prices)}
					{account.creditDollars > 0 ? <p className="text-1 text-text-muted">{t("credits", { amount: usd(account.creditDollars), count: account.creditsLeft })}</p> : null}
					{offers(account.offers)}
				</section>
			)}
			{hosting && (
				<section className="flex flex-col gap-2" aria-label={t("siteTitle")}>
					<h4 className="text-2 font-semibold text-text-primary">{t("siteTitle")}</h4>
					<p className="text-1 text-text-muted">{t("siteIntro")}</p>
					{hosting.sites.length === 0 ? (
						<div className="flex flex-wrap items-end gap-2">
							<div className="flex min-w-36 flex-1 flex-col gap-1">
								<label className="text-1 text-text-primary" htmlFor={`${base}-n`}>
									{t("siteName")}
								</label>
								<input id={`${base}-n`} className={FIELD} value={site.name} onChange={(e) => setSite({ ...site, name: e.target.value })} />
							</div>
							<div className="flex min-w-36 flex-1 flex-col gap-1">
								<label className="text-1 text-text-primary" htmlFor={`${base}-o`}>
									{t("siteAddress")}
								</label>
								<input id={`${base}-o`} className={FIELD} placeholder="https://" value={site.origin} onChange={(e) => setSite({ ...site, origin: e.target.value })} />
							</div>
							<button type="button" className={QUIET} disabled={busy || !site.name.trim()} onClick={() => void act({ action: "site", ...site })}>
								{t("makeKey")}
							</button>
						</div>
					) : (
						hosting.sites.map((s) => (
							<div key={s.id} className="flex flex-wrap items-center justify-between gap-2" data-hosted-site={s.id}>
								<p className="text-1 text-text-primary">
									{s.name} · {t("balance", { balance: usd(s.balance) })} · {t("kept", { hours: s.keptHours })} · {t("keyStarts", { prefix: s.keyPrefix })}
								</p>
								<button type="button" className={QUIET} disabled={busy} onClick={() => void act({ action: "key", id: s.id })}>
									{t("newKey")}
								</button>
							</div>
						))
					)}
					{key ? (
						<label className="flex flex-col gap-1 text-1 text-text-primary">
							{t("keyOnce")}
							<input className={`${FIELD} font-mono`} readOnly value={key} onFocus={(e) => e.target.select()} />
						</label>
					) : null}
					{error ? (
						<p role="alert" className="text-1 text-text-primary">
							{error}
						</p>
					) : null}
					{prices(hosting.prices)}
					{offers(hosting.offers)}
				</section>
			)}
		</div>
	);
}
