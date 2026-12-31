"use client";

/**
 * /buy/<product>: the page a checkout link opens (lib/access/checkout-page.ts),
 * for links from social posts, emails, other sites' checkout pages and
 * affiliates. It says what is sold and for how much; paying opens the site's
 * own checkout sheet (components/checkout-host.tsx). A visitor without an
 * account signs in or makes one first and comes straight back to the sheet,
 * so what they buy is on their account. Drawn by
 * src/routes/buy.$product.tsx.
 */

import { Check } from "lucide-react";
import { useFormatter, useTranslations } from "use-intl";
import { useEffect, useRef, useState } from "react";
import { accessProductUuid, BUY_NOW_PARAM, buyNowPath, type CheckoutInclude, type CheckoutPageData, planBoughtFor } from "@/lib/access/types";
import { guestSignInHref } from "@/lib/editor/session";
import { buyFromPlan } from "@/lib/pages/plan-browser";
import { openCheckoutForProduct } from "@/lib/plan/open-checkout";
import { ENTITLEMENTS_CHANGED_EVENT } from "@/lib/plan/upgrade-offers";

export const PRIMARY = "block w-full rounded-xl bg-indigo-9 px-5 py-3 text-center text-3 font-bold text-white hover:bg-indigo-10 dark:hover:bg-indigo-8";

/** The logo and the column every checkout and claim page sits in. */
export function CheckoutShell({ children }: { children: React.ReactNode }) {
	return (
		<div className="cra-container min-h-screen antialiased">
			<main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center gap-6 px-5 py-12">
				<a href="/" aria-label="Action Editor" className="self-center">
					{/* biome-ignore lint/performance/noImgElement: the landing page's 328px logo, twice the size it is shown at */}
					<img src="/landing/logo.webp" alt="Action Editor" width={328} height={60} className="h-ui-30 w-auto dark:hidden" />
					{/* biome-ignore lint/performance/noImgElement: the same logo for the dark theme */}
					<img src="/action-editor-logo-dark.png" alt="Action Editor" width={1006} height={184} className="hidden h-ui-30 w-auto dark:block" />
				</a>
				{children}
			</main>
		</div>
	);
}

/** An address that names no product: renamed, deleted or mistyped. */
export function CheckoutPageMissing() {
	const t = useTranslations("access.buy");
	return (
		<CheckoutShell>
			<div className="rounded-2xl border border-gray-6 bg-gray-1 p-6 text-center">
				<h1 className="text-5 font-extrabold text-gray-12">{t("missingTitle")}</h1>
				<p className="mt-2 text-2 text-gray-11">{t("missing")}</p>
				<a href="/" className="mt-5 inline-block text-2 font-semibold text-indigo-11 underline">
					{t("home")}
				</a>
			</div>
		</CheckoutShell>
	);
}

/** What a product opens, by name. */
export function IncludesList({ includes }: { includes: CheckoutInclude[] }) {
	const t = useTranslations("access.buy");
	const label = (item: CheckoutInclude): string => {
		if (item.kind === "course") return t("course", { title: item.title });
		if (item.kind === "board") return t("board", { title: item.title });
		if (item.kind === "credits") return t("credits", { count: item.count });
		if (item.kind === "storage" || item.kind === "siteStorage") return t(item.kind, { amount: item.dollars.toFixed(2) });
		return t(item.kind);
	};
	if (includes.length === 0) return null;
	return (
		<div>
			<h2 className="text-2 font-bold text-gray-12">{t("includes")}</h2>
			<ul className="mt-2 flex flex-col gap-1.5">
				{includes.map((item) => (
					<li key={label(item)} className="flex items-start gap-2 text-2 text-gray-11">
						<Check size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-indigo-11" />
						<span>{label(item)}</span>
					</li>
				))}
			</ul>
		</div>
	);
}

/** Opens the payment sheet, and tells the plan page somebody came from, if any, beside it: the payment never waits for that. */
function pay(productId: string) {
	const plan = planBoughtFor(window.location.search);
	const id = accessProductUuid(productId);
	if (plan && id) void buyFromPlan(plan, id).catch(() => {});
	openCheckoutForProduct(productId);
}

