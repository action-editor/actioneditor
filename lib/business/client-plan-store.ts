/**
 * Makes and keeps the research of plan pages (client-plan.ts), one a page. All of it runs when someone who
 * may change the plan presses the button, on the Claude and Apify keys of their own account. The site's
 * Claude key is used for its owner, without one of their own, and where the site gives it (/admin → Site
 * AI) for one plan of everybody who said yes to the newsletter, whose posts its Apify key may read once. Who may see or change a plan is asked
 * first, by its routes (lib/pages/plan-access.ts), except in `planOfSteer`. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { apifyCost, apifyCredit, apifyReads, apifyRecent } from "@/integrations/apify";
import { productLinkNames } from "@/lib/access/checkout-page";
import { toProduct } from "@/lib/access/store";
import { buyPath } from "@/lib/access/types";
import { isInstallOwner } from "@/lib/auth/admin";
import { getProviderSecrets } from "@/lib/credentials/provider-credentials";
import { keyOwnerFor } from "@/lib/keys/shares";
import { askWebForUser, readOwnKeysState } from "@/lib/llm/own-keys";
import { type Goal, goalsIn } from "@/lib/onboarding/goals";
import { planPosts } from "@/lib/pages/plan-store";
import { getPipelineMembership } from "@/lib/pipeline/access";
import { askSiteAi, SiteAiError, siteAiReady } from "@/lib/site-ai";
import { firstReadingReady } from "@/lib/site-ai/apify";
import { PROFILE_PLATFORMS, readTypedAccount, type TypedAccount } from "@/lib/social/typed-accounts";
import { cutText } from "@/lib/util/cut-text";
import { type Asker, samePage, WEB, type WebPost } from "./answers";
import { campaignsDue, campaignsFor, campaignsOf, campaignsSince, fitCampaigns } from "./campaigns";
import { type ClientReport, type ClientStep, type Credit, MAX_CLIENT_ACCOUNTS, MAX_CLIENT_PAGES, type PlanPackage, type PlanResearch, pageOfSteer, planOfPage, type PostToApprove, MAX_CHOSEN, MAX_WORDS, type Refused, type ResearchState } from "./client-plan";
import { askBusiness, type FoundDirection, findIndustryAccounts, industryAccounts, industryFindings } from "./lookup";
import { searchMarket } from "./market-search";
import { studyVideos } from "./market-videos";
import { type ContentPlan, isOver, type PlanReview, planSteerId, type Study, studied } from "./plan";
import { askForPlan, askForUses, type KnownPage, type Made, readPlan, type Uses } from "./plan-store";
import { clipsOwn, rankWays } from "./plan-ways";
import { type Day, READ_ON, today, turnOf } from "./plan-week";
import { accountId, keepWeek } from "./plan-week-store";
import { bestPosts, inTurn, isStrong, marketPosts, marketSample, marketWork, type Nothing, olderPosts, paceOf, type PostRow, publishedPosts, quietSince, readMarketPosts, readPublicPosts, recentPosts, searchedCost, shownPosts, type Where, withOlder } from "./post-numbers";
import { type IndustryAccount, mainArea, readPage, readWebsite, WORLD } from "./profile";
import { askWhatPeopleAsk, mixed } from "./questions";
import { addIndustry, industryNames, listIndustries, placesById } from "./store";
import { SAMPLE, studyPosts } from "./study";

const TABLE = "plan_research";
const STALE = 10 * 60_000;
const POSTS_SHOWN = 6;
/** Campaigns Claude picks from for one plan. */
const CAMPAIGNS = 30;
/** Under so many US dollars of Apify credit nothing can be read. */
const SPENT = 0.02;

/** When its posts were last asked for, its network said there is no such profile (`gone`), or showed none of it (`empty`): it is private, or has none. */
type PlanAccount = TypedAccount & { gone?: true; empty?: true };
interface Row {
	website: string;
	accounts: PlanAccount[];
	/** Other public pages that tell of the business. */
	pages: string[];
	goals: Goal[];
	/** Of the first thing the videos are to be about. */
	industry: string | null;
	area: string;
	offered: FoundDirection[];
	chosen: string[];
	words: string;
	/** aimOf() when the report was made; null for one made before it was kept. */
	made_for: string | null;
	study: Study | null;
	report: ClientReport | null;
	made_at: string | null;
	started_at: string | null;
}

const NOTHING: Row = { website: "", accounts: [], pages: [], goals: [], industry: null, area: WORLD, offered: [], chosen: [], words: "", made_for: null, study: null, report: null, made_at: null, started_at: null };

function rowsOf<T>({ data, error }: { data: unknown; error: { message: string } | null }): T[] {
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}

/** A number that another page than the post's own gave, such as a topic's, may be another post's: one that a plan was made with before that was known is not shown. */
const checked = (row: Row): Row => (row.report?.marketPosts ? { ...row, report: { ...row.report, marketPosts: row.report.marketPosts.filter((p) => !p.sourceUrl || samePage(p.url, p.sourceUrl)) } } : row);
const readRow = async (db: SupabaseClient, pageId: string): Promise<Row> => rowsOf<Row>(await db.from(TABLE).select("website, accounts, pages, goals, industry, area, offered, chosen, words, made_for, study, report, made_at, started_at").eq("page_id", pageId)).map(checked)[0] ?? NOTHING;

