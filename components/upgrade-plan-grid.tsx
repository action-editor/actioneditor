"use client";

import { useTranslations } from "use-intl";
import { priceLine, usePlanText } from "@/components/plan-text";
import {
	getPlanTier,
	LEGACY_STARTER_PRODUCT_IDS,
	type PlanTier,
	UPGRADE_TIERS,
} from "@/lib/plan/tiers";
import { STARTER_PRODUCT_ID } from "@/lib/plan/grants";
import { openCheckoutForProduct } from "@/lib/plan/open-checkout";

export type UpgradeGridTone = "editor" | "marketing" | "light";

/** Every class that differs between the tones. */
const TONES: Record<
	UpgradeGridTone,
	{
		/** Free and two or more plans. */
		grid: string;
		/** Free alone (nothing on sale, no plan held). */
		gridOne: string;
		/** Free beside one plan (the one the account holds, when nothing is on sale). */
		gridTwo: string;
		/** Added to the Free card in `grid`: where it takes a row of its own. */
		freeCard: string;
		card: string;
		cardCurrent: string;
		cardFeatured: string;
		note: string;
		name: string;
		current: string;
		price: string;
		period: string;
		tagline: string;
		list: string;
		buy: string;
		free: string;
	}
> = {
	editor: {
		// Two columns at every width, phones included: the two paid plans side by side, Free across the row under them.
		grid: "grid grid-cols-2 gap-3",
		gridOne: "grid grid-cols-1 gap-3",
		gridTwo: "grid grid-cols-2 gap-3",
		freeCard: "order-last col-span-2",
		card: "flex flex-col gap-3 rounded-lg border p-3 sm:p-4 border-border bg-background-secondary",
		cardCurrent: "flex flex-col gap-3 rounded-lg border p-3 sm:p-4 border-green-8/50 bg-background-secondary",
		cardFeatured: "",
		note: "text-10px font-semibold uppercase tracking-wider text-green-11 mb-1",
		name: "text-2 font-semibold text-text-primary",
		current: "text-10px px-2 py-0.5 rounded-md bg-green-9/15 text-green-11",
		price: "text-3 font-semibold text-text-primary mt-1",
		period: "",
		tagline: "text-1 text-text-muted mt-1",
		list: "text-1 text-text-secondary flex flex-col gap-1 list-disc pl-4",
		buy: "mt-auto w-full text-2 px-3 py-2 rounded-md bg-primary text-primary-foreground hover:bg-primary/80",
		free: "mt-auto w-full text-2 px-3 py-2 rounded-md border border-border text-text-primary hover:bg-background-tertiary",
	},
	marketing: {
		grid: "grid gap-3 sm:grid-cols-2 lg:grid-cols-3",
		gridOne: "mx-auto grid w-full max-w-md gap-3",
		gridTwo: "mx-auto grid w-full max-w-3xl gap-3 sm:grid-cols-2",
		// Below desktop the paid plans come first: side by side on a tablet with Free across the row under them,
		// one column on phones with Free last. Three across on desktop, Free first.
		freeCard: "order-last sm:col-span-2 lg:order-none lg:col-span-1",
		card: "flex flex-col gap-3 rounded-2xl border p-5 border-gray-6 bg-gray-3",
		cardCurrent: "flex flex-col gap-3 rounded-2xl border p-5 border-green-8/50 bg-gray-3",
		cardFeatured: "",
		note: "text-1 font-bold uppercase tracking-wider text-green-11 mb-1",
		name: "text-4 font-bold text-white",
		current: "text-1 px-2 py-0.5 rounded-md bg-green-9/20 text-green-11",
		price: "text-6 font-black text-white mt-2",
		period: "",
		tagline: "text-2 text-gray-11 mt-1",
		list: "text-2 text-gray-11 flex flex-col gap-1.5 list-disc pl-4",
		buy: "mt-auto w-full py-3 px-4 rounded-xl bg-indigo-9 hover:bg-indigo-10 text-white font-bold",
		free: "mt-auto w-full py-3 px-4 rounded-xl border border-gray-8 text-white font-bold hover:bg-gray-11",
	},
	// The /upgrade page: the landing page's white cards on its warm grey (guest-landing-css.ts).
	light: {
		grid: "grid gap-4 sm:grid-cols-2 lg:grid-cols-3",
		gridOne: "mx-auto grid w-full max-w-md gap-4",
		gridTwo: "mx-auto grid w-full max-w-3xl gap-4 sm:grid-cols-2",
		// Below desktop the paid plans come first: side by side on a tablet with Free across the row under them,
		// one column on phones with Free last. Three across on desktop, Free first.
		freeCard: "order-last sm:col-span-2 lg:order-none lg:col-span-1",
		card: "relative flex flex-col gap-4 rounded-2xl border border-gray-6 bg-gray-1 p-6 shadow-sm",
		cardCurrent: "relative flex flex-col gap-4 rounded-2xl border border-green-8 bg-gray-1 p-6 shadow-sm ring-1 ring-green-8",
		cardFeatured:
			"relative flex flex-col gap-4 rounded-2xl border border-indigo-8 bg-gray-1 p-6 shadow-lg shadow-indigo-9/10 ring-1 ring-indigo-8",
		note: "absolute -top-3 left-5 rounded-full bg-indigo-9 px-3 py-1 text-11px font-bold uppercase tracking-wider text-white",
		name: "text-3 font-bold text-gray-12",
		current: "shrink-0 rounded-full bg-green-3 px-2.5 py-0.5 text-1 font-semibold text-green-12",
		price: "mt-2 whitespace-nowrap text-7 font-extrabold tracking-tight text-gray-12",
		period: "text-2 font-semibold tracking-normal text-gray-11",
		tagline: "mt-2 text-2 text-gray-11",
		list: "flex flex-col gap-2 text-2 text-gray-11",
		buy: "mt-auto w-full min-h-11 rounded-xl bg-indigo-9 px-4 py-3 text-center font-semibold text-white shadow-md shadow-indigo-9/25 hover:bg-indigo-10",
		free: "mt-auto w-full min-h-11 rounded-xl border border-gray-6 bg-gray-1 px-4 py-3 font-semibold text-gray-12 hover:bg-gray-3",
	},
};

