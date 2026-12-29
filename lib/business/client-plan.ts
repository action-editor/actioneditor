/**
 * A plan made for someone else's business, a client or a prospect: their posts, their market's, ideas
 * and how Action Editor helps with each. Browser-safe: the shape and what steers a pipeline. Made and
 * kept by client-plan-store.ts; docs in docs/business-profiles.md.
 */
import type { FormatId } from "@/lib/inspiration/format-taxonomy";
import type { TypedAccount } from "@/lib/social/typed-accounts";
import type { ContentPlan, PlanIdea, PlanReview, RankedPost } from "./plan";

export const MAX_CLIENTS = 100;
export const MAX_CLIENT_ACCOUNTS = 8;
export const CLIENT_NAME_MAX = 80;

/** What is kept when a plan is made. The page behind its link shows this copy until it is made again. */
/** An account in the market worth learning from, and why. */
export interface WatchedAccount {
	platform: string;
	name: string;
	profileUrl: string;
	style: string;
	lastPostOn: string;
	why: string;
}

export interface ClientReport {
	summary: string;
	audience: string;
	reviews: PlanReview[];
	ideas: Array<Pick<PlanIdea, "opening" | "style" | "format" | "platform" | "why" | "sourceUrl">>;
	rules: ContentPlan["rules"];
	ownPosts: RankedPost[];
	marketPosts: RankedPost[];
	/** Missing from a report made before this was kept. */
	watch?: WatchedAccount[];
}

/** What the client's posts usually get: the middle of what their ranked posts are compared with; null when no post says. */
export function usualViews(posts: readonly RankedPost[]): number | null {
	const usual = posts.flatMap((p) => (p.views !== null && p.times ? [p.views / p.times] : [])).sort((a, b) => a - b);
	return usual.length ? Math.round(usual[Math.floor((usual.length - 1) / 2)]) : null;
}

export interface ClientPlan {
	id: string;
	name: string;
	website: string;
	accounts: TypedAccount[];
	industry: string;
	area: string;
	/** The area's name; empty for the whole world. */
	place: string;
	report: ClientReport | null;
	madeAt: string | null;
	running: boolean;
	shared: boolean;
	/** The page the link opens, once it is on: /plan/<token>. */
	path: string;
}

export interface ClientPlans {
	clients: ClientPlan[];
	industries: Array<{ id: string; label: string }>;
	/** The person's own keys the work runs on. */
	hasClaude: boolean;
	/** The Claude key is the site's: its owner is asking and has none of their own. */
	siteKey: boolean;
	hasApify: boolean;
}

/** The work, a request each: none outlasts what the server gives one. */
export const CLIENT_STEPS = ["accounts", "posts", "plan"] as const;
export type ClientStep = (typeof CLIENT_STEPS)[number];

/** Something sold at the foot of a shared plan. */
export interface PlanPackage {
	name: string;
	summary: string;
	amount: string;
	currency: string;
	monthly: boolean;
	/** Paid once with the first month; null: none. */
	setupFee: string | null;
	path: string;
}

/** What anyone with the link sees. */
export interface SharedPlan {
	/** False: only who made it sees this page. */
	shared: boolean;
	name: string;
	website: string;
	accounts: TypedAccount[];
	madeAt: string;
	report: ClientReport;
	packages: PlanPackage[];
}

const STEER = "content-plan:client:";
/** What a pipeline's `agent.steerList` holds to be steered by this client's plan. */
export const clientSteerId = (id: string): string => STEER + id;
export const clientOfSteer = (listId: string): string | null => (listId.startsWith(STEER) ? listId.slice(STEER.length) : null);

/** A client's report as a plan, for the lines that steer clip ideas and post texts. */
export function planOfClient(client: Pick<ClientPlan, "report" | "madeAt"> | null | undefined): ContentPlan | null {
	const { report, madeAt } = client ?? {};
	if (!report || !madeAt) return null;
	return { ...report, watch: [], ideas: report.ideas.map((idea, i) => ({ ...idea, id: String(i), vote: 0, usedAt: null, madeAt })) };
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
