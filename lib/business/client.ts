/** The browser's side of /api/account/business, /api/account/business/places, /api/research/* and /api/plan/<name>/research. Each throws when the answer is not a good one. */
import type { Goal } from "@/lib/onboarding/goals";
import type { ClientStep, Refused, ResearchState } from "./client-plan";
import type { IdeaDraft, Length } from "./idea-video";
import type { IdeaVideos } from "./idea-video-store";
import type { WeeklyState } from "./plan-week";
import type { ContentPlan, PlanState, PostNumbers, PostStep, Vote } from "./plan";
import type { BusinessState, IndustryAccount, Option, Reach } from "./profile";

const BUSINESS = "/api/account/business";
const ACCOUNTS = "/api/research/industry-accounts";
const PLAN = "/api/research/plan";

/** What the server did not take of a plan's research: which field, or the person's own key and what is wrong with it. */
export class ResearchRefused extends Error {
	constructor(
		readonly problem: string,
		readonly key = false,
	) {
		super(problem);
	}
}

/** What was typed is not a public website address. */
export class WebsiteRefused extends Error {}

async function ask<T>(url: string, method = "GET", body?: unknown): Promise<T> {
	const res = await fetch(url, {
		method,
		credentials: "same-origin",
		...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
	});
	if (res.ok) return (await res.json()) as T;
	const said = (await res.json().catch(() => null)) as { problem?: unknown } | null;
	if (said?.problem === "website") throw new WebsiteRefused();
	throw new Error(`${url} ${res.status}`);
}

/** Throws for an answer without the profile too, so no screen has to check. */
async function state(answer: Promise<BusinessState>): Promise<BusinessState> {
	const got = await answer;
	if (!got.profile || !Array.isArray(got.industries)) throw new Error("no profile");
	return got;
}

export const loadBusiness = () => state(ask(BUSINESS));
export const saveBusiness = (change: { website?: string; industries?: string[]; reach?: Reach | null; places?: string[] }) => state(ask(BUSINESS, "PUT", change));
/** Takes up to a minute or two. */
export const lookUpBusiness = () => state(ask(`${BUSINESS}/lookup`, "POST"));

export async function searchPlaces(text: string): Promise<Option[]> {
	if (text.trim().length < 2) return [];
	return (await ask<{ places: Option[] }>(`/api/account/business/places?q=${encodeURIComponent(text)}`)).places;
}

type Found = { accounts: IndustryAccount[]; searched: boolean };
export const loadAccounts = (industry: string, area: string) => ask<Found>(`${ACCOUNTS}?${new URLSearchParams({ industry, area })}`);
/** Has Claude look, when nobody had, or for `more` to add to what is kept. Takes up to a few minutes. */
export const findAccounts = (industry: string, area: string, more = false) => ask<Found>(ACCOUNTS, "POST", { industry, area, more });

/** Throws for an answer that is not a plan's state. */
async function plan(answer: Promise<PlanState>): Promise<PlanState> {
	const got = await answer;
	if (typeof got?.steerId !== "string") throw new Error("no plan state");
	return got;
}
export const loadPlan = () => plan(ask(PLAN));
/** Has Claude see which kinds of post work, then write the plan. Takes a few minutes. */
export async function makePlan(locale: string): Promise<PlanState> {
	// A request of its own: the two together outlast one. A plan can do without it.
	await ask(PLAN, "POST", { locale, study: true }).catch(() => null);
	return plan(ask(PLAN, "POST", { locale }));
}
/** A line of the plan a pipeline is steered by: "" when it is someone else's or cannot be read. */
export async function planLineFor(listId: string, lineOf: (plan: ContentPlan | null) => string): Promise<string> {
	const got = await ask<{ plan: ContentPlan | null }>(`${PLAN}?${new URLSearchParams({ steer: listId })}`).catch(() => null);
	return lineOf(got?.plan ?? null);
}

export const changeIdea = (id: string, change: { vote?: Vote; used?: true }) => ask<{ ok: true }>("/api/research/ideas", "PATCH", { id, ...change });