/** `onPaid`: read `data` again. */
export function CheckoutPage({ data, onPaid }: { data: CheckoutPageData; onPaid?: () => void }) {
	const t = useTranslations("access.buy");
	const tSales = useTranslations("access.sales");
	const format = useFormatter();
	const { product, canBuy, includes, signedIn, email, after } = data;
	const [paid, setPaid] = useState(false);
	/** The plan page it is bought from, once the page is in a browser. */
	const [plan, setPlan] = useState<string | null>(null);
	const reload = useRef(onPaid);
	reload.current = onPaid;
	const monthly = product.billing === "monthly";
	const usd = (amount: number) => format.number(amount, { style: "currency", currency: product.currency });
	const price = usd(Number(product.amount));
	const payable = canBuy && !data.held && !paid;

	useEffect(() => {
		setPlan(planBoughtFor(window.location.search));
		const changed = () => {
			setPaid(true);
			reload.current?.();
		};
		window.addEventListener(ENTITLEMENTS_CHANGED_EVENT, changed);
		return () => window.removeEventListener(ENTITLEMENTS_CHANGED_EVENT, changed);
	}, []);

	// Back from signing in: open the payment sheet, once (a reload does not open it again).
	useEffect(() => {
		const url = new URL(window.location.href);
		if (!url.searchParams.has(BUY_NOW_PARAM)) return;
		if (!signedIn || !payable) return;
		// The checkout host (root layout) starts listening in its own effect; give it a moment.
		const timer = window.setTimeout(() => {
			pay(product.productId);
			url.searchParams.delete(BUY_NOW_PARAM);
			window.history.replaceState(window.history.state, "", url);
		}, 400);
		return () => window.clearTimeout(timer);
	}, [signedIn, payable, product.productId]);

	return (
		<CheckoutShell>
			<div className="flex flex-col gap-5 rounded-2xl border border-gray-6 bg-gray-1 p-6 shadow-sm" data-checkout-page={product.productId}>
				<div className="flex flex-col gap-2">
					<h1 className="text-6 font-extrabold text-gray-12">{product.name}</h1>
					{product.summary ? <p className="whitespace-pre-line text-3 text-gray-11">{product.summary}</p> : null}
				</div>
				<p className="flex items-baseline gap-2">
					<span className="text-7 font-extrabold text-gray-12">{price}</span>
					<span className="text-2 text-gray-11">{monthly ? t("perMonth") : t("once")}</span>
				</p>
				{product.setupFee ? (
					<p className="text-3 text-gray-12" data-setup-fee="">
						{t("setupFee", { fee: usd(Number(product.setupFee)) })}
						<br />
						{t("firstPayment", { first: usd(Number(product.setupFee) + Number(product.amount)), price })}
					</p>
				) : null}
				<IncludesList includes={includes} />
				{paid || data.held ? (
					<div className="flex flex-col gap-3" role="status">
						<p className="text-3 font-semibold text-gray-12">{paid ? t("done") : t("held")}</p>
						{after?.text ? <p className="whitespace-pre-line text-3 text-gray-11">{after.text}</p> : null}
						{data.next && !after ? <p className="text-3 text-gray-11">{t("checkEmail")}</p> : null}
						{after?.link ? (
							<a href={after.link} target="_blank" rel="noopener noreferrer" className={PRIMARY}>
								{after.label || t("next")}
							</a>
						) : null}
						<a href={plan ? `/plan/${encodeURIComponent(plan)}` : "/app"} className={after?.link ? "text-center text-2 font-semibold text-indigo-11 underline" : PRIMARY}>
							{plan ? t("backToPlan") : t("open")}
						</a>
					</div>
				) : !canBuy ? (
					<p className="text-3 text-gray-11">{tSales("notOnSale")}</p>
				) : signedIn ? (
					<div className="flex flex-col gap-2">
						<button type="button" onClick={() => pay(product.productId)} className={PRIMARY}>
							{monthly ? t("payMonthly", { price }) : t("pay", { price })}
						</button>
						{email ? <p className="break-words text-center text-1 text-gray-11">{t("buyingAs", { email })}</p> : null}
					</div>
				) : (
					<div className="flex flex-col gap-2">
						<a href={guestSignInHref({ next: buyNowPath(product.productId, plan) ?? "/app" })} className={PRIMARY}>
							{t("signInToPay")}
						</a>
						<p className="text-center text-1 text-gray-11">{t("signInNote")}</p>
					</div>
				)}
				{data.next && payable ? <p className="text-center text-2 text-gray-11">{t("nextByEmail")}</p> : null}
				{data.claimPath && !paid && !data.held ? (
					<a href={data.claimPath} className="text-center text-2 font-semibold text-indigo-11 underline">
						{t("claim")}
					</a>
				) : null}
			</div>
		</CheckoutShell>
	);
}
