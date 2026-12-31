/**
 * The research on a plan page (/plan/<name>): the posts of the business it is for, a client's or a
 * prospect's, their market's, ideas and how Action Editor helps with each. Browser-safe: the shape and
 * what steers a pipeline. Made and kept by client-plan-store.ts; docs in docs/business-profiles.md.
 */
import type { FormatId } from "@/lib/inspiration/format-taxonomy";
import type { Goal } from "@/lib/onboarding/goals";
import type { TypedAccount } from "@/lib/social/typed-accounts";
import type { ContentPlan, KindScore, PlanIdea, PlanReview, RankedPost, Vote } from "./plan";
import type { PickedCampaign, Recording, ShownCampaign, WayToUse } from "./plan-ways";

export const MAX_CLIENT_ACCOUNTS = 8;
/** Other public pages of a business that are read for its plan, such as its reviews. */
export const MAX_CLIENT_PAGES = 4;

/** How often a business posts: posts a week on each of its accounts that were read, and how many those are. */
export interface Pace {
	posts: number;
	accounts: number;
}

/** An account in the market worth learning from, and why. */
export interface WatchedAccount {
	platform: string;
	name: string;
	profileUrl: string;
	style: string;
	lastPostOn: string;
	why: string;
	/** The views its posts usually got when they were last read. */
	usualViews?: number;
}

/** Where the people a business wants to reach already talk with each other: a forum, a group, a club. */
export interface Community {
	name: string;
	url: string;
	/** Who is there and what they talk about. */
	about: string;
	/** How the business takes part in a way its members would welcome. */
	how: string;
}

/** What one usual order of a business comes to, and the page of theirs that says so. */
export interface UsualOrder {
	amount: number;
	/** Its three letters, such as USD. */
	currency: string;
	url: string;
}

/** What is kept when research is made. The page shows this copy until it is made again. */
export interface ClientReport {
	summary: string;
	audience: string;
	reviews: PlanReview[];
	/** `facts`: what its video may state, from pages read when the plan was made; the script says nothing else as a fact. */
	ideas: Array<Pick<PlanIdea, "opening" | "style" | "format" | "platform" | "why" | "sourceUrl" | "filmBy"> & { facts?: string }>;
	rules: ContentPlan["rules"];
	ownPosts: RankedPost[];
	marketPosts: RankedPost[];
	/** Addresses of the market's posts that teach nothing, such as family news: not shown when posts are read again either. */
	offSubject?: string[];
	/** Accounts of its industry that work with this business: not shown as others in its market, when posts are read again either. */
	colleagues?: string[];
	/** When the posts were read again after the report was made. */
	postsAt?: string;
	/** Missing from a report made before this was kept. */
	watch?: WatchedAccount[];
	/** What it is written in, as an English name; missing from one made before this was kept. */
	language?: string;
	/** Which kinds of post work for them and in their market. */
	kinds?: KindScore[];
	/** What only the business's owner can do, the most pressing first. */
	todo?: string[];
	/** How this app can be used for what they are after, the best fit first; missing from a report made before this was kept, like the next three. */
	ways?: WayToUse[];
	/** Long recordings of theirs to cut, while the ways hold "own". */
	recordings?: Recording[];
	/** Campaigns that pay for clips their followers would watch, the best fit first. */
	campaigns?: PickedCampaign[];
	/** Null while none of their posts were read. */
	pace?: Pace | null;
	/** Missing where no page of theirs states the price of a product of their own. */
	order?: UsualOrder;
	/** When the ways, recordings and campaigns were added to a plan that was there. */
	waysAt?: string;
	/** Communities to take part in, the best fit first; missing until they were looked for. */
	communities?: Community[];
}

/** What the client's posts usually get: the middle of what their ranked posts are compared with; null when no post says. */
export function usualViews(posts: readonly RankedPost[]): number | null {
	const usual = posts.flatMap((p) => (p.views !== null && p.times ? [p.views / p.times] : [])).sort((a, b) => a - b);
	return usual.length ? Math.round(usual[Math.floor((usual.length - 1) / 2)]) : null;
}

