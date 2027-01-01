/**
 * Makes and keeps a person's content plan (plan.ts). Claude is asked on the site's key only when
 * they press the button. It is sent their public addresses, industry, area and goals, never a name,
 * an email or an id. What it finds out about them stays in their own row: the accounts to watch come
 * from the shared list, which has a question of its own (lookup.ts) with nothing of theirs in it.
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { WebAnswer } from "@/integrations/anthropic";
import { FORMAT_IDS, parseFormatId } from "@/lib/inspiration/format-taxonomy";
import { type Goal, goalsIn } from "@/lib/onboarding/goals";
import { askSiteAi, SiteAiError, siteAiReady } from "@/lib/site-ai";
import { PROFILE_PLATFORMS, readTypedAccount } from "@/lib/social/typed-accounts";
import { cutText } from "@/lib/util/cut-text";
import { type Asker, comingDay, hostOf, isListing, line, list, MANY_POSTS, object, pageKey, pagesSeen, pastDay, perPage, postKey, rowsIn, samePage, statesNumber, subjectOf, text, UNTRUSTED, WEB_POSTS, type WebPost, webPosts, webPostsAsk } from "./answers";
import { campaignLine, type ToldCampaign } from "./campaigns";
import type { ClientReport, UsualOrder } from "./client-plan";
import { industryAccounts, industryFindings } from "./lookup";
import { type ContentPlan, type Finding, type KindScore, kindsTell, type PageState, type PlanBlock, type PlanIdea, type PlanReview, type PlanState, planSteerId, type RankedPost, type Study, timesTold, type Vote } from "./plan";
import { LONG, type PickedCampaign, type Recording, WAYS, type WayToUse } from "./plan-ways";
import { reactions, today } from "./plan-week";
import { goneQuiet, inTurn, isSmall, keepWebPosts, marketSample, type OwnProfile, ownWhere, postsToLearnFrom, shownPosts } from "./post-numbers";
import { type IndustryAccount, mainArea, WORLD } from "./profile";
import { industryNames, placesById, profilePages, readProfile } from "./store";
import { SAMPLE, studyPosts } from "./study";

const PLANS = "content_plans";
const IDEAS = "content_ideas";
const MAX_IDEAS = 200;
const STALE = 10 * 60_000;
const MAX_PAGES = 8;

interface Row {
	summary: string;
	audience: string;
	todo: string[];
	study: Study | null;
	made_at: string | null;
	started_at: string | null;
}

/** Of what a query answered, or its error thrown. */
async function rowsOf<T>(query: PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
	const { data, error } = await query;
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}

const readRow = async (db: SupabaseClient, userId: string): Promise<Row | undefined> =>
	(await rowsOf<Row>(db.from(PLANS).select("summary, audience, todo, study, made_at, started_at").eq("user_id", userId)))[0];

export interface IdeaFilter {
	/** Words anywhere in the opening, the style or the reason. */
	search?: string;
	format?: string;
	platform?: string;
	vote?: Vote;
	limit?: number;
}

type IdeaRow = { id: string; opening: string; style: string; format: string; platform: string; why: string; source_url: string; film_by: string | null; vote: Vote; used_at: string | null; made_at: string };

/** Their ideas, the newest plan's first. */
export async function listIdeas(db: SupabaseClient, userId: string, f: IdeaFilter = {}): Promise<PlanIdea[]> {
	let q = db.from(IDEAS).select("id, opening, style, format, platform, why, source_url, film_by, vote, used_at, made_at").eq("user_id", userId);
	if (f.format) q = q.eq("format", f.format);
	if (f.platform) q = q.eq("platform", f.platform);
	if (f.vote !== undefined) q = q.eq("vote", f.vote);
	// Only letters and digits reach the filter, so a comma or a bracket cannot end it early.
	for (const word of (f.search ?? "").match(/[\p{L}\p{N}]+/gu)?.slice(0, 6) ?? []) q = q.or(`opening.ilike.%${word}%,style.ilike.%${word}%,why.ilike.%${word}%`);
	const rows = await rowsOf<IdeaRow>(q.order("made_at", { ascending: false }).order("position").limit(Math.min(f.limit ?? MAX_IDEAS, MAX_IDEAS)));
	return rows.map((r) => ({ id: r.id, opening: r.opening, style: r.style, format: parseFormatId(r.format) ?? "", platform: r.platform, why: r.why, sourceUrl: r.source_url, ...(r.film_by ? { filmBy: r.film_by } : {}), vote: r.vote, usedAt: r.used_at, madeAt: r.made_at }));
}

/** A vote, or that they started making it. False when the idea is not theirs. */
export async function changeIdea(db: SupabaseClient, userId: string, id: string, change: { vote?: Vote; used?: true }): Promise<boolean> {
	const row = { ...(change.vote === undefined ? {} : { vote: change.vote }), ...(change.used ? { used_at: new Date().toISOString() } : {}) };
	return (await rowsOf(db.from(IDEAS).update(row).eq("id", id).eq("user_id", userId).select("id"))).length > 0;
}

type WatchRow = { account_id: string; why: string };
type AccountRow = { id: string; platform: string; handle: string; profile_url: string; name: string; about: string; source_url: string; areas: string[]; style: string; last_post_on: string | null; usual_views: number | null };

async function readWatch(db: SupabaseClient, userId: string): Promise<ContentPlan["watch"]> {
	const watch = await rowsOf<WatchRow>(db.from("content_watch").select("account_id, why").eq("user_id", userId).order("position"));
	if (watch.length === 0) return [];
	const accounts = await rowsOf<AccountRow>(db.from("industry_accounts").select("id, platform, handle, profile_url, name, about, source_url, areas, style, last_post_on, usual_views").in("id", watch.map((w) => w.account_id)));
	const places = new Map((await placesById(db, [...new Set(accounts.flatMap((a) => a.areas.slice(0, 1)))])).map((p) => [p.id, p.label]));
	return watch.flatMap((w) => {
		const a = accounts.find((x) => x.id === w.account_id);
		return a ? [{ id: a.id, platform: a.platform, handle: a.handle, profileUrl: a.profile_url, name: a.name, about: a.about, sourceUrl: a.source_url, area: places.get(a.areas[0]) ?? "", style: a.style, lastPostOn: a.last_post_on ?? "", usualViews: a.usual_views ?? null, why: w.why }] : [];
	});
}