/** The industries of what the videos are to be about: those of what was picked, else the one Claude found. */
const pickedIndustries = (row: Row): string[] => [...new Set(row.chosen.flatMap((name) => row.offered.find((o) => o.name === name)?.industry || []))];
const industriesOf = (row: Row): string[] => {
	const picked = pickedIndustries(row);
	return picked.length ? picked : row.industry ? [row.industry] : [];
};
const marketsOf = (row: Row): Where[] => industriesOf(row).map((industry) => ({ industry, area: row.area }));
/** A business's own pages, its website first. */
const pagesOf = (row: Row): string[] => [row.website, ...row.accounts.map((a) => a.profileUrl)].filter(Boolean);

/** What a report is made for, to compare. */
const aimOf = (row: Pick<Row, "chosen" | "words" | "industry">): string => JSON.stringify([[...row.chosen].sort(), row.words, row.chosen.length ? "" : row.industry]);
const turned = (row: Row): boolean => row.made_at !== null && aimOf(row) !== (row.made_for ?? aimOf({ ...row, chosen: [], words: "" }));
/** The row with what its report is about: something else may have been picked since, and the report not made again. */
function asMade(row: Row): Row {
	const [chosen, words, industry] = row.made_for ? (JSON.parse(row.made_for) as [string[], string, string | null]) : [[], "", null];
	return { ...row, chosen, words, industry: industry || row.industry };
}

/** The directions with the industry of the named ones, added to the list where it was missing: only what is used is added. */
const placed = (db: SupabaseClient, offered: readonly FoundDirection[], names: readonly string[]): Promise<FoundDirection[]> =>
	Promise.all(offered.map(async (o) => (names.includes(o.name) && !o.industry && o.add ? { ...o, industry: (await addIndustry(db, o.add)) ?? "" } : o)));

/** Their plans show what this site sells, on the page they laid out, and may run on the site's own Claude key. */
export async function isSiteOwner(db: SupabaseClient, userId: string): Promise<boolean> {
	const { data } = await db.from("users").select("email").eq("id", userId).maybeSingle<{ email: string | null }>();
	return isInstallOwner(data);
}

type ClaudeKey = NonNullable<ResearchState["claude"]>;
/** The Claude key a person has for plans, their own or one shared with them, or the site's where they own it; and what the site gave them: when, and whether they said yes to the newsletter. */
async function keysOf(db: SupabaseClient, userId: string) {
	const [keys, owner, { data: given }] = await Promise.all([
		readOwnKeysState(db, userId),
		isSiteOwner(db, userId),
		db.from("users").select("email_opt_in, free_plan_at, free_plan_again_at").eq("id", userId).maybeSingle<{ email_opt_in: boolean | null; free_plan_at: string | null; free_plan_again_at: string | null }>(),
	]);
	const own = keys.providers.some((p) => p.id === "anthropic" && p.connected && p.status === "ok");
	const theirs: ClaudeKey | null = own ? "own" : owner && (await siteAiReady(db, userId, "client_plan")) ? "site" : null;
	return { owner, theirs, given };
}

/** Whose Claude key makes this person's plans, and what the one the site gives them waits for (ResearchState). `viewer` null: nobody is signed in. `row`: the plan, which may be made once more for nothing after its direction changed. */
export async function claudeFor(db: SupabaseClient, viewer: string | null, row?: Row): Promise<Pick<ResearchState, "claude" | "free">> {
	if (!viewer) return { claude: null, free: (await siteAiReady(db, null, "free_plan")) ? "account" : null };
	const { owner, theirs, given } = await keysOf(db, viewer);
	if (owner || !(await siteAiReady(db, null, "free_plan"))) return { claude: theirs, free: null };
	const ready = await siteAiReady(db, viewer, "free_plan");
	if (ready && row?.made_at && given?.free_plan_at && !given.free_plan_again_at && given.email_opt_in === true) return { claude: turned(row) ? "free" : theirs, free: "change" };
	const free = given?.free_plan_at || !ready ? "used" : given?.email_opt_in === true ? null : "newsletter";
	return { claude: free ? theirs : "free", free };
}

/**
 * Whose key what goes with a plan is made on, once that is there: ideas from what people ask, and scripts. With the
 * plan the site gave this person they are given too (lib/site-ai SITE_AI_USES.free_plan), and with no other. That one is
 * known by its time: what the site gives is marked right before Claude writes it.
 */
export async function claudeAfterPlan(db: SupabaseClient, userId: string, pageId: string): Promise<ClaudeKey | null> {
	const [{ theirs, given }, { data: plan }] = await Promise.all([keysOf(db, userId), db.from(TABLE).select("made_at").eq("page_id", pageId).maybeSingle<{ made_at: string | null }>()]);
	const free = [given?.free_plan_at, given?.free_plan_again_at].some((at) => {
		const took = at && plan?.made_at ? Date.parse(plan.made_at) - Date.parse(at) : -1;
		return took >= 0 && took < STALE;
	});
	return free && (await siteAiReady(db, userId, "free_plan")) ? "free" : theirs;
}

/** Asks Claude on that key, and counts it for this person. */
export const askerOn =
	(db: SupabaseClient, userId: string, key: ClaudeKey): Asker =>
	(question) =>
		key === "own" ? askWebForUser(db, userId, "client_plan", question) : askSiteAi(db, userId, key === "site" ? "client_plan" : "free_plan", question);

/** The most US dollars of Apify credit it costs to read these accounts. */
const ownCost = (accounts: readonly TypedAccount[]): number => accounts.filter((a) => apifyReads(a.platform)).reduce((usd, a) => usd + apifyCost(a.platform, apifyRecent(a.platform)), 0);

/** How the credit of the key posts are read with stands. `shared`: it is somebody else's, who alone is told how much there is. */
async function creditOf(key: string, usd: number, shared: boolean): Promise<Credit | null> {
	const credit = await apifyCredit(key);
	return credit && { left: shared ? null : credit.left, enough: credit.left >= usd, over: credit.left < SPENT, until: credit.until };
}