/** Throws for an answer that is not the posts. */
async function posts(answer: Promise<PostNumbers>): Promise<PostNumbers> {
	const got = await answer;
	if (!Array.isArray(got?.own?.posts) || !Array.isArray(got.market?.posts)) throw new Error("no posts");
	return got;
}
const POSTS = "/api/research/posts";
export const loadPosts = (locale: string) => posts(ask(`${POSTS}?${new URLSearchParams({ locale })}`));
/** One step of reading posts. Takes up to a few minutes, and may use their Apify credit. */
const readStep = (step: PostStep, locale: string) => posts(ask(POSTS, "POST", { step, locale }));
/** Reads the person's own posts, or their market's: what a search of it finds first, then how the best are built. */
export async function readPosts(which: "own" | "market", locale: string): Promise<PostNumbers> {
	if (which === "own") return readStep("own", locale);
	// The posts are there without these two.
	await readStep("search", locale).catch(() => null);
	const read = await readStep("market", locale);
	return { ...(await readStep("videos", locale).catch(() => read)), failed: read.failed };
}

/** The research of the plan page at /plan/<name>. */
const researchOf = (plan: string) => `/api/plan/${encodeURIComponent(plan)}/research`;
/** `list`: something every good answer has. */
async function askResearch<T extends object>(url: string, method = "GET", body?: unknown, list = "offered"): Promise<T> {
	const res = await fetch(url, { method, credentials: "same-origin", ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
	const got = (await res.json().catch(() => null)) as (T & { problem?: string; error?: string; key?: boolean }) | null;
	if (res.ok && Array.isArray((got as Record<string, unknown> | null)?.[list])) return got as T;
	throw got?.key ? new ResearchRefused(got.error ?? "", true) : got?.problem ? new ResearchRefused(got.problem) : new Error(`${url} ${res.status}`);
}
export interface ResearchFields {
	website: string;
	/** Addresses of profiles and of other public pages. */
	accounts: string[];
	goals: Goal[];
	chosen: string[];
	words: string;
	area: string;
}
/** `picked`: the offered directions that its price is to be for instead of the saved ones, by their number, such as "0,2". */
export const loadResearch = (plan: string, picked?: string) => askResearch<ResearchState>(`${researchOf(plan)}${picked === undefined ? "" : `?chosen=${picked}`}`);
/** What it could not take is in `refused`; the rest is kept. */
export const changeResearch = (plan: string, change: Partial<ResearchFields>) => askResearch<ResearchState & { refused: Refused }>(researchOf(plan), "PATCH", change);
/** The weekly readings of its numbers, for the plan's own people. `usd`: the most to use of their Apify credit in 30 days; null: off. */
export const loadWeekly = (plan: string) => askResearch<WeeklyState>(`${researchOf(plan)}/weekly`, "GET", undefined, "reads");
export const switchWeekly = (plan: string, usd: number | null) => askResearch<WeeklyState>(`${researchOf(plan)}/weekly`, "PUT", { usd }, "reads");
/** One step of the work. Takes up to a few minutes. `apify`: false where none of the person's credit is to be used. */
export const runResearchStep = (plan: string, step: ClientStep, locale: string, apify = true) => askResearch<ResearchState & { failed: string[] }>(`${researchOf(plan)}/run`, "POST", { step, locale, apify });

/** The videos of a plan's ideas, for those who may change the plan. */
const scriptsOf = (plan: string) => `/api/plan/${encodeURIComponent(plan)}/scripts`;
async function askScripts<T extends object>(url: string, method: string, body: unknown, has: string): Promise<T> {
	const res = await fetch(url, { method, credentials: "same-origin", ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
	const got = (await res.json().catch(() => null)) as (T & { problem?: string; error?: string; key?: boolean }) | null;
	if (res.ok && got && has in got) return got;
	throw got?.key ? new ResearchRefused(got.error ?? "", true) : got?.problem ? new ResearchRefused(got.problem) : new Error(`${url} ${res.status}`);
}
export const loadIdeaVideos = (plan: string) => askScripts<IdeaVideos>(scriptsOf(plan), "GET", undefined, "drafts");
/** Has Claude write the script of one idea, or without `opening` of every idea that has none. Takes a minute or two. */
export const writeIdeaScripts = (plan: string, locale: string, one: { opening?: string; length?: Length } = {}) => askScripts<IdeaVideos>(scriptsOf(plan), "POST", { ...one, locale }, "drafts");
export const saveIdeaDraft = async (plan: string, opening: string, draft: IdeaDraft): Promise<IdeaDraft> => (await askScripts<{ draft: IdeaDraft }>(scriptsOf(plan), "PATCH", { opening, draft }, "draft")).draft;
