/**
 * A person's content plan: what works on their own pages and what to fix, who to watch, ideas for
 * videos and the rules to film by. It is private to them. Browser-safe: the shape, what other AI is told of it, and
 * the plan as a document. How it is made is in plan-store.ts; docs in docs/business-profiles.md.
 */
import type { FormatId } from "@/lib/inspiration/format-taxonomy";
import type { IndustryAccount } from "./profile";

export interface PlanReview {
	url: string;
	/** Claude was given this page, or a search result for it. When false the rest is empty. */
	read: boolean;
	there: string;
	/** What does best on it, as far as the page shows. */
	works: string;
	fix: string;
	/** What is known of it without Claude, on a plan page: see PAGE_STATES. */
	state?: PageState;
	/** Of one that is quiet: the day of its newest post, YYYY-MM-DD. */
	lastPostOn?: string;
}
/** A page of a business that leads to no profile, one nobody could be shown a post of (it may be private, or empty), and one nothing new is on. */
export const PAGE_STATES = ["gone", "closed", "quiet"] as const;
export type PageState = (typeof PAGE_STATES)[number];

export type Vote = -1 | 0 | 1;

/** Something a page says is working in the industry. Shared by everyone in it. */
export interface Finding {
	what: string;
	format: FormatId | "";
	sourceUrl: string;
}

/** How a video is built, for somebody to build one the same way: never its own words. */
export interface Built {
	opening: string;
	story: string;
	/** What it asks people to do; empty when it asks nothing. */
	ask: string;
}

/** A post that did better than its account usually does, or one whose numbers Claude saw on the web. */
export interface RankedPost {
	/** The industry account's id, or the person's own connection's. */
	accountId: string;
	account: string;
	platform: string;
	url: string;
	text: string;
	postedAt: string | null;
	/** Null is a number the service does not give. */
	views: number | null;
	likes: number | null;
	comments: number | null;
	shares: number | null;
	/** Times what the account's posts usually get; null where that is not known: too few of its posts were read, or Claude found this one on the web. */
	times: number | null;
	/** The page Claude saw the numbers on; empty when they come from a service. */
	sourceUrl: string;
	/** The kind of post it is (study.ts), where that is known. */
	kind?: string;
	built?: Built;
	/** How long the video is, where the service says. */
	seconds?: number;
	/** From before the months that count, shown because nothing newer did well: it is shown with its month. */
	older?: true;
}

/** What posts of one kind usually get: the middle of how many times its account's usual each got. */
export interface Score {
	posts: number;
	times: number;
}
/** How a kind of post does for the business and in its market; null with too few of them to say. */
export interface KindScore {
	name: string;
	own: Score | null;
	market: Score | null;
	/** What follows from the numbers, for one kind each. */
	next?: "more" | "less" | "try";
}
/** Whose posts a kind is scored by, in the order shown. */
export const SCORED = ["own", "market"] as const;
/** From so many times the usual on, a kind does well: up to it, the difference says little. */
export const WELL = 1.2;
/** Pure: whether the numbers of kinds say anything. Where each gets about its usual, nobody learns from them what to post. */
export const kindsTell = (kinds: readonly KindScore[]): boolean => kinds.some((k) => k.next !== undefined || SCORED.some((whose) => (k[whose]?.times ?? 0) >= WELL));
/** Pure: how many times the usual, as it is told: from ten on, a tenth says nothing. */
export const timesTold = (times: number): number => (times < 10 ? times : Math.round(times));
/** What Claude said of a business's posts and its market's (study.ts). */
export interface Study {
	/** What it is written in, as an English name. */
	language: string;
	kinds: KindScore[];
	/** The kind of each post, by its address, also of a kind with too few posts to count. */
	of: Record<string, string>;
	/** How videos of the market are built, in that language, by the post's address. */
	built: Record<string, Built>;
}
/** Posts as they are shown among words in `language`, with what a study said of each in that language. How a video is built is kept in English (market-videos.ts). */
export const studied = (posts: readonly RankedPost[], study: Study | null | undefined, language: string): RankedPost[] => {
	const said = study?.language === language ? study : null;
	return posts.map(({ built: english, ...p }) => {
		const kind = said?.of[p.url];
		const built = language === "English" ? english : said?.built[p.url];
		return { ...p, ...(kind ? { kind } : {}), ...(built ? { built } : {}) };
	});
};

export interface PostsRead {
	posts: RankedPost[];
	readAt: string | null;
	/** Accounts the button would read now, and those it could with an Apify key. */
	accounts: number;
	/** This site pays for the reading, the first of the person's own posts. */
	free?: boolean;
	/** The button also looks for the market's most watched posts, which nobody did this week. */
	search?: boolean;
	needApify: number;
	/** About the most Apify credit it uses, in US dollars: see PostNumbers.sharedKey for whose. */
	usd: number;
}

/** The work on posts, a request each: read the person's own; search their market for its most watched, read its accounts', and see how the best videos are built. */
export const POST_STEPS = ["own", "search", "market", "videos"] as const;
export type PostStep = (typeof POST_STEPS)[number];

export interface PostNumbers {
	hasApify: boolean;
	/** The Apify key is one shared with them: its owner pays for the reading. */
	sharedKey: boolean;
	own: PostsRead;
	market: PostsRead;
	/** Accounts the last reading could not read. */
	failed?: string[];
}