/** Whether a plan was made without the ways to use the app, or there are campaigns newer than those it was given. */
const waysDue = async (db: SupabaseClient, report: ClientReport, madeAt: string): Promise<boolean> => !report.ways || (await campaignsSince(db, report.waysAt ?? madeAt));
const NO_ADDS: Pick<ResearchState, "adds" | "addsFree"> = { adds: [], addsFree: false };
/** What this person can have added to a plan that is there, on whichever key that runs. `claude`: the one they could make it again on; the site gives nothing but a whole plan and what goes with it. */
async function addsFor(db: SupabaseClient, viewer: string, pageId: string, { report, made_at }: Row, claude: ClaudeKey | null): Promise<Pick<ResearchState, "adds" | "addsFree">> {
	if (!report || !made_at) return NO_ADDS;
	const ways = (claude === "own" || claude === "site") && (await waysDue(db, report, made_at));
	const key = report.questionsAt ? null : await claudeAfterPlan(db, viewer, pageId);
	return { adds: [...(ways ? ["ways" as const] : []), ...(key ? ["questions" as const] : [])], addsFree: key === "free" && !ways };
}

/** What a plan's research starts from, and whose keys it would run on for `viewer`. `picked`: the offered directions, by their number, that it is priced for, before they are saved. */
export async function researchState(db: SupabaseClient, viewer: string | null, pageId: string, picked?: readonly number[]): Promise<ResearchState> {
	const row = await readRow(db, pageId);
	const [claude, apify, claudeOwner, apifyOwner] = await Promise.all([claudeFor(db, viewer, row), viewer ? getProviderSecrets(db, viewer, "apify") : null, viewer && keyOwnerFor(db, viewer, "anthropic"), viewer && keyOwnerFor(db, viewer, "apify")]);
	const aim = picked ? { ...row, chosen: picked.flatMap((i) => row.offered[i]?.name ?? []) } : row;
	const markets = marketsOf(aim);
	// Nobody searched an industry that is only put on the list when the work starts, nor one that Claude has yet to find.
	const unlisted = aim.chosen.filter((name) => row.offered.some((o) => o.name === name && !o.industry)).length;
	const unsearched = unlisted ? pickedIndustries(aim).length + unlisted : markets.length ? 0 : 1;
	const running = Boolean(row.started_at && Date.parse(row.started_at) > Date.now() - STALE);
	const [[place], market, firstReading, campaigns, adds] = await Promise.all([
		row.area === WORLD ? [] : placesById(db, [row.area]),
		viewer && apify ? (unsearched ? searchedCost(unsearched) : marketWork(db, viewer, markets, claude.claude !== null).then((work) => work.usd)) : 0,
		viewer !== null && !apify && row.accounts.some((a) => apifyReads(a.platform)) && firstReadingReady(db, viewer),
		viewer !== null && campaignsDue(db, industriesOf(row)),
		viewer === null ? NO_ADDS : addsFor(db, viewer, pageId, row, claude.claude),
	]);
	const usd = apify ? market + ownCost(row.accounts) : 0;
	const shared = Boolean(apify) && apifyOwner !== viewer;
	return {
		website: row.website,
		accounts: row.accounts,
		pages: row.pages,
		goals: goalsIn(row.goals),
		offered: row.offered.map((o) => o.name),
		chosen: row.chosen,
		words: row.words,
		area: row.area,
		place: place?.label ?? "",
		madeAt: row.made_at,
		running,
		signedIn: viewer !== null,
		...claude,
		hasApify: Boolean(apify),
		firstReading,
		usd,
		// A page that waits for a plan asks again and again.
		credit: apify && !running ? await creditOf(apify.apiKey, usd, shared) : null,
		campaigns,
		...adds,
		shared: { claude: claude.claude === "own" && claudeOwner !== viewer, apify: shared },
	};
}

/** What was typed about a business. `accounts`: addresses of its profiles and of other public pages that tell of it. */
export interface ResearchChange {
	website?: unknown;
	accounts?: unknown;
	goals?: unknown;
	/** "" leaves it to Claude. */
	industry?: unknown;
	/** Names of offered directions. */
	chosen?: unknown;
	words?: unknown;
	area?: unknown;
}

/** Pure: typed addresses as a business's profiles and its other public pages, each once. `refused`: those that are neither, or one too many, as they were typed. */
export function sortAddresses(typed: readonly string[]): { accounts: TypedAccount[]; pages: string[]; refused: string[] } {
	const accounts = new Map<string, TypedAccount>();
	const pages = new Set<string>();
	const refused: string[] = [];
	for (const one of typed.map((t) => t.trim()).filter(Boolean)) {
		const a = readTypedAccount(one);
		// Of a network only a profile is a page of theirs, or something in it with an address of its own, such as a list of videos.
		const page = a.ok ? null : readPage(one);
		const other = page && (!PROFILE_PLATFORMS.some((p) => p.hosts.some((h) => new URL(page).hostname.replace(/^www\./, "") === h)) || /[?&](v|list)=/.test(page)) ? page : null;
		if (a.ok && (accounts.has(a.profileUrl) || accounts.size < MAX_CLIENT_ACCOUNTS)) accounts.set(a.profileUrl, { platform: a.platform, handle: a.handle, profileUrl: a.profileUrl });
		else if (other && (pages.has(other) || pages.size < MAX_CLIENT_PAGES)) pages.add(other);
		else refused.push(one.slice(0, 300));
	}
	return { accounts: [...accounts.values()], pages: [...pages], refused };
}