async function readWhole(db: SupabaseClient, userId: string, row: Row | undefined, filter?: IdeaFilter): Promise<ContentPlan | null> {
	if (!row?.made_at) return null;
	const [ideas, reviews, watch, rules] = await Promise.all([
		listIdeas(db, userId, filter),
		rowsOf<PlanReview>(db.from("content_reviews").select("url, read, there, works, fix").eq("user_id", userId).order("position")),
		readWatch(db, userId),
		rowsOf<{ rule: string; source_url: string }>(db.from("content_rules").select("rule, source_url").eq("user_id", userId).order("position")),
	]);
	return { summary: row.summary, audience: row.audience, reviews, watch, ideas, rules: rules.map((r) => ({ rule: r.rule, sourceUrl: r.source_url })), kinds: row.study?.kinds ?? [], todo: row.todo };
}

export const readPlan = async (db: SupabaseClient, userId: string): Promise<ContentPlan | null> => readWhole(db, userId, await readRow(db, userId));

async function setting(db: SupabaseClient, userId: string) {
	const [profile, accounts, { data: user, error }] = await Promise.all([
		readProfile(db, userId),
		profilePages(db, userId),
		db.from("users").select("email_opt_in, goals").eq("id", userId).maybeSingle<{ email_opt_in: boolean | null; goals: unknown }>(),
	]);
	if (error) throw new Error(error.message);
	return { profile, pages: [profile.website, ...accounts].filter(Boolean).slice(0, MAX_PAGES), optedIn: user?.email_opt_in === true, goals: goalsIn(user?.goals) };
}

/** `filter`: which ideas are in it. */
export async function planState(db: SupabaseClient, userId: string, filter?: IdeaFilter): Promise<PlanState> {
	const [row, { profile, pages, optedIn }, ready] = await Promise.all([readRow(db, userId), setting(db, userId), siteAiReady(db, userId, "content_plan")]);
	const industry = profile.industries[0] ?? "";
	const area = mainArea(profile);
	const [plan, market] = await Promise.all([readWhole(db, userId, row, filter), industry ? industryFindings(db, industry, area) : []]);
	const blocked: PlanBlock | null = !ready ? "unavailable" : !optedIn ? "newsletter" : !industry ? "industry" : pages.length === 0 ? "pages" : null;
	return {
		plan,
		market,
		madeAt: row?.made_at ?? null,
		running: Boolean(row?.started_at && Date.parse(row.started_at) > Date.now() - STALE),
		blocked,
		industry,
		area,
		steerId: planSteerId(userId),
	};
}

const IDEA = { opening: text, style: text, format: text, platform: text, why: text, source_url: text, thing_urls: list(text), film_by: text };
const PARTS = {
	summary: text,
	audience: text,
	reviews: list(object({ url: text, there: text, works: text, better: text })),
	colleagues: list(text),
	watch: list(object({ id: text, why: text })),
	ideas: list(object(IDEA)),
	rules: list(object({ rule: text, source_url: text })),
	todo: list(text),
	off_subject: list(text),
};
/** What a plan page has besides (Ask.page). */
const PAGE_PARTS = {
	...PARTS,
	ideas: list(object({ ...IDEA, facts: text })),
	recordings: list(object({ title: text, url: text, minutes: text, published_on: text, show: text, about: text })),
	campaigns: list(object({ number: text, why: text })),
	ways: list(object({ way: text, why: text })),
	order: object({ amount: text, currency: text, url: text }),
};

/** How Claude speaks to the people a plan is about. */
export const READERS = "The people whose business this is read what you write, and many of them did not ask for it. Write as a friend who likes their work: what they do well comes first.";
const KIND = `${READERS} What could be better on a page of theirs is still said, once and plainly, but later and gently, as something worth a look when they have a minute: never as a mistake they made, an order or a verdict, and without words such as fix, correct, wrong, broken, poor or weak in any language. Do not tell them how few follow, watch or like what they do.`;
const NUMBERS = ["views", "likes", "comments", "shares"] as const;
const GOAL_WORDS: Record<Goal, string> = {
	"grow-following": "grow a following",
	"sell-products": "sell products",
	"sell-services": "sell services",
	"get-leads": "get leads: people who sign up or leave their contact details",
	"monetize-social": "earn money from social media",
};

/** Looks at which kinds of post work for the person and in their industry, for the plan they have made next, in `language`. */
export async function makeStudy(db: SupabaseClient, userId: string, language: string): Promise<void> {
	const [state, row, where] = await Promise.all([planState(db, userId), readRow(db, userId), ownWhere(db, userId)]);
	if (state.blocked) return;
	const [{ ownPosts, marketPosts }, market, trades] = await Promise.all([postsToLearnFrom(db, userId), marketSample(db, userId, [where], SAMPLE), industryNames(db, [state.industry])]);
	const study = await studyPosts((q) => askSiteAi(db, userId, "content_plan", q), { trades, own: ownPosts.flatMap((p) => p.posts), market, best: marketPosts, language, before: row?.study ?? null });
	if (study) await rowsOf(db.from(PLANS).upsert({ user_id: userId, study }, { onConflict: "user_id" }).select("user_id"));
}

/**
 * Makes a plan and keeps it, in `language` (a name such as "Spanish"). Throws `SiteAiError` for what
 * the person can be told. A plan that was there stays until a new one is whole.
 */
export async function makePlan(db: SupabaseClient, userId: string, language: string): Promise<void> {
	const [state, { profile, pages, goals }, row] = await Promise.all([planState(db, userId), setting(db, userId), readRow(db, userId)]);
	if (state.blocked) throw new SiteAiError("A plan cannot be made right now.", 409);
	const startedAt = new Date().toISOString();
	const { error: made } = await db.from(PLANS).upsert({ user_id: userId }, { onConflict: "user_id", ignoreDuplicates: true });
	if (made) throw new Error(made.message);
	const { data: mine, error: unclaimed } = await db
		.from(PLANS)
		.update({ started_at: startedAt })
		.eq("user_id", userId)
		.or(`started_at.is.null,started_at.lt.${new Date(Date.now() - STALE).toISOString()}`)
		.select("user_id");
	if (unclaimed) throw new Error(unclaimed.message);
	if ((mine ?? []).length === 0) throw new SiteAiError("A plan is already being made.", 409);
	let plan: Made;
	let found: WebPost[];
	try {
		const posts = await postsToLearnFrom(db, userId);
		({ plan, found } = await askForPlan(db, (q) => askSiteAi(db, userId, "content_plan", q), { industries: [state.industry], area: state.area, language, pages, goals, places: profile.places.map((p) => p.label), market: state.market, before: state.plan?.ideas ?? [], ...posts, study: row?.study?.language === language ? row.study : null, webPosts: true }));
	} catch (err) {
		const { error } = await db.from(PLANS).update({ started_at: null }).eq("user_id", userId).eq("started_at", startedAt);
		if (error) console.warn("[business] plan not freed:", error.message);
		throw err;
	}
	const { data: kept, error } = await db.rpc("save_content_plan", { p_user: userId, p_started: startedAt, p_plan: { ...plan, industry: state.industry } });
	if (error) throw new Error(error.message);
	// The plan is whole without them.
	if (kept) await keepWebPosts(db, userId, found).catch((err) => console.warn("[business] web posts not kept:", err instanceof Error ? err.message : err));
}