export interface UpgradePlanGridProps {
	currentProductId?: string | null;
	/** Visual tone: the editor's dialog, a dark marketing page, or the light /upgrade page. */
	tone?: UpgradeGridTone;
	className?: string;
}

/**
 * Free, as a card beside the paid plans. Not a product. No cloud credits on
 * it since 2026-12-11: an account,
 * 500 MB with us, and the person's own device and compute.
 */
export const FREE_PLAN_CARD = {
	name: "Free",
	priceLabel: "$0",
	tagline: "The full editor, on your own device.",
	features: [
		"Edit, render, transcribe, and voice in your browser",
		"Post and store through your own HighLevel",
		"500 MB of storage with us",
		"Run AI on compute you connect: your own Hugging Face Space or GPU machine",
	],
} as const;

/** Plans no longer sold grant Action Editor (the $39.95 AI plan among them), so they show as that card. */
function shownAs(productId: string | null): string | null {
	if (!productId) return null;
	return LEGACY_STARTER_PRODUCT_IDS.includes(productId) ? STARTER_PRODUCT_ID : productId;
}

export function UpgradePlanGrid({
	currentProductId = null,
	tone = "editor",
	className,
}: UpgradePlanGridProps) {
	const current = shownAs(currentProductId);
	const t = TONES[tone];
	// The plans on sale, and the account's own plan when it is no longer sold, so its holder
	// still sees it and reaches Manage billing.
	const held = current && !UPGRADE_TIERS.some((tier) => tier.productId === current) ? getPlanTier(current) : null;
	const tiers: readonly PlanTier[] = held ? [...UPGRADE_TIERS, held] : UPGRADE_TIERS;
	const cards = 1 + tiers.length;
	const grid = cards >= 3 ? t.grid : cards === 2 ? t.gridTwo : t.gridOne;
	const freeCard = cards >= 3 ? t.freeCard : "";
	const tr = useTranslations("plans.grid");
	const text = usePlanText();
	const light = tone === "light";

	const card = (isCurrent: boolean, featured = false) =>
		isCurrent ? t.cardCurrent : featured && t.cardFeatured ? t.cardFeatured : t.card;

	/** "$20 / month" with the period set smaller, where the tone has a style for it. The amount stays as the tier has it. */
	const price = (label: string) => {
		const parts = text.price(label);
		if (!t.period || !parts.period) return priceLine(parts);
		return (
			<>
				{parts.amount}
				<span className={t.period}>{` ${parts.period}`}</span>
			</>
		);
	};

	/** Name, price and tagline of a plan, by product id ("free" for the Free card), in the reader's language. */
	const header = (
		productId: string,
		plan: { name: string; priceLabel: string; tagline: string },
		isCurrent: boolean,
		note?: string,
	) => (
		<div>
			{note && !isCurrent ? <p className={t.note}>{note}</p> : null}
			<div className="flex items-start justify-between gap-2">
				<p className={t.name}>{text.name(productId, plan.name)}</p>
				{isCurrent ? <span className={t.current}>{tr("current")}</span> : null}
			</div>
			<p className={t.price}>{price(plan.priceLabel)}</p>
			<p className={t.tagline}>{text.tagline(productId, plan.tagline)}</p>
		</div>
	);

	const featureList = (features: readonly string[]) => (
		<ul className={t.list}>
			{features.map((f) =>
				light ? (
					<li key={f} className="flex gap-2">
						<svg
							aria-hidden="true"
							viewBox="0 0 16 16"
							className="mt-0.5 h-4 w-4 shrink-0 text-indigo-11"
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							strokeLinecap="round"
							strokeLinejoin="round"
						>
							<path d="M3.5 8.5l3 3 6-7" />
						</svg>
						<span>{text.feature(f)}</span>
					</li>
				) : (
					<li key={f}>{text.feature(f)}</li>
				),
			)}
		</ul>
	);

	const buy = (tier: PlanTier, isCurrent: boolean) =>
		isCurrent ? (
			<a href="/upgrade#billing" className={`${t.buy} block text-center`}>
				{tr("manageBilling")}
			</a>
		) : (
			<button
				type="button"
				onClick={() => openCheckoutForProduct(tier.productId)}
				className={t.buy}
			>
				{tr("choose")}
			</button>
		);

	return (
		<div className={light ? "flex flex-col gap-4" : "flex flex-col gap-3"}>
			<ul className={className ?? grid}>
				<li data-plan="free" className={`${card(false)} ${freeCard}`.trim()}>
					{header("free", FREE_PLAN_CARD, false)}
					{featureList(FREE_PLAN_CARD.features)}
					<a href="/login?next=/app" className={`${t.free} block text-center`}>
						{tr("getItFree")}
					</a>
				</li>
				{tiers.map((tier) => {
					const isCurrent = current === tier.productId;
					const featured = tier.productId === STARTER_PRODUCT_ID && tier !== held;
					return (
						<li key={tier.productId} data-product-id={tier.productId} className={card(isCurrent, featured)}>
							{header(tier.productId, tier, isCurrent, featured ? tr("forOnePerson") : undefined)}
							{featureList(tier.features)}
							{buy(tier, isCurrent)}
						</li>
					);
				})}
			</ul>
		</div>
	);
}