/** Keeps the part of a change that is there, but for addresses it cannot take. Throws `SiteAiError`, saying which field, for another value that is not one. */
export async function changeResearch(db: SupabaseClient, pageId: string, c: ResearchChange): Promise<Refused> {
	const row: Partial<Row> = {};
	const refused: Refused = { website: false, accounts: [] };
	const was = await readRow(db, pageId);
	if (c.website !== undefined) {
		const typed = typeof c.website === "string" ? c.website.trim() : "";
		const website = typed ? readWebsite(typed) : "";
		if (website === null) refused.website = true;
		else row.website = website;
	}
	if (c.accounts !== undefined) {
		const sorted = sortAddresses((Array.isArray(c.accounts) ? c.accounts : []).filter((a): a is string => typeof a === "string"));
		// What a reading said of one that stays is still so.
		row.accounts = sorted.accounts.map((a) => was.accounts.find((had) => had.profileUrl === a.profileUrl) ?? a);
		row.pages = sorted.pages;
		refused.accounts = sorted.refused;
	}
	if (c.goals !== undefined) row.goals = goalsIn(c.goals);
	if (c.industry !== undefined) {
		if (c.industry !== "" && !(await listIndustries(db)).some((i) => i.id === c.industry)) throw new SiteAiError("industry", 400);
		row.industry = (c.industry as string) || null;
	}
	if (c.area !== undefined) {
		if (typeof c.area !== "string" || (c.area !== WORLD && (await placesById(db, [c.area])).length === 0)) throw new SiteAiError("area", 400);
		row.area = c.area;
	}
	const links = (accounts: readonly TypedAccount[]) => accounts.map((a) => a.profileUrl).join("\n");
	const otherPages = (row.website !== undefined && row.website !== was.website) || (row.accounts !== undefined && links(row.accounts) !== links(was.accounts)) || (row.pages !== undefined && row.pages.join() !== was.pages.join());
	if (otherPages || c.chosen !== undefined || c.words !== undefined) {
		const words = c.words === undefined ? was.words : typeof c.words === "string" ? cutText(c.words.replace(/\s+/g, " ").trim(), MAX_WORDS) : "";
		const picks = c.chosen === undefined ? was.chosen : Array.isArray(c.chosen) ? c.chosen : [];
		const chosen = otherPages ? [] : was.offered.map((o) => o.name).filter((name) => picks.includes(name)).slice(0, MAX_CHOSEN);
		// Claude looks again at other pages, and for what the person's own words alone mean.
		const again = otherPages || (words !== "" && chosen.length === 0 && (words !== was.words || was.chosen.length > 0));
		Object.assign(row, { words, chosen, offered: again ? [] : await placed(db, was.offered, chosen) });
		const [industry] = chosen.length ? industriesOf({ ...was, ...row, industry: null }) : [];
		if (industry) row.industry = industry;
	}
	if (Object.keys(row).length) rowsOf(await db.from(TABLE).upsert({ page_id: pageId, ...row }, { onConflict: "page_id" }).select("page_id"));
	return refused;
}

/** The profiles a pipeline posts to, for a plan nobody gave any yet; an address that is no profile is left out. */
export async function startFromProfiles(db: SupabaseClient, pageId: string, addresses: readonly string[]): Promise<void> {
	const accounts = addresses.filter((a) => readTypedAccount(a).ok);
	const was = accounts.length ? await readRow(db, pageId) : NOTHING;
	if (accounts.length && was.accounts.length === 0) await changeResearch(db, pageId, { accounts: [...accounts, ...was.pages] });
}

/**
 * One step of the work. Answers the names of accounts whose posts could not be read. Looking for accounts
 * and campaigns and reading posts may be left out or fail: the report is then made from what is there.
 * `withApify`: false where the person wants none of its credit used.
 */
