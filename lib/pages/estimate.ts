/**
 * The traffic estimator's sums (lib/pages/blocks/estimator.ts): posts a month in each place, times
 * what a post gets there, and what share of the viewers goes on to visit, ask and buy. Pure.
 */

const WEEKS = 52 / 12;

export interface EstimateInput {
	/** Posts a week in each place. */
	posts: number;
	/** Accounts it posts on already, and places new to it: more accounts of its own, or fan pages. */
	accounts: number;
	newPlaces: number;
	/** Views a post gets on each. A new place starts without followers, so it is not given the views of an old one. */
	views: number;
	newViews: number;
	/** Money for ads a month, and what 1,000 views of an ad cost. */
	ads: number;
	cpm: number;
	/** Per cent of the step before. */
	click: number;
	lead: number;
	sale: number;
	/** What one sale brings in. */
	value: number;
}

export interface Estimate {
	posts: number;
	views: number;
	visits: number;
	leads: number;
	sales: number;
	income: number;
}

const amount = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);
const share = (n: number): number => Math.min(amount(n), 100) / 100;

/** A month of it. Not rounded: small businesses have parts of a sale a month. */
export function estimateMonth(i: EstimateInput): Estimate {
	const each = amount(i.posts) * WEEKS;
	const views = each * (amount(i.accounts) * amount(i.views) + amount(i.newPlaces) * amount(i.newViews)) + (amount(i.cpm) ? (amount(i.ads) / amount(i.cpm)) * 1000 : 0);
	const visits = views * share(i.click);
	const leads = visits * share(i.lead);
	const sales = leads * share(i.sale);
	return { posts: each * (amount(i.accounts) + amount(i.newPlaces)), views, visits, leads, sales, income: sales * amount(i.value) };
}
