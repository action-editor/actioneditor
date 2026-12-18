import { plannedBy } from "./planned-by";
import { strategyForType, whyItSellsLine, WHERE_TO_SELL_DEFAULT } from "./strategy";
import { ensureListingExtras, productNameFromIntake, slotsToItems, topicFromIntake, TYPE_CATALOG } from "./templates";
import { clampPrice, isProductType, type ProductLabIntake, type ProductLabPlan, type ProductType } from "./types";
import { recalcTotalValue as totalOf } from "./stack";
import { calendarLayout, calendarLengthLabel, calendarSpecOf, starterOutline } from "./starter-outline";

const KEYWORDS: Array<{ type: ProductType; needles: string[] }> = [
	{ type: "checklist", needles: ["check", "steps", "process", "todo"] },
	{ type: "planner", needles: ["plan", "roadmap", "goal"] },
	{ type: "tracker", needles: ["track", "habit", "streak", "log"] },
	{ type: "journal", needles: ["journal", "reflect", "prompt", "diary"] },
	{ type: "worksheet", needles: ["worksheet", "exercise", "quiz", "question"] },
	{ type: "toolkit", needles: ["toolkit", "kit", "bundle", "tools"] },
	{ type: "resource_guide", needles: ["resource", "guide", "links", "directory"] },
	{ type: "calendar", needles: ["calendar", "editorial", "promo", "month"] },
	{ type: "template", needles: ["template", "swipe", "script", "placeholder"] },
	{ type: "mini_membership", needles: ["membership", "30-day", "30 day", "weekly", "pass"] },
];

export function pickProductType(intake: ProductLabIntake): ProductType {
	if (intake.productType && intake.productType !== "auto" && isProductType(intake.productType)) {
		return intake.productType;
	}
	const hay = `${intake.niche} ${intake.problem} ${intake.audience}`.toLowerCase();
	for (const row of KEYWORDS) {
		if (row.needles.some((n) => hay.includes(n))) return row.type;
	}
	return "checklist";
}


export function heuristicProductPlan(intake: ProductLabIntake): ProductLabPlan {
	const productType = pickProductType(intake);
	const priceUsd = clampPrice(intake.priceUsd);
	const layout = productType === "calendar" ? calendarLayout(calendarSpecOf(intake)) : null;
	// "12 days of Christmas for dog trainers"
	const name = layout?.theme
		? `${calendarLengthLabel(layout).replace(/^./, (c) => c.toUpperCase())}${intake.niche.trim() ? ` for ${intake.niche.trim().toLowerCase()}` : ""}`.slice(0, 60)
		: productNameFromIntake(intake, productType);
	const assets = slotsToItems(productType, intake);
	const strategy = strategyForType(productType);
	const promise = `Help ${intake.audience.trim() || "your customer"} handle ${intake.problem.trim() || topicFromIntake(intake)} with a ${TYPE_CATALOG[productType].label.toLowerCase()}.`;
	const core = assets.find((a) => a.role === "core") ?? assets[0];
	const plan: ProductLabPlan = {
		productType,
		name,
		promise,
		priceUsd,
		whyItSells: whyItSellsLine({ productType, promise, priceUsd }),
		whereToSell: strategy.whereToSell.length ? strategy.whereToSell : WHERE_TO_SELL_DEFAULT,
		outline: starterOutline(productType, intake),
		offerStack: {
			core: { name: core?.title ?? name, valueUsd: core?.valueUsd ?? 27 },
			bonuses: assets
				.filter((a) => a.role !== "core")
				.map((a) => ({ name: a.title, valueUsd: a.valueUsd, assetKind: a.kind })),
			nextOffer: strategy.nextOffer,
			totalValueUsd: totalOf(assets),
		},
		assets,
		heuristic: true,
		...(layout ? { calendar: layout } : {}),
		plannedBy: plannedBy("outline"),
	};
	return ensureListingExtras(plan);
}