export async function runResearchStep(db: SupabaseClient, userId: string, pageId: string, step: ClientStep, language: string, withApify = true): Promise<string[]> {
	const row = await readRow(db, pageId);
	if (!row.website && row.accounts.length === 0 && row.pages.length === 0) throw new SiteAiError("pages", 400);
	const markets = marketsOf(row);
	if (step === "posts" || step === "market") {
		let failed: string[];
		if (step === "posts") {
			const own = await readPublicPosts(db, userId, row.accounts);
			await keepPosts(db, pageId, today().week, own.rows, own);
			failed = own.failed;
		} else failed = await readMarketPosts(db, userId, markets);
		await freshenReport(db, userId, pageId);
		return failed;
	}
	if (step === "questions") {
		await addQuestions(db, userId, pageId, language);
		return [];
	}
	const { claude: key, free } = await claudeFor(db, userId, row);
	// To choose another direction they have to see which there are.
	const claude = key ?? (step === "business" && free === "change" ? "free" : null);
	if (!claude && free === "change") throw new SiteAiError("same", 409);
	// Without a key of theirs or the site's, asking on their own says what is wrong with it.
	const ask = askerOn(db, userId, claude ?? "own");
	if (step === "business") {
		if (row.offered.length) return [];
		const found = await askBusiness(db, ask, row.website, row.accounts.map((a) => a.profileUrl), { words: row.words, language, pages: row.pages });
		const [closest] = found.industries;
		const label = closest ? (await listIndustries(db)).find((i) => i.id === closest)?.label : undefined;
		const all = found.directions.length ? found.directions : closest ? [{ name: label ?? closest, industry: closest, add: "" }] : [];
		if (!all.length) throw new SiteAiError("industry", 400);
		// Their own words are the first; one alone needs no choice.
		const offered = await placed(db, all, row.words || all.length === 1 ? [all[0].name] : []);
		const industry = (row.words || all.length === 1 ? offered[0].industry : "") || closest || row.industry;
		if (!industry && all.length === 1) throw new SiteAiError("industry", 400);
		const area = row.area === WORLD ? mainArea({ reach: found.reach, places: await placesById(db, found.places) }) : row.area;
		rowsOf(await db.from(TABLE).update({ offered, chosen: !row.words && all.length === 1 ? [all[0].name] : [], industry: industry ?? null, area }).eq("page_id", pageId).select("page_id"));
		return [];
	}
	if (!markets.length) throw new SiteAiError("industry", 400);
	if (step === "accounts") {
		await Promise.all(markets.map(({ industry, area }) => findIndustryAccounts(db, userId, industry, area, false, ask)));
		return [];
	}
	if (step === "campaigns") {
		await fitCampaigns(db, ask, industriesOf(row));
		return [];
	}
	if (step === "search") {
		await searchMarket(db, userId, markets, pagesOf(row), ask);
		return [];
	}
	if (step === "study") {
		// How the market's videos are built is one thing to know, which kinds of post work another.
		if (withApify) await studyVideos(db, userId, markets, ask).catch((err) => console.warn("[business] videos not studied:", err instanceof Error ? err.message : err));
		const [{ recent, marketPosts, notTheirs }, sample, trades] = await Promise.all([postsOf(db, userId, pageId, row), marketSample(db, userId, markets, SAMPLE), industryNames(db, industriesOf(row))]);
		const study = await studyPosts(ask, { trades, own: recent.flatMap((p) => p.posts), market: sample.filter(notTheirs), best: marketPosts, language, before: row.study });
		if (study) rowsOf(await db.from(TABLE).update({ study }).eq("page_id", pageId).select("page_id"));
		return [];
	}
	if (step === "ways") {
		// The one the site gives is a whole plan.
		if (claude === "free") throw new SiteAiError("used", 409);
		await addWays(db, userId, pageId, ask, language);
		return [];
	}
	if (claude !== "free") {
		await writeReport(db, userId, pageId, row, ask, language);
		return [];
	}
	// The one the site gives: taken before it is made, so two at once make one, and given back when none came of it.
	const at = new Date().toISOString();
	const mark = free === "change" ? "free_plan_again_at" : "free_plan_at";
	if (rowsOf(await db.from("users").update({ [mark]: at }).eq("id", userId).is(mark, null).select("id")).length === 0) throw new SiteAiError("used", 409);
	try {
		await writeReport(db, userId, pageId, row, ask, language);
	} catch (err) {
		await db.from("users").update({ [mark]: null }).eq("id", userId).eq(mark, at);
		throw err;
	}
	return [];
}

/** Keeps the newest posts of a plan's accounts, with the older ones kept before, and what they say of this week. `nothing`: those the same reading had no post of, and why; what was known of any other it had none of stays. */
export async function keepPosts(db: SupabaseClient, pageId: string, week: string, rows: readonly PostRow[], nothing: Nothing = { gone: [], empty: [] }): Promise<void> {
	if (!rows.length && !nothing.gone.length && !nothing.empty.length) return;
	const kept = rowsOf<{ accounts: PlanAccount[]; posts: PostRow[] | null }>(await db.from(TABLE).select("accounts, posts").eq("page_id", pageId))[0];
	if (!kept) return;
	const accounts = kept.accounts.map((a): PlanAccount => {
		const { gone: _, empty: __, ...account } = a;
		const id = accountId(a);
		if (nothing.gone.includes(id)) return { ...account, gone: true };
		// One whose posts were read before may have failed this once: nothing new is said of it.
		if (nothing.empty.includes(id) && !kept.posts?.some((p) => p.account_id === id && p.via !== WEB)) return { ...account, empty: true };
		return rows.some((r) => r.account_id === id) ? account : a;
	});
	rowsOf(await db.from(TABLE).update({ posts: withOlder(kept.posts ?? [], rows), accounts }).eq("page_id", pageId).select("page_id"));
	await keepWeek(db, pageId, week, kept.accounts, rows);
}

/** Pure: the best of a plan's own posts, to show; of a business that stopped posting, its best from before. */
function bestOwn(rows: readonly PostRow[], accounts: readonly PlanAccount[]): ClientReport["ownPosts"] {
	const about = new Map(accounts.map((a) => [accountId(a), { name: a.handle, platform: a.platform }]));
	const named = (id: string) => about.get(id) ?? { name: "", platform: "" };
	const { posts } = bestPosts(rows, named, POSTS_SHOWN);
	return posts.length ? posts : olderPosts(rows, named, POSTS_SHOWN);
}
/** Pure: what the readings of a plan's profiles showed of those a visitor finds nothing on, or nothing new. */
const knownOf = (rows: readonly PostRow[], accounts: readonly PlanAccount[]): KnownPage[] =>
	accounts.flatMap((a): KnownPage[] => {
		const lastPostOn = quietSince(rows, accountId(a));
		const state = a.gone ? "gone" : a.empty ? "closed" : lastPostOn ? "quiet" : null;
		return state ? [{ url: a.profileUrl, state, ...(state === "quiet" ? { lastPostOn } : {}) }] : [];
	});
const withStates = (reviews: readonly PlanReview[], known: readonly KnownPage[]): PlanReview[] => reviews.map(({ state: _, lastPostOn: __, ...r }) => ({ ...r, ...known.find((k) => k.url === r.url) }));

/** The posts kept of a plan's accounts; those of one since taken off are left out. */
async function postsKept(db: SupabaseClient, pageId: string, accounts: readonly PlanAccount[]): Promise<PostRow[]> {
	const { data } = await db.from(TABLE).select("posts").eq("page_id", pageId).maybeSingle<{ posts: PostRow[] | null }>();
	const ids = new Set(accounts.map(accountId));
	return (data?.posts ?? []).filter((p) => ids.has(p.account_id));
}

