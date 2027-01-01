import { USUAL_BUY } from "@/lib/pages/estimate";
import { defineBlock } from "./define";

const rate = (key: string, label: string, help?: string) => ({ key, label, kind: "number", min: 0, max: 100, step: 0.1, help }) as const;
const price = (key: string, label: string, max: number, help?: string) => ({ key, label, kind: "number", min: 0, max, step: 0.01, help }) as const;

/**
 * A calculator visitors change: posts, places and ads now and with a plan, the views and visits they
 * could bring, and what those earn from products, services, leads, views and a newsletter
 * (lib/pages/estimate.ts). Every number here is only where it starts. Its own words (Views, Leads)
 * are the app's, in the visitor's language.
 */
export const estimatorBlock = defineBlock({
	type: "estimator",
	label: "Traffic estimator",
	summary: "A calculator: posts and places into views, visits and what they earn",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{ key: "sub", label: "Text under the title", kind: "textarea", max: 600 },
		{ key: "nowPosts", label: "Now: posts a week on each account", kind: "number", min: 0, max: 21, help: "On a client's plan, what was counted from their own posts takes the place of these two, and 0 where no profile was given. Where nothing was counted they are shown as an example." },
		{ key: "nowAccounts", label: "Now: accounts", kind: "number", min: 0, max: 10 },
		{
			key: "choices",
			label: "Plans to compare",
			kind: "items",
			itemLabel: "plan",
			maxItems: 4,
			help: "Buttons that fill the calculator in. The first is chosen when the page opens.",
			fields: [
				{ key: "name", label: "Name", kind: "text", max: 60 },
				{ key: "posts", label: "Posts a week in each place", kind: "number", min: 0, max: 21 },
				{ key: "accounts", label: "Own accounts", kind: "number", min: 0, max: 10 },
				{ key: "pages", label: "Fan pages", kind: "number", min: 0, max: 50 },
				{ key: "ads", label: "Ads a month", kind: "number", min: 0, max: 10000 },
			],
		},
		{ key: "views", label: "Views of a post on an account they have", kind: "number", min: 0, max: 10_000_000, help: "On a client's plan, what their own posts usually get takes its place when it is known." },
		{ key: "newViews", label: "Views of a post in a new place", kind: "number", min: 0, max: 10_000_000, help: "On an account they do not have yet, and on a fan page." },
		{ key: "cpm", label: "Cost of 1,000 ad views", kind: "number", min: 0, max: 1000 },
		rate("click", "Viewers who visit the website (%)"),
		rate("buy", "Products: visitors who buy (%)", `0 counts as ${USUAL_BUY}, which is about usual for people who come from social media.`),
		price("order", "Products: average order", 10_000_000, "On a client's plan, a price found on their website in this currency takes its place. A plan opens with the ways to earn its goals name; anywhere else the calculator opens with those that have a price here."),
		rate("lead", "Services and leads: visitors who get in touch (%)"),
		rate("sale", "Services: leads who buy (%)"),
		price("value", "Services: what one sale brings in", 10_000_000, "0 leaves the money out."),
		price("perLead", "Leads: pay for one lead", 1_000_000),
		price("perThousand", "Views: pay for 1,000 views", 10_000),
		rate("join", "Newsletter: visitors who subscribe (%)"),
		{ key: "emails", label: "Newsletter: emails a month", kind: "number", min: 0, max: 100 },
		{ key: "perEmail", label: "Newsletter: pay for each email to each subscriber", kind: "number", min: 0, max: 1000, step: 0.001 },
		{ key: "currency", label: "Currency", kind: "select", options: ["USD", "EUR", "GBP", "CAD", "AUD", "INR", "JPY", "BRL", "MXN"].map((c) => ({ value: c, label: c })) },
		{ key: "note", label: "Small print", kind: "textarea", max: 500 },
	],
	empty: () => ({ title: "", sub: "", nowPosts: 2, nowAccounts: 1, choices: [], views: 500, newViews: 100, cpm: 20, click: 0.5, buy: USUAL_BUY, order: 0, lead: 5, sale: 10, value: 0, perLead: 0, perThousand: 0, join: 0, emails: 0, perEmail: 0, currency: "USD", note: "" }),
});
