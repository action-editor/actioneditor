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
}

export type Vote = -1 | 0 | 1;

/** Something a page says is working in the industry. Shared by everyone in it. */
export interface Finding {
	what: string;
	format: FormatId | "";
	sourceUrl: string;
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
	/** Times what the account's posts usually get; null for a post Claude found on the web. */
	times: number | null;
	/** The page Claude saw the numbers on; empty when they come from a service. */
	sourceUrl: string;
}

export interface PostsRead {
	posts: RankedPost[];
	readAt: string | null;
	/** Accounts the button would read now, and those it could with an Apify key. */
	accounts: number;
	needApify: number;
	/** About the most Apify credit it uses, in US dollars: see PostNumbers.sharedKey for whose. */
	usd: number;
}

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
		part(words.accounts, plan.reviews.map((r) => `- ${safe(r.url)}: ${r.read ? said(r.there, r.works, r.fix) : words.unread}`)),
		part(words.watch, plan.watch.map((w) => `- ${safe(w.name)}: ${said(w.style, w.why)}${link(w.profileUrl)}`)),
		part(words.ideas, goodIdeas(plan.ideas, 50).map((i, n) => `${n + 1}. “${safe(i.opening)}” ${said(i.style, i.why, i.filmBy && words.filmBy?.(i.filmBy))}${link(i.sourceUrl)}`)),
		part(words.rules, plan.rules.map((r) => `- ${safe(stop(r.rule))}${link(r.sourceUrl)}`)),
	]
		.filter(Boolean)
		.join("\n\n")}\n`;
}