/** From what is kept: the client's own posts, all of them (`rows`) and the newest (`recent`) to learn from, its market's that did best, and the accounts of its market. */
async function postsOf(db: SupabaseClient, userId: string, pageId: string, row: Row) {
	const each = marketsOf(row);
	const [rows, market, found] = await Promise.all([
		postsKept(db, pageId, row.accounts),
		marketPosts(db, userId, each),
		Promise.all(each.map(async (where) => (await industryAccounts(db, where.industry, where.area)).accounts)),
	]);
	const accounts = inTurn(found, (a) => a.id);
	// A client's own account can be among the industry's; its posts are not a competitor's.
	const theirs = new Set(row.accounts.map((a) => a.profileUrl.toLowerCase()));
	const own = new Set(accounts.filter((a) => theirs.has(a.profileUrl.toLowerCase())).map((a) => a.id));
	const notTheirs = (p: { accountId: string }) => !own.has(p.accountId);
	return {
		rows,
		recent: recentPosts(rows, row.accounts.map((a) => ({ id: accountId(a), platform: a.platform, url: a.profileUrl }))),
		marketPosts: market.filter(notTheirs),
		others: accounts.filter((a) => !own.has(a.id)),
		notTheirs,
	};
}

/**
 * Keeps what `work` makes of a plan, one at a time: two at once would be paid for twice, and the later answer would take
 * the place of the earlier. One that never ended, since its page was closed, is over after a while.
 */
async function alone(db: SupabaseClient, pageId: string, work: () => Promise<Partial<Row & { posts: PostRow[] }>>): Promise<void> {
	const startedAt = new Date().toISOString();
	const taken = rowsOf(await db.from(TABLE).update({ started_at: startedAt }).eq("page_id", pageId).or(`started_at.is.null,started_at.lt.${new Date(Date.now() - STALE).toISOString()}`).select("page_id"));
	if (taken.length === 0) throw new SiteAiError("running", 409);
	const finish = async (change: Awaited<ReturnType<typeof work>>) => rowsOf(await db.from(TABLE).update({ ...change, started_at: null }).eq("page_id", pageId).eq("started_at", startedAt).select("page_id"));
	try {
		// Somebody else's by now: it took too long, and was not kept.
		if ((await finish(await work())).length === 0) throw new SiteAiError("running", 409);
	} catch (err) {
		await finish({}).catch((e) => console.warn("[business] client plan not freed:", e instanceof Error ? e.message : e));
		throw err;
	}
}

/** The report of a plan as it is stored at this moment, with something put into it: it may have been corrected, had something added or its posts read again since it was read before. Null: it was made again. */
async function reportWith(db: SupabaseClient, pageId: string, madeAt: string, add: (report: ClientReport) => Partial<ClientReport>): Promise<ClientReport | null> {
	const [kept] = rowsOf<{ report: ClientReport }>(await db.from(TABLE).select("report").eq("page_id", pageId).eq("made_at", madeAt));
	return kept ? { ...kept.report, ...add(kept.report) } : null;
}

/** Shows the newest posts in the research that was made; what Claude wrote stays. */
export async function freshenReport(db: SupabaseClient, userId: string, pageId: string): Promise<void> {
	const row = await readRow(db, pageId);
	if (!row.report || !row.made_at || !row.industry) return;
	const { rows, marketPosts } = await postsOf(db, userId, pageId, row);
	const colleagues = new Set(row.report.colleagues);
	const shown = shownPosts(marketPosts.filter((p) => !colleagues.has(p.accountId)), row.report.ideas.map((i) => i.sourceUrl), row.report.offSubject);
	const language = row.report.language ?? "";
	const now = { ownPosts: studied(bestOwn(rows, row.accounts), row.study, language), marketPosts: studied(shown, row.study, language), pace: paceOf(rows), postsAt: new Date().toISOString() };
	const report = await reportWith(db, pageId, row.made_at, ({ reviews }) => ({ ...now, reviews: withStates(reviews, knownOf(rows, row.accounts)) }));
	if (report) rowsOf(await db.from(TABLE).update({ report }).eq("page_id", pageId).eq("made_at", row.made_at).select("page_id"));
}

async function writeReport(db: SupabaseClient, userId: string, pageId: string, kept: Row, ask: Asker, language: string): Promise<void> {
	// Words of a study in another language would be on this one's page.
	const row = { ...kept, study: kept.study?.language === language ? kept.study : null };
	const industries = industriesOf(row);
	await alone(db, pageId, async () => {
		const [{ rows, recent, marketPosts, others }, findings, places, before, campaigns] = await Promise.all([
			postsOf(db, userId, pageId, row),
			Promise.all(industries.map((industry) => industryFindings(db, industry, row.area))),
			row.area === WORLD ? [] : placesById(db, [row.area]),
			onPage(db, pageId, row),
			campaignsFor(db, industries),
		]);
		const known = knownOf(rows, row.accounts);
		const goals = goalsIn(row.goals);
		const { plan, found, offSubject, colleagues, shown, uses } = await askForPlan(db, ask, {
			industries,
			area: row.area,
			direction: row,
			language,
			pages: pagesOf(row),
			otherPages: row.pages,
			known,
			// Of a profile whose posts nobody read, a page may still show what some of them got.
			webPosts: row.accounts.some((a) => !a.gone && !rows.some((r) => r.account_id === accountId(a) && r.via !== WEB)),
			page: { campaigns: campaigns.slice(0, CAMPAIGNS) },
			goals,
			places: places.map((p) => p.label),
			market: inTurn(findings, (f) => f.what),
			before: before?.ideas ?? [],
			ownPosts: recent,
			marketPosts,
			study: row.study,
		});
		// Read once more: a reading that ended while Claude wrote brought newer ones.
		const posts = withWebPosts(await postsKept(db, pageId, row.accounts), row.accounts, found);
		const report = toReport(plan, studied(bestOwn(posts, row.accounts), row.study, language), studied(shown, row.study, language), others);
		return {
			report: { ...report, reviews: withStates(report.reviews, known), offSubject, colleagues, language, kinds: row.study?.kinds ?? [], pace: paceOf(rows), ...usesOf(uses, rows, goals) },
			made_at: new Date().toISOString(),
			made_for: aimOf(row),
			...(found.length ? { posts } : {}),
		};
	});
}

