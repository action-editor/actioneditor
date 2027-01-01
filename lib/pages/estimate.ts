/**
 * The traffic estimator's sums (lib/pages/blocks/estimator.ts): posts a month in each place, times
 * what a post gets there, what share of the viewers goes on to visit, and what they bring in by each
 * way of earning. Pure.
 */
import type { Pace, PlanResearch } from "@/lib/business/client-plan";
import type { Goal } from "@/lib/onboarding/goals";

const WEEKS = 52 / 12;

/** How views become money. An id is a message key (clientPlans.estimate.ways and .income). */
export const WAYS = ["products", "services", "leads", "views", "newsletter"] as const;
export type Way = (typeof WAYS)[number];

/** What a way is worked out from, beside the views and visits. `price`: without it, it brings no money in. */
export const WAY_RATES = {
	products: { rates: ["buy", "order"], price: "order" },
	services: { rates: ["lead", "sale", "value"], price: "value" },
	leads: { rates: ["lead", "perLead"], price: "perLead" },
	views: { rates: ["perThousand"], price: "perThousand" },
	newsletter: { rates: ["join", "emails", "perEmail"], price: "perEmail" },
} as const satisfies Record<Way, { rates: readonly (keyof WayRates)[]; price: keyof WayRates }>;

/** "Per cent" is of the step before. */
export interface WayRates {
	/** Visitors who buy, in per cent, and what an order comes to. */
	buy: number;
	order: number;
	/** Visitors who get in touch and leads who buy, in per cent, and what one sale brings in. */
	lead: number;
	sale: number;
	value: number;
	/** What someone pays for one lead. */
	perLead: number;
	/** What 1,000 views of a post pay. */
	perThousand: number;
	/** Visitors who subscribe, in per cent, the emails they get a month, and what ads pay for each email to each subscriber. */
	join: number;
	emails: number;
	perEmail: number;
}

/** Of a hundred people who come to a shop from social media, about so many buy: where a calculator starts without a number of its own. */
export const USUAL_BUY = 1;

/** A plan's post is given no more views than this at the start, whatever the client's own posts get: somebody else's posts may not reach what a big account's own do. */
export const MOST_VIEWS = 1000;

/** What a plan's post on an account they have starts from, where that is less than their own posts get; null: the same. */
export const plannedViews = (own: number | null): number | null => (own !== null && own > MOST_VIEWS ? MOST_VIEWS : null);

export interface EstimateInput extends WayRates {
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
	/** Viewers who visit, in per cent. */
	click: number;
}

export interface Estimate {
	posts: number;
	views: number;
	visits: number;
	orders: number;
	leads: number;
	sales: number;
	subscribers: number;
	income: Record<Way, number>;
}

const amount = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);
const share = (n: number): number => Math.min(amount(n), 100) / 100;
/** Views a month that ads bring. */
export const adViews = (i: Pick<EstimateInput, "ads" | "cpm">): number => (amount(i.cpm) ? (amount(i.ads) / amount(i.cpm)) * 1000 : 0);

/** A month of it. Not rounded: small businesses have parts of a sale a month. */
export function estimateMonth(i: EstimateInput): Estimate {
	const each = amount(i.posts) * WEEKS;
	const unpaid = each * (amount(i.accounts) * amount(i.views) + amount(i.newPlaces) * amount(i.newViews));
	const views = unpaid + adViews(i);
	const visits = views * share(i.click);
	const orders = visits * share(i.buy);
	const leads = visits * share(i.lead);
	const sales = leads * share(i.sale);
	const subscribers = visits * share(i.join);
	return {
		posts: each * (amount(i.accounts) + amount(i.newPlaces)),
		views,
		visits,
		orders,
		leads,
		sales,
		subscribers,
		income: {
			products: orders * amount(i.order),
			services: sales * amount(i.value),
			leads: leads * amount(i.perLead),
			// Nobody pays for views that were bought.
			views: (unpaid / 1000) * amount(i.perThousand),
			// A month of emails to the month's new subscribers.
			newsletter: subscribers * amount(i.emails) * amount(i.perEmail),
		},
	};
}

/** The sum behind it in the words people use: so many posts a day, or a week where that is no whole number, in so many places, with so many views each. Null without a post. */
export function postSum(i: Pick<EstimateInput, "posts" | "accounts" | "newPlaces" | "views" | "newViews">): { posts: number; every: "day" | "week"; places: number; each: number; views: number } | null {
	const [posts, places] = [amount(i.posts), amount(i.accounts) + amount(i.newPlaces)];
	if (!posts || !places) return null;
	const each = (amount(i.accounts) * amount(i.views) + amount(i.newPlaces) * amount(i.newViews)) / places;
	const daily = posts % 7 === 0;
	return { posts: daily ? posts / 7 : posts, every: daily ? "day" : "week", places, each, views: posts * WEEKS * places * each };
}