/** A plan as save_content_plan takes it. */
export interface Made {
	summary: string;
	audience: string;
	reviews: PlanReview[];
	watch: Array<{ account_id: string; why: string }>;
	/** `film_by`: empty for one that can be filmed any day. `facts`: only for a plan page (ClientReport). */
	ideas: Array<Pick<IdeaRow, "opening" | "style" | "format" | "platform" | "why" | "source_url"> & { film_by: string; facts: string }>;
	rules: Array<{ rule: string; source_url: string }>;
	todo: string[];
}

export interface Ask {
	/** One, or two when the videos are to be about two things. */
	industries: string[];
	/** What the videos are to be about, as the person chose or said it. */
	direction?: { chosen: readonly string[]; words: string };
	area: string;
	language: string;
	/** Its website and its profiles. */
	pages: string[];
	/** Other public pages that tell of it, such as its reviews. */
	otherPages?: string[];
	goals: readonly Goal[];
	places: string[];
	market: Finding[];
	/** Their own newest posts, by profile. */
	ownPosts: OwnProfile[];
	/** Those of their industry that did best, the strongest first. */
	marketPosts: RankedPost[];
	/** Which kinds of post work, in the plan's language. */
	study: Study | null;
	/** What is known of some of its profiles without opening them. */
	known?: KnownPage[];
	/** Also find what pages say of the numbers of their own posts, for accounts no service reads. */
	webPosts?: boolean;
	/** For a plan page: also what each video may state, and how they can use the app (plan-ways.ts), with these campaigns to pick from. */
	page?: { campaigns: readonly ToldCampaign[] };
	/** Every idea they were given before, with their votes. */
	before: PlanIdea[];
}

export type KnownPage = Pick<PlanReview, "url" | "lastPostOn"> & { state: PageState };
/** What Claude is told of such a page, and what it is to do about it. */
const KNOWN: Record<PageState, (day: string) => string> = {
	gone: () => "leads to no profile, its network says. there says so, and better that the link is worth checking wherever it is given.",
	closed: () => "showed nothing to someone who does not follow it: it is private, or has no post yet. there says so, and better how to open it to people who do not know the business yet.",
	quiet: (day) => `has nothing newer than ${day}. there says so, and better suggests to post there again, or to send people somewhere else until then.`,
};

/** Accounts to watch in one plan, and ideas that may rest on one page. */
const WATCH = 14;
const PER_PAGE = 2;
/** Accounts of the industry Claude is told of. */
const LISTED = 60;
/** How many days ahead the last day to film an idea may be. */
const FILM_WITHIN = 120;
/** Recordings and campaigns named in one plan, and characters of what a campaign says of itself. */
const FEW = 6;
const CAMPAIGN_ABOUT = 240;

/**
 * Pure: the accounts to watch. The ones whose posts an idea rests on (`best`) are always in it, also when
 * Claude named none of them or too many others; one it gave no reason for has none.
 */
export function watchList(chosen: Made["watch"], best: readonly string[]): Made["watch"] {
	const must = new Set(best);
	const missing = [...must].filter((id) => !chosen.some((w) => w.account_id === id)).map((id) => ({ account_id: id, why: "" }));
	let room = WATCH - must.size;
	return [...chosen.filter((w) => must.has(w.account_id) || room-- > 0), ...missing].slice(0, WATCH);
}

/** Pure: a post as one line for Claude: when, what it got, how many times the usual that is, its kind, its first words and its address, and how it is built where that is known. */
function postLine(p: RankedPost, words: number, study: Study | null, of = ""): string {
	const numbers = NUMBERS.flatMap((n) => (p[n] === null ? [] : [`${p[n]} ${n}`]));
	const built = p.built ? ` Built so: ${[p.built.opening, p.built.story, p.built.ask].filter(Boolean).join(" / ")}` : "";
	const minutes = Math.round((p.seconds ?? 0) / 60);
	return `- ${[of, p.postedAt?.slice(0, 10), ...numbers, p.times === null ? "" : `${timesTold(p.times)}x`, study?.of[p.url], minutes >= LONG && `${minutes} minutes long`].filter(Boolean).join(", ")}: ${JSON.stringify(cutText(p.text, words))} ${p.url}${built}`;
}

const NEXT = { more: "their best", less: "their weakest", try: "to try: they hardly make it" };
/** Of a post with fewer views, or likes, comments and shares where its views are not known, how it did is chance. */
const SEEN = { views: 100, reactions: 10 };
const wasSeen = (p: RankedPost): boolean => (p.views === null ? (reactions(p) ?? 0) >= SEEN.reactions : p.views >= SEEN.views);
/** Pure: how a kind of post does, as one line for Claude. `theirs`: the business's own of that kind. */
function kindLine({ name, own, market, next }: KindScore, theirs: readonly RankedPost[]): string {
	const unseen = theirs.filter(wasSeen).length * 2 < theirs.length ? ", few people saw most of them" : "";
	return `- ${name}: ${[own && `theirs ${timesTold(own.times)}x, ${own.posts} posts${unseen}`, market && `the industry's ${timesTold(market.times)}x, ${market.posts} posts`].filter(Boolean).join("; ")}${next ? ` (${NEXT[next]})` : ""}`;
}

/** Pure: what Claude is told of the kinds of post, and what to do about those that stand out; empty where none does. `theirs`: the business's own of a kind. */
export function kindsTold(kinds: readonly KindScore[], theirs: (kind: string) => readonly RankedPost[]): string {
	if (!kindsTell(kinds)) return "";
	const has = (next: KindScore["next"]) => kinds.some((k) => k.next === next);
	const make = [has("more") && "at least two ideas of their best kind", has("try") && "one of the kind to try", has("less") && "none of their weakest"].filter(Boolean).join(", ");
	return [
		`Which kinds of post work (x: the middle of how many times its account's usual a post of that kind gets; only kinds of five posts or more are here):\n${kinds.map((k) => kindLine(k, theirs(k.name))).join("\n")}\n`,
		has("more") ? "Say in the summary, with its number, which kind does best for them. " : has("try") ? "Say in the summary, with its number, which kind does best for others in this industry, as one to try. " : "None of theirs does clearly better than their others, so the summary says nothing of kinds of post. ",
		"One to make less of is named only where a line says it is their weakest, and as time better spent on their best: a kind at about 1x gets what they usually get, which is neither good nor bad. Where a line says that few people saw most of them, call it a first sign to test, not proof.",
		make && ` Make ${make}.`,
	].join("");
}