/** Adds to a plan that is there what `find` answers, about what the plan is about. What Claude wrote, somebody corrected or the client said of it stays word for word. Nothing to add, also since somebody else just did, costs nothing. */
const addToReport = (db: SupabaseClient, pageId: string, find: (row: Row, report: ClientReport, madeAt: string) => Promise<((report: ClientReport) => Partial<ClientReport>) | null>): Promise<void> =>
	alone(db, pageId, async () => {
		const row = asMade(await readRow(db, pageId));
		if (!row.report || !row.made_at) return {};
		const add = await find(row, row.report, row.made_at);
		if (!add) return {};
		const report = await reportWith(db, pageId, row.made_at, add);
		if (!report) throw new SiteAiError("running", 409);
		return { report };
	});

/** How its business can use the app, with recordings and campaigns. */
const addWays = (db: SupabaseClient, userId: string, pageId: string, ask: Asker, language: string): Promise<void> =>
	addToReport(db, pageId, async (row, plan, madeAt) => {
		if (!(await waysDue(db, plan, madeAt))) return null;
		const goals = goalsIn(row.goals);
		const [{ rows, recent }, campaigns] = await Promise.all([postsOf(db, userId, pageId, row), campaignsFor(db, industriesOf(row))]);
		const uses = await askForUses(db, ask, plan, { ...aboutOf(row, language), ownPosts: recent, page: { campaigns: campaigns.slice(0, CAMPAIGNS) } });
		return (report) => ({ pace: report.pace ?? paceOf(rows), ...usesOf(uses, rows, goals), waysAt: new Date().toISOString() });
	});

/** Ideas from what people ask, once a plan, since the site may pay for them. */
const addQuestions = (db: SupabaseClient, userId: string, pageId: string, language: string): Promise<void> =>
	addToReport(db, pageId, async (row, plan) => {
		if (plan.questionsAt) return null;
		const key = await claudeAfterPlan(db, userId, pageId);
		if (!key) throw new SiteAiError("used", 409);
		const places = row.area === WORLD ? [] : await placesById(db, [row.area]);
		const found = await askWhatPeopleAsk(db, askerOn(db, userId, key), plan, { ...aboutOf(row, language), places: places.map((p) => p.label) });
		return (report) => ({ ideas: mixed(report.ideas, found), questionsAt: new Date().toISOString() });
	});

/** What a question that adds to a plan is told of its business. */
const aboutOf = (row: Row, language: string) => ({ industries: industriesOf(row), direction: row, language: row.report?.language ?? language, pages: pagesOf(row), otherPages: row.pages, goals: goalsIn(row.goals) });

/** Pure: a plan's posts with what Claude now saw of some on the web, in place of what it saw before. */
function withWebPosts(rows: readonly PostRow[], accounts: readonly PlanAccount[], found: readonly WebPost[]): PostRow[] {
	const own = new Map(accounts.map((a) => [accountId(a).toLowerCase(), accountId(a)]));
	return [
		...rows.filter((r) => r.via !== WEB),
		...found.flatMap(({ subject, ...post }) => {
			const account_id = own.get(subject);
			return account_id ? [{ ...post, account_id }] : [];
		}),
	];
}

/** Pure: the ways to use the app that suit a business, and what there is to show with them. */
function usesOf(uses: Uses | null, rows: readonly PostRow[], goals: readonly Goal[]): Pick<ClientReport, "ways" | "recordings" | "campaigns" | "order"> {
	if (!uses) return {};
	const own = clipsOwn(uses.recordings, publishedPosts(rows));
	return { ...(uses.order ? { order: uses.order } : {}), ways: rankWays(uses.ways, { own, campaigns: uses.campaigns.length > 0 }, goals), recordings: own ? uses.recordings : [], campaigns: uses.campaigns };
}

const toReport = (plan: Made, ownPosts: ClientReport["ownPosts"], market: ClientReport["marketPosts"], accounts: IndustryAccount[]): ClientReport => ({
	summary: plan.summary,
	audience: plan.audience,
	reviews: plan.reviews,
	ideas: plan.ideas.map(({ source_url, film_by, facts, format, ...i }) => ({ ...i, format: format as ClientReport["ideas"][number]["format"], sourceUrl: source_url, ...(film_by ? { filmBy: film_by } : {}), ...(facts ? { facts } : {}) })),
	rules: plan.rules.map((r) => ({ rule: r.rule, sourceUrl: r.source_url })),
	todo: plan.todo,
	ownPosts,
	marketPosts: market,
	watch: plan.watch.flatMap((w) => {
		const a = accounts.find((x) => x.id === w.account_id);
		return a ? [{ platform: a.platform, name: a.name || a.handle, profileUrl: a.profileUrl, style: a.style || a.about, lastPostOn: a.lastPostOn, why: w.why, ...(a.usualViews === null ? {} : { usualViews: a.usualViews }) }] : [];
	}),
});