/** Two months in one: what someone posts now, and what a plan adds to it. */
export function together(a: Estimate, b: Estimate): Estimate {
	const sum = (key: Exclude<keyof Estimate, "income">) => a[key] + b[key];
	return {
		posts: sum("posts"),
		views: sum("views"),
		visits: sum("visits"),
		orders: sum("orders"),
		leads: sum("leads"),
		sales: sum("sales"),
		subscribers: sum("subscribers"),
		income: Object.fromEntries(WAYS.map((way) => [way, a.income[way] + b.income[way]])) as Record<Way, number>,
	};
}

/** Where the posts of now come from: counted from theirs; none, since no profile was given; or the page's own, an example: theirs could not be read, or there were none in those weeks, and no plan opens with a 0 about somebody's own work. */
export type NowFrom = "counted" | "none" | "example";
/** What a calculator starts from as "now". `usual`: the page's own numbers, which only a plan can say more about (`from`). */
export function postsNow(plan: Pick<PlanResearch, "accounts" | "report"> | undefined, usual: Pace): { now: Pace; from: NowFrom | null } {
	if (!plan) return { now: usual, from: null };
	const { pace } = plan.report;
	if (pace?.posts) return { now: pace, from: "counted" };
	return plan.accounts.length ? { now: usual, from: "example" } : { now: { posts: 0, accounts: 0 }, from: "none" };
}

/** Who wants leads sells to them: what share signs up, what share of those buys and what a sale brings in. Being paid for each lead is a trade of its own, to tick. */
const GOAL_WAYS: Partial<Record<Goal, readonly Way[]>> = { "sell-products": ["products"], "sell-services": ["services"], "get-leads": ["services"], "monetize-social": ["views", "newsletter"] };

/** The ways a calculator opens with: those of the plan's goals, else those its owner gave a price, else sales to leads. */
export function firstWays(goals: readonly Goal[], rates: WayRates): Way[] {
	const wanted = goals.flatMap((g) => GOAL_WAYS[g] ?? []);
	const ways = WAYS.filter((w) => (wanted.length ? wanted.includes(w) : rates[WAY_RATES[w].price] > 0));
	return ways.length ? ways : ["services"];
}

/** What a calculator multiplies with, beside the posts. */
export type Rates = WayRates & Pick<EstimateInput, "views" | "newViews" | "cpm" | "click">;
/** The most each may be, and what an arrow key adds. */
export const RATES = {
	views: [10_000_000, 10],
	newViews: [10_000_000, 10],
	cpm: [1000, 1],
	click: [100, 0.1],
	buy: [100, 0.1],
	order: [10_000_000, 1],
	lead: [100, 0.1],
	sale: [100, 0.1],
	value: [10_000_000, 1],
	perLead: [1_000_000, 1],
	perThousand: [10_000, 0.1],
	join: [100, 0.1],
	emails: [100, 1],
	perEmail: [1000, 0.01],
} as const satisfies Record<keyof Rates, readonly [max: number, step: number]>;

/** What one plan's calculator starts from in place of the usual: only what its people changed, so the rest goes on following the layout and the research. */
export interface PlanSums {
	rates: Partial<Rates>;
	/** Views of a post the plan adds, where `plannedViews` has a number of its own. */
	planned?: number;
	now?: Pace;
	ways?: Way[];
}

const within = (value: unknown, max: number): number | undefined => (typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(0, value)) : undefined);

/** Out of anything, as it is kept; null: nothing in it, so the usual numbers. */
export function planSums(kept: unknown): PlanSums | null {
	const from = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
	const sums = from(kept);
	const typed = from(sums.rates);
	const rates: Partial<Rates> = {};
	for (const key of Object.keys(RATES) as (keyof Rates)[]) {
		const n = within(typed[key], RATES[key][0]);
		if (n !== undefined) rates[key] = n;
	}
	const planned = within(sums.planned, RATES.views[0]);
	const [posts, accounts] = [within(from(sums.now).posts, 21), within(from(sums.now).accounts, 10)];
	const ways = Array.isArray(sums.ways) ? WAYS.filter((way) => (sums.ways as unknown[]).includes(way)) : undefined;
	const out: PlanSums = { rates, ...(planned === undefined ? {} : { planned }), ...(posts === undefined || accounts === undefined ? {} : { now: { posts, accounts } }), ...(ways ? { ways } : {}) };
	return Object.keys(rates).length || Object.keys(out).length > 1 ? out : null;
}
