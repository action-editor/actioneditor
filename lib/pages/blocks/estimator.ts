import { defineBlock } from "./define";

const rate = (key: string, label: string) => ({ key, label, kind: "number", min: 0, max: 100, step: 0.1 }) as const;

/**
 * A calculator visitors change: posts, places and ads now and with a plan, and the views, visits,
 * leads and sales they could bring (lib/pages/estimate.ts). Every number here is only where it
 * starts. Its own words (Views, Leads) are the app's, in the visitor's language.
 */
export const estimatorBlock = defineBlock({
	type: "estimator",
	label: "Traffic estimator",
	summary: "A calculator: posts and places into views, visits, leads and sales",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{ key: "sub", label: "Text under the title", kind: "textarea", max: 600 },
		{ key: "nowPosts", label: "Now: posts a week on each account", kind: "number", min: 0, max: 21 },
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
		rate("lead", "Visitors who get in touch (%)"),
		rate("sale", "Leads who buy (%)"),
		{ key: "value", label: "What one sale brings in", kind: "number", min: 0, max: 10_000_000, help: "0 leaves the money out." },
		{ key: "currency", label: "Currency", kind: "select", options: ["USD", "EUR", "GBP", "CAD", "AUD", "INR", "JPY", "BRL", "MXN"].map((c) => ({ value: c, label: c })) },
		{ key: "note", label: "Small print", kind: "textarea", max: 500 },
	],
	empty: () => ({ title: "", sub: "", nowPosts: 2, nowAccounts: 1, choices: [], views: 500, newViews: 100, cpm: 20, click: 0.5, lead: 5, sale: 10, value: 0, currency: "USD", note: "" }),
});