/** What this site sells now or, with `ids`, those products, on sale or not. `listed`: with every client plan (/admin → Access, "Show on client plans"); anything else is on one where its owner's layout names it. */
export async function planPackages(db: SupabaseClient, ids?: readonly string[]): Promise<PlanPackage[]> {
	const products = db.from("access_products").select("*");
	const { data, error } = await (ids ? products.in("id", [...ids]) : products.eq("on_sale", true)).order("position", { ascending: true });
	if (error) return [];
	const names = await productLinkNames(db);
	return ((data ?? []) as Record<string, unknown>[]).map((row) => ({ ...toProduct(row), listed: row.on_client_plans === true })).map((p) => ({ name: p.name, summary: p.summary, amount: p.amount, currency: p.currency, monthly: p.billing === "monthly", setupFee: Number(p.setup_fee) > 0 ? p.setup_fee : null, id: p.id.toLowerCase(), linkName: names.get(p.id.toLowerCase()) ?? null, listed: p.listed })).map((p) => ({ ...p, path: buyPath({ id: p.id, link_name: p.linkName }) }));
}

const made = (row: Row): Pick<PlanResearch, "report" | "madeAt"> | null => (row.report && row.made_at ? { report: row.report, madeAt: row.made_at } : null);

/** What a plan is for, and its research as everyone who sees the plan sees it; null before any is made. */
export async function shownResearch(db: SupabaseClient, pageId: string, name: string): Promise<{ goals: Goal[]; research: PlanResearch | null }> {
	const row = await readRow(db, pageId);
	const done = made(row);
	const picked = new Map((done?.report.campaigns ?? []).map((c) => [c.id, c.why]));
	const campaigns = (await campaignsOf(db, [...picked.keys()])).map(({ kinds: _, topics: __, ...c }) => ({ ...c, why: picked.get(c.id) ?? "" }));
	return { goals: goalsIn(row.goals), research: done && { name, website: row.website, accounts: row.accounts, ...done, campaigns } };
}

/** Whether a plan's research was made. */
export const isResearched = async (db: SupabaseClient, pageId: string): Promise<boolean> => (await readRow(db, pageId)).made_at !== null;

const postsToApprove = async (db: SupabaseClient, pageId: string): Promise<PostToApprove[]> =>
	(await planPosts(db, pageId)).filter((p) => p.is_post).map((p) => ({ opening: p.title, style: p.body, vote: p.post_status === "approved" ? 1 : p.post_status === "rejected" ? -1 : 0 }));

/** What is on a plan page as a plan: its posts to approve, each with the client's answer, and the ideas of its research. */
const onPage = async (db: SupabaseClient, pageId: string, row: Row): Promise<ContentPlan | null> => planOfPage(made(row), await postsToApprove(db, pageId));

const approvedFirst = (plan: ContentPlan | null): PostToApprove[] => (plan?.ideas ?? []).map(({ opening, style, vote, filmBy }) => ({ opening, style, vote, ...(filmBy ? { filmBy } : {}) })).sort((a, b) => b.vote - a.vote);

/** What there is to film on a plan page, with the client's answers: the approved first, the rejected last. */
export const ideasOnPage = async (db: SupabaseClient, pageId: string): Promise<PostToApprove[]> => approvedFirst(await onPage(db, pageId, await readRow(db, pageId)));

/**
 * What an email of a day tells of a plan's own page (plan-mail.ts). The idea is one of those approved, or
 * while none is of those nobody turned down, for the day's network where there is one, and another one each
 * day, never one it is too late to film; the post, the market's that did best on that network or else of all. `waiting`: posts nobody answered yet.
 */
export async function planNews(db: SupabaseClient, pageId: string, day: Day): Promise<{ website: string; idea: string; post: ClientReport["marketPosts"][number] | null; waiting: number }> {
	const [row, posts] = await Promise.all([readRow(db, pageId), postsToApprove(db, pageId)]);
	const ideas = planOfPage(made(row), posts)?.ideas ?? [];
	const market = row.report?.marketPosts ?? [];
	const ofDay = <T extends { platform: string }>(list: readonly T[]) => list.filter((x) => x.platform === READ_ON[day.weekday]);
	// Those the ideas rest on are first in the plan, whatever they got.
	const didBest = [...market].sort((a, b) => Number(isStrong(b)) - Number(isStrong(a)) || (b.times ?? 0) - (a.times ?? 0));
	const [approved, open] = [1, 0].map((vote) => ideas.filter((i) => i.opening && i.vote === vote && !isOver(i)));
	const good = approved.length ? approved : open;
	const fit = ofDay(good);
	return { website: row.website, idea: turnOf(fit.length ? fit : good, day)?.opening ?? "", post: ofDay(didBest)[0] ?? didBest[0] ?? null, waiting: posts.filter((p) => p.opening && p.vote === 0).length };
}

/** The plan a pipeline's `agent.steerList` names, when it is this person's: their own, or the plan page of a pipeline they are in or that they made. */
export async function planOfSteer(db: SupabaseClient, userId: string, listId: string): Promise<ContentPlan | null> {
	if (listId === planSteerId(userId)) return readPlan(db, userId);
	const pageId = pageOfSteer(listId);
	if (!pageId || !/^[0-9a-f-]{36}$/i.test(pageId)) return null;
	const page = rowsOf<{ created_by: string | null; pipeline_id: string | null }>(await db.from("pages").select("created_by, pipeline_id").eq("kind", "promotion").eq("id", pageId))[0];
	const theirs = page?.pipeline_id ? await getPipelineMembership(db, page.pipeline_id, userId) : page?.created_by === userId;
	return theirs ? onPage(db, pageId, await readRow(db, pageId)) : null;
}