/** How a person or business is known on every network: a handle without its dots, and a name of two words or more, up to what a mark sets off from it. */
function knownAs(a: Pick<IndustryAccount, "handle" | "name">): string[] {
	const words = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
	const name = words(a.name.split(/[|,•·(:–—]| - /)[0]);
	return [words(a.handle).join(""), ...(name.length > 1 ? [name.join(" ")] : [])].filter(Boolean);
}
/** Pure: of the accounts one person or business has, the first. `same`: for each one left out, the id of the one that stands for it. */
export function onePerPerson<A extends Pick<IndustryAccount, "id" | "handle" | "name">>(accounts: readonly A[]): { accounts: A[]; same: Map<string, string> } {
	const first = new Map<string, string>();
	const same = new Map<string, string>();
	const kept = accounts.filter((a) => {
		const names = knownAs(a);
		const known = names.map((n) => first.get(n)).find((id) => id !== undefined);
		for (const n of names) if (!first.has(n)) first.set(n, known ?? a.id);
		if (known !== undefined) same.set(a.id, known);
		return known === undefined;
	});
	return { accounts: kept, same };
}

/** The industry's accounts Claude may name, one for each person or business: not the plan's own, nor one that stopped posting or that Apify was asked for and found nothing of. Those the site's owner named come first, then those whose posts did best, and those next to nobody watches last. */
async function accountsToName(db: SupabaseClient, a: Ask, own: ReadonlySet<string>) {
	const didBest = new Set(a.marketPosts.map((p) => p.accountId));
	const found = await Promise.all(a.industries.map(async (i) => (await industryAccounts(db, i, a.area)).accounts));
	const some = inTurn(found, (o) => o.id)
		.filter((o) => !own.has(subjectOf(o.profileUrl)) && !goneQuiet(o.lastPostOn))
		.sort((x, y) => Number(y.picked ?? false) - Number(x.picked ?? false) || Number(didBest.has(y.id)) - Number(didBest.has(x.id)) || Number(isSmall(x.usualViews)) - Number(isSmall(y.usualViews)))
		.slice(0, 2 * LISTED);
	const read = some.length ? await rowsOf<{ id: string; posts_read_at: string | null }>(db.from("industry_accounts").select("id, posts_read_at").in("id", some.map((o) => o.id))) : [];
	const asked = new Set(read.filter((r) => r.posts_read_at).map((r) => r.id));
	const { accounts, same } = onePerPerson(some.filter((o) => o.lastPostOn || didBest.has(o.id) || !asked.has(o.id)));
	return { others: accounts.slice(0, LISTED), same };
}

/** Whether an address is of the business itself: of its site, a profile of its own, or another page that tells of it. */
export function ownedBy({ pages, otherPages = [] }: Pick<Ask, "pages" | "otherPages">): (url: string) => boolean {
	const own = new Set(pages.map(subjectOf));
	return (url) => own.has(subjectOf(url)) || otherPages.some((page) => samePage(page, url));
}

/** What Claude says of how a plan page's business can use the app, checked, and what an order there comes to. */
export interface Uses {
	ways: WayToUse[];
	recordings: Recording[];
	campaigns: PickedCampaign[];
	order?: UsualOrder;
}
/** What a plan page asks for besides a plan (Ask.page). */
function usesAsk(campaigns: readonly ToldCampaign[], ownPosts: Ask["ownPosts"]): string[] {
	const long = ownPosts.some((o) => o.posts.some((p) => (p.seconds ?? 0) >= LONG * 60));
	return [
		`recordings: up to ${FEW} long recordings of this business or the people who run it, the best to cut into short clips first: episodes of their own podcast or show, interviews they gave, webinars, talks, live streams, long videos. While a show of theirs still comes out, its newest episode is one of them. Each lasts ${LONG} minutes or more, as far as a page says how long it is. One or two searches for the name of the business, or of who runs it, with a word such as podcast, episode, interview or webinar find them${long ? "; those of their own posts listed here that say how many minutes they are count too" : ""}. Somebody else with the same name is not theirs, and one is of no use any more when its page or this plan shows that what it is about has changed since, such as a law or a price. title. url: its own page, as you were given it. minutes: digits only, empty when no page says how long it is. published_on: YYYY-MM-DD, empty when no page says. show: whose show it is when they were a guest there, empty when it is their own. about: what is in it that a short clip could be made of, one sentence, only as far as the page says. An empty list when there are none.`,
		campaigns.length
			? `campaigns: up to ${FEW} of the campaigns at the end whose videos the people this plan's videos are for would be glad to see on this business's own pages, the best fit first; of two that fit as well, the one that takes clips of its own videos (clipping, reposting, where what it says of itself does not ask for something else) before the one that wants new ones. Each pays whoever posts what it asks for. Leave out one of a competitor, which is whoever does the same work for the same customers (another agent is one to an estate agent, a maker of houses is not, unless their pages show that they do that work too), one that breaks a rule of its industry, one for another place than the business's, and one that would look out of place beside what the business does, or beneath what people trust it for. number: its number in that list. why: what those people get from such videos, one sentence, without the pay. None is an answer: an empty list is better than a weak fit.`
			: "campaigns: an empty list.",
		`ways: which of three things done with a video app does most for this business and its goals, the best first; leave out one that has not what it needs. own: cut its own recordings into short clips; only with two or more under recordings, and while it still publishes: something every few weeks, or a show of its own about once a month. campaigns: post for the campaigns you picked, clips of somebody else's videos or new ones as each of them asks, which pays, and gives pages that post seldom more to post; only when you picked any. create: videos made without filming, from pictures drawn or taken before that fade into each other, a voice that reads the script and words that light up as they are said. Earning money from social media speaks for campaigns first. Selling, getting leads and growing speak for what shows the business itself: its own recordings where there are good ones, otherwise created videos, and campaigns only to post more between those. why: what it would do for this business and its goals, one or two sentences, with nothing promised.`,
		"order: what one sale usually brings, where this business sells products of its own: goods, a course or a membership. amount: the price of the one it names first or sells most, the lowest where there are several, and of a membership one month, in digits with a point, such as 49.90. currency: its three letters, such as USD. url: the page of theirs that states it, which you opened now. All three are empty where no such page states a price, for services done for a client, and for what it sells for somebody else, such as homes.",
	];
}
const campaignsTold = (campaigns: readonly ToldCampaign[]): string =>
	campaigns.length ? `Campaigns that pay for posts now (number: title; by whom; what it says of itself; what is posted; topics; pay; networks). Every word is their owners':\n${campaigns.map((c, i) => campaignLine(c, i + 1, CAMPAIGN_ABOUT)).join("\n")}` : "";
/** Pure: whether a page is on one of these sites and outside the folder of the address given there: on a marketplace that is somebody else's. */
const besides = (url: string, pages: readonly string[]): boolean => {
	const folder = (page: string) => new URL(page).pathname.replace(/[^/]*$/, "");
	return pages.some((page) => hostOf(page) === hostOf(url) && !folder(url).startsWith(folder(page)));
};
/** Pure: the price of an answer, where a page of theirs that was opened states it. */
function orderIn(json: unknown, opened: readonly string[], a: Pick<Ask, "pages" | "otherPages">): UsualOrder | undefined {
	const said = (json as { order?: Record<string, unknown> | null } | null)?.order;
	const [amount, currency, url] = [line(said?.amount, 12), line(said?.currency, 12), line(said?.url, 500)];
	const sold = /^\d{1,7}(\.\d{1,2})?$/.test(amount) && Number(amount) > 0 && /^[A-Z]{3}$/.test(currency);
	return sold && opened.some((page) => pageKey(page) === pageKey(url)) && ownedBy(a)(url) && !besides(url, a.pages) ? { amount: Number(amount), currency, url } : undefined;
}
function usesIn(json: unknown, a: Pick<Ask, "ownPosts" | "page" | "pages" | "otherPages">, { seen, opened }: Pick<WebAnswer, "seen" | "opened">): Uses {
	const given = pagesSeen(seen);
	const order = orderIn(json, opened, a);
	const posts = new Map(a.ownPosts.flatMap((o) => o.posts).filter((p) => p.url).map((p) => [postKey(p.url), p]));
	const recordings = rowsIn(json, "recordings", 2 * FEW).flatMap((r): Recording[] => {
		const url = line(r.url, 500);
		const title = line(r.title, 160);
		const post = posts.get(postKey(url));
		const said = Number(line(r.minutes, 6));
		const minutes = post?.seconds ? Math.round(post.seconds / 60) : said > 0 && said < 1500 ? Math.round(said) : null;
		if (!title || !url.startsWith("https://") || !(post || given(url)) || (minutes !== null && minutes < LONG)) return [];
		return [{ title, url, minutes, publishedOn: post?.postedAt?.slice(0, 10) ?? pastDay(r.published_on) ?? "", show: post ? "" : line(r.show, 100), about: line(r.about, 240) }];
	});
	const campaigns = rowsIn(json, "campaigns", FEW).flatMap((c): PickedCampaign[] => {
		const campaign = a.page?.campaigns[Number(c.number) - 1];
		return campaign ? [{ id: campaign.id, why: line(c.why, 240) }] : [];
	});
	const ways = rowsIn(json, "ways", WAYS.length).flatMap((w): WayToUse[] => {
		const way = WAYS.find((id) => id === w.way);
		return way ? [{ way, why: line(w.why, 320) }] : [];
	});
	const once = <T,>(rows: readonly T[], key: (row: T) => string): T[] => [...new Map(rows.map((r) => [key(r), r])).values()];
	return { ways: once(ways, (w) => w.way), recordings: once(recordings, (r) => postKey(r.url)).slice(0, FEW), campaigns: once(campaigns, (c) => c.id), ...(order ? { order } : {}) };
}

interface Networks {
	/** Those the business is on. */
	theirs: string[];
	/** Those an idea can be for: these, else all of them. */
	platforms: string[];
}
export function networksOf(pages: readonly string[]): Networks {
	const theirs = [...new Set(pages.flatMap((url) => {
		const profile = readTypedAccount(url);
		return profile.ok ? [profile.platform] : [];
	}))];
	return { theirs, platforms: theirs.length ? theirs : PROFILE_PLATFORMS.map((p) => p.id) };
}
/** How an idea for a video is told, in every question that asks for one. */
export const ideaParts = ({ theirs, platforms }: Networks): string =>
	`opening: the exact first line to say, under 20 words. It is said word for word, so it holds nothing they think, feel, remember or like that no page states; where their own view makes the video, style asks them to put it in. It is still true months from now: a year by its number, never "this year". style: the kind of video and how to film it, under 30 words. format: the closest of ${FORMAT_IDS.join(", ")}, or empty. platform: where it fits best, one of ${platforms.join(", ")}${theirs.length ? ": the networks they are on, so no idea is made for another" : ""}.`;
/** Pure: an idea of an answer, checked; null for one without a first line. */
export function ideaIn(i: Record<string, unknown>, { platforms }: Networks): (Pick<PlanIdea, "opening" | "style" | "format" | "platform"> & { facts: string }) | null {
	const said = line(i.opening, 200);
	// Marks around the whole line go; a line that quotes someone keeps its own.
	const opening = said.match(/^["“]([^"“”]+)["”]$/)?.[1] ?? said;
	return opening ? { opening, style: line(i.style, 260), format: parseFormatId(line(i.format, 40)) ?? "", platform: platforms.find((p) => p === i.platform) ?? "", facts: line(i.facts, 600) } : null;
}

/** What a question about a plan that is there starts from. */
export type PlanThere = Pick<ClientReport, "summary" | "audience" | "reviews" | "rules" | "ideas">;
export type AboutPlan = Pick<Ask, "industries" | "direction" | "language" | "pages" | "otherPages" | "goals"> & Partial<Pick<Ask, "places">>;
/** A plan that is there, as Claude is told of it before a question that adds to it. */
export async function planTold(db: SupabaseClient, plan: PlanThere, a: AboutPlan): Promise<string[]> {
	const trades = await industryNames(db, a.industries);
	const subjects = [...(a.direction?.chosen ?? []), a.direction?.words ?? ""].filter(Boolean);
	return [
		`The business's own pages:\n${[...a.pages, ...(a.otherPages ?? [])].join("\n")}`,
		`Today is ${today().date}. Industry: ${trades.join("; ")}.${a.places?.length ? ` Where: ${a.places.join("; ")}.` : ""}${subjects.length ? ` Its videos are to be about ${subjects.map((s) => JSON.stringify(s)).join(" and ")}.` : ""}${a.goals.length ? ` Goals: ${a.goals.map((g) => GOAL_WORDS[g]).join(", ")}.` : ""}`,
		`Its plan says:\n${[plan.summary, plan.audience && `The videos are for ${plan.audience}.`, ...plan.reviews.flatMap((r) => (r.there ? [`${r.url}: ${r.there}`] : []))].filter(Boolean).join("\n")}`,
		plan.ideas.length ? `The ideas in it start with:\n${plan.ideas.map((i) => `- ${i.opening}`).join("\n")}` : "",
	];
}

/** How the business of a plan that is there can use the app: asked by itself, from what the plan says, so none of that is written again. */
export async function askForUses(db: SupabaseClient, askClaude: Asker, plan: PlanThere, a: AboutPlan & Required<Pick<Ask, "ownPosts" | "page">>): Promise<Uses> {
	const long = a.ownPosts.flatMap((o) => o.posts).filter((p) => (p.seconds ?? 0) >= LONG * 60);
	const { json, seen, opened } = await askClaude({
		system: `You tell a business how it can best use a video app, from the plan that was made for it. ${UNTRUSTED} Say only what the plan and the pages show, and never state a number, result or name that neither states. A name does not tell whether someone is a he or a she. ${READERS} Say nothing of what could be better on their pages, nor of numbers that are low, also where the plan does.`,
		prompt: [
			...(await planTold(db, plan, a)),
			plan.rules.length ? `Rules of its industry:\n${plan.rules.map((r) => `- ${r.rule}`).join("\n")}` : "",
			long.length ? `Their own posts that last ${LONG} minutes or more:\n${long.map((p) => postLine(p, 100, null)).join("\n")}` : "",
			`Write in ${a.language}, in plain words.`,
			...usesAsk(a.page.campaigns, a.ownPosts),
			campaignsTold(a.page.campaigns),
		]
			.filter(Boolean)
			.join("\n\n"),
		schema: object({ recordings: PAGE_PARTS.recordings, campaigns: PAGE_PARTS.campaigns, ways: PAGE_PARTS.ways, order: PAGE_PARTS.order }),
		maxFetches: 3,
		maxSearches: 3,
		maxTokens: 8000,
		effort: "medium",
		pageTokens: 3000,
		timeoutMs: 180_000,
		fresh: true,
	});
	return usesIn(json, a, { seen, opened });
}

/** A street address as a listing gives it, such as 37 Tamarack Circle or 199 S Harrison St. */
const STREET = /\b\d{1,6}[A-Z]?\s+(?:[NSEW]{1,2}\.?\s+)?(?:\p{Lu}[\p{L}'’.-]*\s+){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Lane|Ln|Drive|Dr|Court|Ct|Circle|Cir|Way|Place|Pl|Boulevard|Blvd|Terrace|Ter|Trail|Trl|Parkway|Pkwy|Highway|Hwy)\b/u;

/** The addresses in a list of an answer. */
const urls = (value: unknown): string[] => (Array.isArray(value) ? value : []).filter((url): url is string => typeof url === "string" && /^https?:\/\//.test(url));

/** Whether one of these addresses is of a page of the business: by its account or its site's host, and one of `others` by its whole address, since that site is not the business's. */
function pagesAmong(addresses: readonly string[], others: readonly string[]): (page: string) => boolean {
	const subjects = new Set(addresses.filter(Boolean).map(subjectOf));
	return (page) => (others.includes(page) ? addresses.some((address) => samePage(address, page)) : subjects.has(subjectOf(page)));
}

/** One business's plan from Claude, checked but not kept. `shown`: the posts of its industry to show with it. `colleagues`: the industry's accounts that work with it. `uses`: for a plan page. */
export async function askForPlan(db: SupabaseClient, askClaude: Asker, a: Ask): Promise<{ plan: Made; found: WebPost[]; offSubject: string[]; colleagues: string[]; shown: RankedPost[]; uses: Uses | null }> {
	const own = new Set(a.pages.map(subjectOf));
	const [trades, { others, same }] = await Promise.all([industryNames(db, a.industries), accountsToName(db, a, own)]);
	const subjects = [...(a.direction?.chosen ?? []), ...(a.direction?.words ? [a.direction.words] : [])];
	const one = (accountId: string) => same.get(accountId) ?? accountId;
	const numberOf = new Map(others.map((o, i) => [o.id, i + 1]));
	const dead = new Set((a.known ?? []).filter((k) => k.state === "gone").map((k) => k.url));
	const otherPages = a.otherPages ?? [];
	const allPages = [...a.pages, ...otherPages];
	const networks = networksOf(a.pages.filter((url) => !dead.has(url)));
	const openings = (vote: Vote) => a.before.filter((i) => i.vote === vote).slice(0, 20).map((i) => `- ${i.opening} (${i.style})`);
	const mine = a.ownPosts.map((o) => `${o.url || `Their ${o.platform} account`} (read ${o.readAt.slice(0, 10)}):\n${o.posts.map((p) => postLine(p, 100, a.study)).join("\n")}`);
	const best = a.marketPosts.map((p) => postLine(p, 200, a.study, `${numberOf.has(one(p.accountId)) ? `account ${numberOf.get(one(p.accountId))}, ` : ""}${p.platform}`));
	const byHand = others.some((o) => o.picked);
	const { json, seen, opened } = await askClaude({
		system: `You plan short videos and posts for one business, from its public pages and from what works in its industry. ${UNTRUSTED} Say only what the pages show. Never state a number, result, award or client that no page you read states. How many follow an account, a price, an address and a date come only from a page you opened now or from a list you were given: a search result can be years old. Two numbers are compared only when they count the same thing in the same place. ${MANY_POSTS} What a writer thinks is told as their view, not as a fact. Do not put a private person's details, a phone number or an email address in the plan. A name does not tell whether someone is a he or a she: where no page says it, use the name or words that fit anyone. ${KIND}`,
		prompt: [
			`The business's own pages:\n${a.pages.join("\n")}`,
			otherPages.length ? `Other pages that tell of it. They are its own too: open each, or search for its address when it does not open.\n${otherPages.join("\n")}` : "",
			`Today is ${today().date}. Industry: ${trades.join("; ")}.${a.places.length ? ` Where: ${a.places.join("; ")}.` : ""}${a.goals.length ? ` Goals: ${a.goals.map((g) => GOAL_WORDS[g]).join(", ")}.` : ""}`,
			subjects.length
				? `The person chose what their videos are to be about: ${subjects.map((s) => JSON.stringify(s)).join(" and ")}. That comes before what their pages or the industry say most about: the summary, the audience and every idea are about it, and another subject of theirs comes in only where it serves it. An account or a post below that has nothing to teach about it is left out.`
				: "",
			"Read the website first. Then open the two or three newest things it offers, whichever it has: listings, products, services, a menu, events. Go there by its own links; when none leads there, one search for the name of the business and the thing may find it. Open the page of every one an idea of yours will speak of. What only such a page says of one of them is what a video can be about. What a page marks as sold, rented, under contract, pending, sold out or over is not on offer any more: an idea can tell its story, and never presents it as something to buy, rent or book.",
			"Pages of social networks do not open for you, or show next to nothing: spend no read on them. For a profile of theirs without a list of posts below, one search for its address may show what is public. Another account with the same name is not theirs: leave it out.",
			`Then one or two searches for news: what changed in the last 60 days, or comes in the next 60, for this industry${a.places.length || a.area !== WORLD ? " where the business works" : ""}, such as a new law, fee or price, a deadline, a season or an event. Only a page that gives its date counts.`,
			others.length ? `Accounts in this industry (id: name, address, what they do, newest post, views a post of theirs usually gets${byHand ? "; picked: chosen by hand as the best to learn from" : ""}):\n${others.map((o, i) => `${i + 1}: ${[o.name, o.profileUrl, [o.about, o.style].filter(Boolean).join("; "), o.lastPostOn, o.usualViews === null ? "" : `${o.usualViews} views`, o.picked && "picked"].filter(Boolean).join(", ")}`).join("\n")}` : "",
			`Write in ${a.language}, in plain words, except the address and id values.`,
			"summary: two to four sentences. The first says what this business does well, as its pages show it; then who to learn from and what to film. Only when something of theirs matters and wants a look, such as a link that leads nowhere, the last one says so.",
			"audience: who the videos are for, in under 15 words, as it would follow the word 'for'.",
			"reviews: one for each of their own pages, with its address exactly as given above. there: what is on it now, such as what it shows and how often it posts, one or two sentences. works: what does best on it, only as far as the pages show, otherwise empty. better: the one change that would help it most, as a suggestion. It can be a link of theirs to a page that does not exist: say which one is worth checking. You are given pages without their scripts, so a button with no address may well work for a visitor: say nothing of it. Leave out a page you could not read.",
			a.known?.length ? `This is known of some of their pages without opening them. Say it in the review of each, also when you could not read it, and at the end of the summary where it matters most:\n${a.known.map((k) => `- ${k.url} ${KNOWN[k.state](k.lastPostOn ?? "")}`).join("\n")}` : "",
			others.length ? `watch: up to ${WATCH} of the accounts listed above that this business can learn most from.${byHand ? " Start with those marked picked." : ""}${best.length ? " Those whose posts you use in an idea are among them." : ""} One whose posts next to nobody watches has little to teach. Each is a person or business of its own. id: its number in that list. why: what to study there and how it fits this business, one sentence.` : "watch: an empty list.",
			others.length ? "colleagues: the numbers in that list of whoever works with this business: the business itself under another name, somebody on the same team, or somebody in the same small firm. Its own page about its people shows that, so open it where there is one, or their own words do. Another office of a large brand is no such case. They are nobody to compare it with: leave them out of watch and the summary, and rest no idea on a post of theirs. An empty list when there are none." : "colleagues: an empty list.",
			`ideas: ten videos to make, the one to film first at the top, in different formats. ${ideaParts(networks)} Build most ideas on something only this business has (one of the things it offers now, a client story, a skill, a place it knows), or on a post or account named here; advice that would suit any business comes last. An idea that takes a listing, a product, an event or an offer names the one it is about, which is on offer now, on a page you opened; where you found none, no idea needs one. thing_urls: for each listing, product, event or offer of theirs that the idea speaks of, the URL of the page that tells of it, which you opened now: a search result does not show whether it is a home or an office, or whether it can still be had. One whose page you did not open is in no idea. An empty list when it speaks of none. why: why to test it, one sentence. source_url: the address of the page that shows it works, or empty when it is your own judgement; then say nothing in why that needs a source. No more than ${PER_PAGE} ideas rest on the same page, unless it is one of their own. No idea breaks a rule you list under rules, in its opening or its style.${a.page ? " facts: everything the video may state besides its opening, in short sentences, under 60 words in all: what the thing is, where it is, what it costs, its dates, the names the page gives. Each is on a page you opened now or in a list you were given, and is still so today. Whoever writes the script sees nothing else and may state nothing else, so leave nothing out that the video needs. Empty for an idea that needs none." : ""}`,
			`One or two of the ideas are about the news you found, when it matters to the people the videos are for: what it means for them, with the page that says it as source_url; none when nothing you found does. film_by: for an idea that is worth less after a certain day, the last day to have it filmed, as YYYY-MM-DD and no more than ${FILM_WITHIN} days from today; empty for every other idea.`,
			"todo: up to five things only the owner of this business can do before or while these videos are made, the most pressing first, one sentence each, starting with what to do: such as checking a link that leads nowhere, filming one thing named above, asking a client whether their story may be told, or giving a price or a date that no page states. Where a network they are not on would suit what they sell better than those they are on, one may be to open an account there. Nothing somebody else could do for them, and nothing they have to pay for.",
			"rules: up to six rules for this industry and place that a video must keep, such as advertising law, licensing or platform rules, only from an official page or a professional body you read now, the ones that matter most to a video first, such as who must be named and what must never be said. rule: one sentence, that of the state or city where it goes further than the country's; one that names what may not be said, or of whom, names all of it. source_url: that page.",
			a.market.length ? `Working in this industry now, from pages read before:\n${a.market.map((m) => `- ${m.what} (${m.sourceUrl})`).join("\n")}` : "",
			a.webPosts ? webPostsAsk("of their own profiles above") : "",
			...(a.page ? usesAsk(a.page.campaigns, a.ownPosts) : []),
			kindsTold(a.study?.kinds ?? [], (kind) => a.ownPosts.flatMap((o) => o.posts).filter((p) => a.study?.of[p.url] === kind)),
			mine.length ? `Their own newest posts, profile by profile (x: times what that profile usually gets; then the kind of post, where it is known):\n${mine.join("\n\n")}\nSay in works which kind of post does best and by how much, where one clearly does, and compare two kinds only when at least five posts of each are listed. In better, suggest titles and captions that say what a video shows where theirs are an address or a name alone, keeping one copy of a video that is up more than once, and posting again where a profile went quiet. Where a post holds news of theirs that deserves a video of its own, such as something sold, opened, won, finished or made cheaper, make that an idea. When one of their posts got at least twice their usual, one idea does the same again with something else of theirs, with that post as source_url.` : "",
			best.length ? `Posts of accounts in this industry that did best, the strongest first${byHand ? " and those of the picked accounts before others as strong" : ""} (x: times what that account usually gets; without it, too few of its posts are known to say, so tell what the post got and not that it did better than others; then the kind of post, where it is known, and after the address how the video is built: how it starts, what it goes through, what it asks for):\n${best.join("\n")}\nTake four to six ideas from these, each from a different post: first from posts about a place, a product or a service this business has too, then from those with the most views and comments. Use the way it was filmed for something of its own, with that post as source_url, and say in why what it did and what it got. Where the line says how it is built, style says how to build theirs the same way: the same kind of start, order and ending, in words of your own. Leave out a post that has nothing to teach here.\noff_subject: the addresses of those posts that nobody in this industry could learn from, such as family news, a private occasion or another subject; of those about something this business does not sell or its videos are not to be about, such as homes to rent for someone who sells homes; and of those whose offer looks untrue, such as a price far below what such a thing costs there. An empty list when there are none.` : "off_subject: an empty list.",
			openings(1).length ? `They liked these ideas. Make more in that spirit:\n${openings(1).join("\n")}` : "",
			openings(-1).length ? `They turned these down. Leave out ideas like them:\n${openings(-1).join("\n")}` : "",
			a.before.length ? `Do not repeat an opening they were already given:\n${a.before.slice(0, 60).map((i) => `- ${i.opening}`).join("\n")}` : "",
			campaignsTold(a.page?.campaigns ?? []),
		]
			.filter(Boolean)
			.join("\n\n"),
		schema: object({ ...(a.page ? PAGE_PARTS : PARTS), ...(a.webPosts ? { posts: WEB_POSTS } : {}) }),
		maxFetches: 16,
		maxSearches: a.page ? 12 : 10,
		maxTokens: 32_000,
		effort: "medium",
		pageTokens: 5000,
		timeoutMs: 240_000,
		fresh: true,
	});
	const said = (json ?? {}) as Record<string, unknown>;
	const rows = (name: string, max: number) => rowsIn(json, name, max);
	const given = pagesSeen(seen);
	const source = (v: unknown) => (typeof v === "string" && v.length <= 500 && given(v) ? v : "");
	const reviews = rows("reviews", 20);
	const picked = new Set<string>();
	// Read now: opened, or its posts are in the list. Of any other page Claude saw what a search kept, at some time.
	const sure = pagesAmong([...opened, ...a.ownPosts.map((o) => o.url), ...dead], otherPages);
	const about = pagesAmong(seen, otherPages);
	// Pages the shared search was given, and posts read with their numbers: their addresses are known.
	const listed = new Set([...a.market.map((m) => m.sourceUrl), ...[...a.ownPosts.flatMap((o) => o.posts), ...a.marketPosts].map((p) => p.url)].filter(Boolean));
	const off = [...new Set((Array.isArray(said.off_subject) ? said.off_subject : []).filter((url): url is string => a.marketPosts.some((p) => p.url !== "" && p.url === url)))];
	const read = new Set([...opened, ...listed].map(postKey));
	const colleagues = new Set((Array.isArray(said.colleagues) ? said.colleagues : []).flatMap((n) => others[Number(n) - 1]?.id ?? []));
	const colleaguePosts = new Set(a.marketPosts.filter((p) => p.url !== "" && colleagues.has(one(p.accountId))).map((p) => postKey(p.url)));
	const ideas = perPage(rows("ideas", 10).flatMap((i) => {
		const idea = ideaIn(i, networks);
		const from = line(i.source_url, 500);
		const source_url = isListing(from) ? "" : listed.has(from) ? from : source(i.source_url);
		// What only a search told of a home or a product may be untrue: it may be an office, or sold. And a colleague is no example.
		if (urls(i.thing_urls).some((url) => !read.has(postKey(url))) || (from && colleaguePosts.has(postKey(from)))) return [];
		// Nor is one with a street address whose page it does not name, or did not open.
		if (urls(i.thing_urls).length === 0 && !read.has(postKey(from)) && [i.opening, i.style, i.why, i.facts].some((words) => STREET.test(line(words, 600)))) return [];
		// A reason with a number from such a page goes with it.
		const why = isListing(from) && statesNumber(line(i.why, 300), []) ? "" : line(i.why, 300);
		return idea ? [{ ...idea, why, source_url, film_by: (given(source_url) && comingDay(i.film_by, FILM_WITHIN)) || "" }] : [];
	}), PER_PAGE, ownedBy(a));
	const shown = shownPosts(a.marketPosts.filter((p) => !colleagues.has(one(p.accountId))), ideas.map((i) => i.source_url), off);
	const teaches = new Set(shown.flatMap((p) => (ideas.some((i) => i.source_url !== "" && i.source_url === p.url) ? [one(p.accountId)] : [])));
	const plan: Made = {
		summary: line(said.summary, 900),
		audience: line(said.audience, 160).replace(/[.]$/, ""),
		reviews: allPages.map((url) => {
			const r = reviews.find((x) => typeof x.url === "string" && pagesAmong([x.url], otherPages)(url));
			const now = sure(url);
			const read = Boolean(r) && (now || (a.known ?? []).some((k) => k.url === url) || about(url));
			const fact = (value: unknown, max: number) => (now || !statesNumber(line(value, max), allPages) ? line(value, max) : "");
			return { url, read, there: read ? fact(r?.there, 400) : "", works: read ? fact(r?.works, 300) : "", fix: read ? line(r?.better, 300) : "" };
		}),
		watch: watchList(rows("watch", 20).flatMap((w) => {
			const account = others[Number(w.id) - 1];
			if (!account || picked.has(account.id) || colleagues.has(account.id)) return [];
			picked.add(account.id);
			return [{ account_id: account.id, why: line(w.why, 300) }];
		}), others.filter((o) => teaches.has(o.id)).map((o) => o.id)),
		ideas,
		// A rule nobody can check is not one to film by.
		rules: rows("rules", 6).flatMap((r) => (line(r.rule, 300) && source(r.source_url) ? [{ rule: line(r.rule, 300), source_url: source(r.source_url) }] : [])),
		todo: (Array.isArray(said.todo) ? said.todo : []).map((t) => line(t, 240)).filter(Boolean).slice(0, 5),
	};
	if (!plan.summary || plan.ideas.length === 0) throw new Error("the plan came back empty");
	return { plan, found: a.webPosts ? webPosts(json, seen) : [], offSubject: off, colleagues: [...colleagues, ...[...same].flatMap(([id, first]) => (colleagues.has(first) ? [id] : []))], shown, uses: a.page ? usesIn(json, a, { seen, opened }) : null };
}