/** The Apify credit posts are read with, where Apify says how it stands. */
export interface Credit {
	/** US dollars left; null for a key somebody shared, who alone is told. */
	left: number | null;
	/** As much is left as the work may use. */
	enough: boolean;
	/** Nothing can be read with what is left. */
	over: boolean;
	/** When there is new credit, ISO. */
	until: string;
}

/** What of a change was not taken, while the rest is kept: whether its website, and which addresses, as they were typed. */
export interface Refused {
	website: boolean;
	accounts: string[];
}

/** What a plan's research starts from, for whoever may edit the plan. */
export interface ResearchState {
	website: string;
	accounts: TypedAccount[];
	/** Their other public pages. */
	pages: string[];
	goals: Goal[];
	/** What the videos can be about, as Claude found it on the business's own pages; empty before it looked. */
	offered: string[];
	/** The ones of those that were picked. */
	chosen: string[];
	/** What they are to be about in the person's own words. */
	words: string;
	area: string;
	/** The area's name; empty for the whole world. */
	place: string;
	madeAt: string | null;
	running: boolean;
	signedIn: boolean;
	/** Whose Claude key the work runs on for this person: their own, the site's because they own it, or the site's for the one plan everybody gets; null: none. */
	claude: "own" | "site" | "free" | null;
	/** On a site that researches one plan for free, what this person's is waiting for, that they had it, or that they had it and may have this plan made once more for another direction; null: nothing, or the site gives none. */
	free: "account" | "newsletter" | "change" | "used" | null;
	hasApify: boolean;
	/** Without an Apify key of theirs: this site pays for reading the plan's own posts, once (lib/site-ai/apify.ts). */
	firstReading: boolean;
	/** About the most US dollars of their Apify credit an analysis uses now. */
	usd: number;
	/** Null without a key, and where Apify does not say. */
	credit: Credit | null;
	/** There are campaigns nobody looked through for its industry. */
	campaigns: boolean;
	/** What this person can have added to the plan: what it was made without, and the ways to use the app again when there are newer campaigns. */
	adds: Added[];
	/** That costs them nothing: it goes with the plan the site gave them. */
	addsFree: boolean;
	/** The key is one somebody shared with them, who pays for the work: beside `claude: "own"` and `hasApify`. */
	shared: { claude: boolean; apify: boolean };
}

/** The work, a request each: none outlasts what the server gives one. Their own posts are read before a market's: those matter most when credit runs out half way. */
export const CLIENT_STEPS = ["business", "accounts", "posts", "search", "market", "study", "campaigns", "plan", "communities"] as const;
/** What a plan that is there gets by a step of its own: the ways to use the app, with recordings and campaigns, and communities to join. Everything else in it stays as it is. */
export const ADDED = ["ways", "communities"] as const;
export type Added = (typeof ADDED)[number];
export type ClientStep = (typeof CLIENT_STEPS)[number] | Added;

/** Of the directions Claude found, the most a plan is made for. */
export const MAX_CHOSEN = 2;
export const MAX_WORDS = 200;

/** There is more than one thing the videos can be about, and nobody said which. */
export const needsDirection = (s: Pick<ResearchState, "offered" | "chosen" | "words">): boolean => s.offered.length > 1 && s.chosen.length === 0 && !s.words;

/** Pure: whether posts can be read with Apify now: with credit of theirs, or the first time with the site's. */
export const canRead = (s: Pick<ResearchState, "hasApify" | "firstReading" | "credit">): boolean => (s.hasApify && !s.credit?.over) || s.firstReading;

/** Pure: the addresses typed in one box: a line each, or several with commas between them. A comma that is part of an address, as on a map, stays. */
export const addressesIn = (typed: string): string[] =>
	typed
		.split(/\n|,(?=\s|https?:|(?:[\w-]+\.)+[a-z]{2,}\b)/i)
		.map((a) => a.trim().replace(/,$/, ""))
		.filter(Boolean);

