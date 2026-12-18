import { LISTING_CHECKLIST, WHERE_TO_SELL_DEFAULT } from "./strategy";
import { TYPE_CATALOG } from "./templates";
import type { ProductLabPlan, ProductLabStackItem } from "./types";
import { recalcTotalValue } from "./stack";

export type ListingKit = {
	readme: string;
	salesCopy: string;
	emailSwipe: string;
	socialPosts: string;
	listingChecklist: string;
};

function bullets(plan: ProductLabPlan): string[] {
	const items = plan.assets.slice(0, 5);
	if (items.length) return items.map((a) => `${a.title} — ${a.brief.slice(0, 120)}`);
	return [
		plan.promise,
		`${TYPE_CATALOG[plan.productType].label} they can finish in one sitting.`,
		`Bonuses listed at $${plan.offerStack.totalValueUsd} so the $${plan.priceUsd} price feels light.`,
	];
}

export function buildListingKit(
	plan: ProductLabPlan,
	items?: ProductLabStackItem[],
	override?: Partial<ListingKit> | null,
): ListingKit {
	const stack = items?.length ? items : plan.assets;
	const total = recalcTotalValue(stack) || plan.offerStack.totalValueUsd;
	const where = (plan.whereToSell.length ? plan.whereToSell : WHERE_TO_SELL_DEFAULT).join(", ");
	const bulletLines = bullets({ ...plan, assets: stack });

	const salesCopy = [
		plan.name,
		"",
		plan.promise,
		"",
		...bulletLines.map((b) => `• ${b}`),
		"",
		`What they get (you listed this at $${total} value):`,
		...stack.map((a) => `• ${a.title} ($${a.valueUsd})`),
		"",
		`Price: $${plan.priceUsd}`,
		`Where to list it yourself: ${where}`,
		"",
		"CTA: Get the pack and start the first page today.",
	].join("\n");

	const emailSwipe = [
		`Subject: ${plan.name} ($${plan.priceUsd})`,
		"",
		`If ${plan.promise.replace(/\.$/, "")}, this is the $${plan.priceUsd} version.`,
		"",
		...bulletLines.map((b) => `- ${b}`),
		"",
		"Reply or click through when you have a product page up — we don't sell this inside the app.",
	].join("\n");

	const socialPosts = [
		`1) ${plan.name}: ${plan.promise} $${plan.priceUsd}.`,
		`2) Stack: ${stack.map((a) => a.title).slice(0, 3).join(" + ")}. Price the core, not the pile.`,
		`3) ${plan.whyItSells}`,
	].join("\n\n");

	const readme = [
		plan.name,
		`Suggested price: $${plan.priceUsd}`,
		"",
		"This zip is the product files + listing copy. Product Lab does not create a checkout.",
		"",
		"Files:",
		...stack.map((a, i) => `- ${String(i + 1).padStart(2, "0")} ${a.title} (${a.kind})`),
		"",
		"listing/ has sales copy, an email, three posts, and a checklist for listing it yourself.",
	].join("\n");

	return {
		readme,
		salesCopy: override?.salesCopy || salesCopy,
		emailSwipe: override?.emailSwipe || emailSwipe,
		socialPosts: override?.socialPosts || socialPosts,
		listingChecklist:
			override?.listingChecklist ||
			LISTING_CHECKLIST.map((line, i) => `${i + 1}. ${line}`).join("\n"),
	};
}