export interface PlanIdea {
	id: string;
	/** The video's first line. */
	opening: string;
	style: string;
	format: FormatId | "";
	/** Where it fits best: a platform id, or empty. */
	platform: string;
	why: string;
	/** The page the reason comes from; empty when it is Claude's own judgement. */
	sourceUrl: string;
	/** The last day to have it filmed, YYYY-MM-DD, for one about something that passes. */
	filmBy?: string;
	vote: Vote;
	usedAt: string | null;
	madeAt: string;
}

export interface ContentPlan {
	summary: string;
	audience: string;
	reviews: PlanReview[];
	/** Shared accounts of the industry (industry_accounts). */
	watch: Array<IndustryAccount & { why: string }>;
	/** Every idea they were given, the newest plan's first. */
	ideas: PlanIdea[];
	/** Each with the page it comes from. */
	rules: Array<{ rule: string; sourceUrl: string }>;
	/** Which kinds of post work; missing from a plan made before it was kept, or without posts to say it from. */
	kinds?: KindScore[];
	/** What only the business's owner can do, the most pressing first. */
	todo?: string[];
}

/** Why a plan cannot be made now. */
export type PlanBlock = "industry" | "pages" | "newsletter" | "unavailable";

export interface PlanState {
	plan: ContentPlan | null;
	/** What is working in their industry and area. */
	market: Finding[];
	madeAt: string | null;
	running: boolean;
	blocked: PlanBlock | null;
	/** Where the accounts to watch are looked for, when there is an industry. */
	industry: string;
	area: string;
	/** What a pipeline's `agent.steerList` holds to be steered by this person's plan. */
	steerId: string;
}

const STEER = "content-plan:";
/** The person is in it: someone else who runs a shared pipeline does not bring their own plan to it. */
export const planSteerId = (userId: string): string => STEER + userId;
export const isPlanSteer = (listId: string): boolean => listId.startsWith(STEER);

const LINE = 400;
function joined(parts: string[]): string {
	const all = parts.filter(Boolean).join(" ");
	return all.length > LINE ? `${all.slice(0, LINE - 1).trimEnd()}…` : all;
}
const stop = (text: string): string => (text && !/[.!?。！？।]$/.test(text) ? `${text}.` : text);

/** Whether the last day to film an idea has been. */
export const isOver = ({ filmBy }: Pick<PlanIdea, "filmBy">): boolean => filmBy !== undefined && filmBy < new Date().toISOString().slice(0, 10);

/** The ideas to go by: the ones they liked, then the newest plan's others. One they turned down, or that it is too late for, is never among them. */
export function goodIdeas(ideas: readonly PlanIdea[], max = 6): PlanIdea[] {
	const newest = ideas.reduce((at, i) => (i.madeAt > at ? i.madeAt : at), "");
	return [...ideas.filter((i) => i.vote === 1), ...ideas.filter((i) => i.vote === 0 && i.madeAt === newest)].filter((i) => !isOver(i)).slice(0, max);
}

/** For Clip Ideas: who it is for and the openings to look for. */
export function planIdeasLine(plan: ContentPlan | null): string {
	if (!plan) return "";
	const ideas = goodIdeas(plan.ideas);
	return joined([plan.audience ? stop(`For ${plan.audience}`) : "", ideas.length ? `Openings to look for: ${ideas.map((i) => `"${i.opening}"`).join(", ")}.` : ""]);
}

/** For post texts: who they are for and the rules to keep. */
export function planPostsLine(plan: ContentPlan | null): string {
	if (!plan) return "";
	return joined([plan.audience ? stop(`Written for ${plan.audience}`) : "", ...plan.rules.map((r) => stop(r.rule))]);
}

export interface PlanWords {
	title: string;
	accounts: string;
	unread: string;
	watch: string;
	ideas: string;
	rules: string;
	source: string;
	todo?: string;
	/** Said of an idea with a last day to film it. */
	filmBy?: (day: string) => string;
}

/** The plan as a document. What it says came from web pages, so nothing in it can become markup. */
export function planMarkdown(plan: ContentPlan, words: PlanWords): string {
	const safe = (text: string) => text.replace(/[\\`*_[\]<>#|]/g, "\\$&");
	const said = (...parts: Array<string | undefined>) => parts.flatMap((t) => (t ? [safe(stop(t))] : [])).join(" ");
	const link = (url: string) => (url ? ` ([${safe(words.source)}](${url.replace(/[()\s<>]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}))` : "");
	const part = (heading: string, lines: string[]) => (lines.length ? `## ${heading}\n\n${lines.join("\n")}` : "");
	return `${[
		`# ${words.title}`,
		safe(plan.summary),
		part(words.todo ?? "", words.todo ? (plan.todo ?? []).map((t) => `- ${said(t)}`) : []),
		part(words.accounts, plan.reviews.map((r) => `- ${safe(r.url)}: ${r.read ? said(r.there, r.works, r.fix) : words.unread}`)),
		part(words.watch, plan.watch.map((w) => `- ${safe(w.name)}: ${said(w.style, w.why)}${link(w.profileUrl)}`)),
		part(words.ideas, goodIdeas(plan.ideas, 50).map((i, n) => `${n + 1}. “${safe(i.opening)}” ${said(i.style, i.why, i.filmBy && words.filmBy?.(i.filmBy))}${link(i.sourceUrl)}`)),
		part(words.rules, plan.rules.map((r) => `- ${safe(stop(r.rule))}${link(r.sourceUrl)}`)),
	]
		.filter(Boolean)
		.join("\n\n")}\n`;
}