/** The steps that are left to do. Claude looks once at what the videos can be about, and once for each industry at the campaigns there are. Only Apify searches a market and reads posts; a plan is made without it too (`withApify`). */
export function stepsFor(state: Pick<ResearchState, "offered" | "hasApify" | "firstReading" | "credit" | "campaigns">, withApify = true): ClientStep[] {
	const posts = withApify && canRead(state);
	const market = posts && state.hasApify;
	const left: Partial<Record<ClientStep, boolean>> = { business: state.offered.length === 0, campaigns: state.campaigns, posts, search: market, market };
	return CLIENT_STEPS.filter((step) => left[step] ?? true);
}

/** Something sold at the foot of a plan the site's owner made. */
export interface PlanPackage {
	name: string;
	summary: string;
	amount: string;
	currency: string;
	monthly: boolean;
	/** Paid once with the first month; null: none. */
	setupFee: string | null;
	id: string;
	/** What its page's address has in place of its id; null: none. */
	linkName: string | null;
	path: string;
	/** On every client plan (/admin → Access); another is on one only where a block of the layout names it. */
	listed: boolean;
	/** They pay for a smaller one each month: this one is asked for, not bought beside it (lib/pages/plan-stage.ts). */
	move?: boolean;
}

/** The research as everyone who sees the plan sees it. */
export interface PlanResearch {
	/** The plan's title. */
	name: string;
	website: string;
	accounts: TypedAccount[];
	madeAt: string;
	report: ClientReport;
	/** Those of the report's campaigns that can still be posted for. */
	campaigns: ShownCampaign[];
}

/** The day its page says it is of: when it was made, or its posts were read again. */
export const dayOfPlan = ({ madeAt, report }: Pick<PlanResearch, "madeAt" | "report">): string => (report.postsAt && report.postsAt > madeAt ? report.postsAt : madeAt);

const STEER = "content-plan:plan:";
/** What a pipeline's `agent.steerList` holds to be steered by what is on this plan page (its `pages` id). */
export const pageSteerId = (pageId: string): string => STEER + pageId;
export const pageOfSteer = (listId: string): string | null => (listId.startsWith(STEER) ? listId.slice(STEER.length) : null);

/** A post to approve on the plan page: what the client says of it is the vote. */
export type PostToApprove = Pick<PlanIdea, "opening" | "style" | "filmBy"> & { vote: Vote };

/** What is on a plan page as a plan, for the lines that steer clip ideas and post texts: its posts to approve, then the research's other ideas. */
export function planOfPage(research: Pick<PlanResearch, "report" | "madeAt"> | null, posts: readonly PostToApprove[]): ContentPlan | null {
	const wanted = posts.filter((p) => p.opening);
	if (!research && wanted.length === 0) return null;
	const { report, madeAt } = research ?? { report: null, madeAt: "" };
	const said = new Set(wanted.map((p) => p.opening));
	const ideas = [
		...wanted.map((p) => ({ format: "" as const, platform: "", why: "", sourceUrl: "", ...p })),
		...(report?.ideas ?? []).filter((i) => !said.has(i.opening)).map((i) => ({ ...i, vote: 0 as Vote })),
	];
	return { summary: "", audience: "", reviews: [], rules: [], ...report, watch: [], ideas: ideas.map((idea, i) => ({ ...idea, id: String(i), usedAt: null, madeAt })) };
}

export const HELPS = ["captions", "graphics", "screen", "voice", "any"] as const;
/** What Action Editor does for a kind of video. Fixed words, not Claude's: a page must not promise what the app does not do. */
export function helpFor(format: FormatId | ""): (typeof HELPS)[number] {
	switch (format) {
		case "talking-head-captions":
		case "pov":
		case "stitch-reaction":
		case "day-in-the-life":
		case "storytime":
		case "skit":
		case "street-interview":
			return "captions";
		case "listicle-text":
		case "before-after":
		case "product-demo":
			return "graphics";
		case "tutorial-screen":
			return "screen";
		case "montage-vo":
			return "voice";
		default:
			return "any";
	}
}
