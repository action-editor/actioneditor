import { TYPE_CATALOG } from "./templates";
import type { ProductLabPlan, ProductLabStrategy, ProductType } from "./types";

export const WHY_LOW_TICKET: string[] = [
	"A $5–27 yes is easier than a $297 yes — you collect buyers, not just email leads.",
	"Tripwire: the first paid product funds ads and proves people will pay you.",
	"Bonuses raise perceived value so you price the core, not the stack.",
	"A small win (checklist, tracker) is proof before a high-ticket or membership.",
	"You already have the factory (docs, images, short tutorials). Low-ticket is the fastest thing to ship.",
];

export const STACK_RULE =
	"Price the core. List bonuses at a made-up 'value' so the stack looks 5–10× the price. Do not sell the stack as separate SKUs in this app — list one product on your own store, by email, or on Gumroad yourself.";

export const WHERE_TO_SELL_DEFAULT = ["Your own store or community", "Email broadcast", "Link in bio", "Gumroad"];

export const LISTING_CHECKLIST: string[] = [
	"Create the product on your own store, community or Gumroad — Product Lab does not list it.",
	"Upload the files from this zip (skip the listing/ folder if the platform wants assets only).",
	"Set the price to the suggested amount on the README.",
	"Paste the headline and bullets from listing/sales-copy.txt.",
	"Send listing/email-swipe.txt to your list, or post one line from listing/social-posts.txt.",
];

export function strategyForType(type: ProductType): ProductLabStrategy {
	return {
		whyLowTicket: WHY_LOW_TICKET,
		stackRule: STACK_RULE,
		whereToSell: WHERE_TO_SELL_DEFAULT,
		nextOffer:
			type === "mini_membership"
				? "After the 30-day pack: a done-with-you month or a full membership you host yourself."
				: "Next offer: a 30-day mini membership pack, or done-for-you on the same problem.",
	};
}

export function whyItSellsLine(plan: Pick<ProductLabPlan, "productType" | "promise" | "priceUsd">): string {
	const label = TYPE_CATALOG[plan.productType].label.toLowerCase();
	return `A $${plan.priceUsd} ${label} that ${plan.promise.replace(/\.$/, "")}. Cheap enough to buy on impulse; useful enough to make them a buyer.`;
}
