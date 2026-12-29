import type { SharedPlan } from "@/lib/business/client-plan";
import { fillWords } from "@/lib/pages/client-plan-seed";
import type { ClientPlanLayout } from "@/lib/pages/site";

/** The head of a client's plan. Never in a search engine; the preview of its link is what the owner wrote for the page. */
export function sharedPlanHead(page: { plan: SharedPlan; layout: ClientPlanLayout } | undefined) {
	const words = { name: page?.plan.name ?? "", date: page?.plan.madeAt.slice(0, 10) ?? "" };
	const title = page && (fillWords(page.layout.title, words) || page.plan.name);
	const description = page && fillWords(page.layout.description, words);
	return {
		meta: [
			...(title ? [{ title }, { property: "og:title", content: title }] : []),
			...(description ? [{ name: "description", content: description }, { property: "og:description", content: description }] : []),
			{ name: "robots", content: "noindex, nofollow" },
			// The address is the key to the page: sites it links to are not told it.
			{ name: "referrer", content: "no-referrer" },
		],
	};
}
