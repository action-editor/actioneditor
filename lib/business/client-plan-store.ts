/**
 * Makes and keeps the research of plan pages (client-plan.ts), one a page. All of it runs when someone who
 * may change the plan presses the button, on the Claude and Apify keys of their own account. The site's
 * Claude key is used for its owner, without one of their own, and where the site gives it (/admin → Site
 * AI) for one plan of everybody who said yes to the newsletter. Who may see or change a plan is asked
 * first, by its routes (lib/pages/plan-access.ts), except in `planOfSteer`. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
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
import { readTypedAccount, type TypedAccount } from "@/lib/social/typed-accounts";
import type { Asker } from "./answers";
import { type ClientReport, type ClientStep, MAX_CLIENT_ACCOUNTS, type PlanPackage, type PlanResearch, pageOfSteer, planOfPage, type PostToApprove, type ResearchState } from "./client-plan";
import { askBusiness, findIndustryAccounts, industryAccounts, industryFindings } from "./lookup";
import { type ContentPlan, planSteerId } from "./plan";
import { askForPlan, type Made, readPlan } from "./plan-store";
import { type Day, READ_ON, today, turnOf } from "./plan-week";
import { accountId, keepWeek } from "./plan-week-store";
import { bestPosts, marketPosts, type PostRow, readMarketPosts, readPublicPosts } from "./post-numbers";
import { type IndustryAccount, mainArea, readWebsite, WORLD } from "./profile";
import { listIndustries, placesById } from "./store";

const TABLE = "plan_research";
const STALE = 10 * 60_000;
const POSTS_SHOWN = 6;

interface Row {
	website: string;
	accounts: TypedAccount[];
	goals: Goal[];
	industry: string | null;
	area: string;
	report: ClientReport | null;
	made_at: string | null;
	started_at: string | null;
}

const NOTHING: Row = { website: "", accounts: [], goals: [], industry: null, area: WORLD, report: null, made_at: null, started_at: null };

function rowsOf<T>({ data, error }: { data: unknown; error: { message: string } | null }): T[] {
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}

const readRow = async (db: SupabaseClient, pageId: string): Promise<Row> => rowsOf<Row>(await db.from(TABLE).select("website, accounts, goals, industry, area, report, made_at, started_at").eq("page_id", pageId))[0] ?? NOTHING;

/** Their plans show what this site sells, on the page they laid out, and may run on the site's own Claude key. */
export async function isSiteOwner(db: SupabaseClient, userId: string): Promise<boolean> {
	const { data } = await db.from("users").select("email").eq("id", userId).maybeSingle<{ email: string | null }>();
	return isInstallOwner(data);
}

/** Whose Claude key makes this person's plans, and what the one the site gives them waits for (ResearchState). `viewer` null: nobody is signed in. */
export async function claudeFor(db: SupabaseClient, viewer: string | null): Promise<Pick<ResearchState, "claude" | "free">> {
	if (!viewer) return { claude: null, free: (await siteAiReady(db, null, "free_plan")) ? "account" : null };
	const [keys, owner, { data }] = await Promise.all([
		readOwnKeysState(db, viewer),
		isSiteOwner(db, viewer),
		db.from("users").select("email_opt_in, free_plan_at").eq("id", viewer).maybeSingle<{ email_opt_in: boolean | null; free_plan_at: string | null }>(),
	]);
	const own = keys.providers.some((p) => p.id === "anthropic" && p.connected && p.status === "ok") ? "own" : null;
	if (owner) return { claude: own ?? ((await siteAiReady(db, viewer, "client_plan")) ? "site" : null), free: null };
	if (!(await siteAiReady(db, null, "free_plan"))) return { claude: own, free: null };
	const free = data?.free_plan_at || !(await siteAiReady(db, viewer, "free_plan")) ? "used" : data?.email_opt_in === true ? null : "newsletter";
	return { claude: free ? own : "free", free };
}

/** What a plan's research starts from, and whose keys it would run on for `viewer`. */
export async function researchState(db: SupabaseClient, viewer: string | null, pageId: string): Promise<ResearchState> {
	const [row, industries, claude, apify, claudeOwner, apifyOwner] = await Promise.all([readRow(db, pageId), listIndustries(db), claudeFor(db, viewer), viewer ? getProviderSecrets(db, viewer, "apify") : null, viewer && keyOwnerFor(db, viewer, "anthropic"), viewer && keyOwnerFor(db, viewer, "apify")]);
	const [place] = row.area === WORLD ? [] : await placesById(db, [row.area]);
	return {
		website: row.website,
		accounts: row.accounts,
		goals: goalsIn(row.goals),
		industry: row.industry ?? "",
		area: row.area,
		place: place?.label ?? "",
		madeAt: row.made_at,
		running: Boolean(row.started_at && Date.parse(row.started_at) > Date.now() - STALE),
		industries,
		signedIn: viewer !== null,
		...claude,
		hasApify: Boolean(apify),
		shared: { claude: claude.claude === "own" && claudeOwner !== viewer, apify: Boolean(apify) && apifyOwner !== viewer },
	};
}

/** What was typed about a business. `accounts`: profile addresses. */
export interface ResearchChange {
	website?: unknown;
	accounts?: unknown;
	goals?: unknown;
	/** "" leaves it to Claude. */
	industry?: unknown;
	area?: unknown;
}

/** Keeps the part of a change that is there. Throws `SiteAiError`, saying which field, for what the person can put right. */
export async function changeResearch(db: SupabaseClient, pageId: string, c: ResearchChange): Promise<void> {
	const row: Partial<Row> = {};
	if (c.website !== undefined) {
		const typed = typeof c.website === "string" ? c.website.trim() : "";
		const website = typed ? readWebsite(typed) : "";
		if (website === null) throw new SiteAiError("website", 400);
		row.website = website;
	}
	if (c.accounts !== undefined) {
		const typed = (Array.isArray(c.accounts) ? c.accounts : []).filter((a): a is string => typeof a === "string" && a.trim() !== "");
		row.accounts = typed.slice(0, MAX_CLIENT_ACCOUNTS).map((typedOne) => {
			const a = readTypedAccount(typedOne);
			if (!a.ok) throw new SiteAiError("accounts", 400);
			return { platform: a.platform, handle: a.handle, profileUrl: a.profileUrl };
		});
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
	if (Object.keys(row).length) rowsOf(await db.from(TABLE).upsert({ page_id: pageId, ...row }, { onConflict: "page_id" }).select("page_id"));
}

/** The profiles a pipeline posts to, for a plan nobody gave any yet; an address that is no profile is left out. */
export async function startFromProfiles(db: SupabaseClient, pageId: string, addresses: readonly string[]): Promise<void> {
	const accounts = addresses.filter((a) => readTypedAccount(a).ok);
	if (accounts.length && (await readRow(db, pageId)).accounts.length === 0) await changeResearch(db, pageId, { accounts });
}

/**
 * One step of the work. Answers the names of accounts whose posts could not be read. Looking for accounts
 * and reading posts may be left out or fail: the report is then made from what is there.
 */
export async function runResearchStep(db: SupabaseClient, userId: string, pageId: string, step: ClientStep, language: string): Promise<string[]> {
	const row = await readRow(db, pageId);
	if (!row.website && row.accounts.length === 0) throw new SiteAiError("pages", 400);
	const { claude } = step === "posts" ? { claude: null } : await claudeFor(db, userId);
	const use = claude === "site" ? "client_plan" : claude === "free" ? "free_plan" : null;
	const ask: Asker = (question) => (use ? askSiteAi(db, userId, use, question) : askWebForUser(db, userId, "client_plan", question));
	if (step === "business") {
		if (row.industry) return [];
		const found = await askBusiness(db, ask, row.website, row.accounts.map((a) => a.profileUrl));
		if (!found.industries[0]) throw new SiteAiError("industry", 400);
		const area = row.area === WORLD ? mainArea({ reach: found.reach, places: await placesById(db, found.places) }) : row.area;
		rowsOf(await db.from(TABLE).update({ industry: found.industries[0], area }).eq("page_id", pageId).select("page_id"));
		return [];
	}
	if (step === "posts") {
		// One after the other: a free Apify plan runs two at a time.
		const own = await readPublicPosts(db, userId, row.accounts);
		await keepPosts(db, pageId, today().week, own.rows);
		const unread = row.industry ? await readMarketPosts(db, userId, { industry: row.industry, area: row.area }) : [];
		await freshenReport(db, userId, pageId);
		return [...own.failed, ...unread];
	}
	if (!row.industry) throw new SiteAiError("industry", 400);
	const where = { industry: row.industry, area: row.area };
	if (step === "accounts") {
		await findIndustryAccounts(db, userId, where.industry, where.area, false, ask);
		return [];
	}
	if (claude !== "free") {
		await writeReport(db, userId, pageId, row, where, ask, language);
		return [];
	}
	// The one the site gives: taken before it is made, so two at once make one, and given back when none came of it.
	const at = new Date().toISOString();
	if (rowsOf(await db.from("users").update({ free_plan_at: at }).eq("id", userId).is("free_plan_at", null).select("id")).length === 0) throw new SiteAiError("used", 409);
	try {
		await writeReport(db, userId, pageId, row, where, ask, language);
	} catch (err) {
		await db.from("users").update({ free_plan_at: null }).eq("id", userId).eq("free_plan_at", at);
		throw err;
	}
	return [];
}

/** Keeps the newest posts of a plan's accounts, in place of those kept of the same accounts, and what they say of this week. */
export async function keepPosts(db: SupabaseClient, pageId: string, week: string, rows: readonly PostRow[]): Promise<void> {
	if (!rows.length) return;
	const kept = rowsOf<{ accounts: TypedAccount[]; posts: PostRow[] | null }>(await db.from(TABLE).select("accounts, posts").eq("page_id", pageId))[0];
	if (!kept) return;
	const read = new Set(rows.map((r) => r.account_id));
	rowsOf(await db.from(TABLE).update({ posts: [...(kept.posts ?? []).filter((p) => !read.has(p.account_id)), ...rows] }).eq("page_id", pageId).select("page_id"));
	await keepWeek(db, pageId, week, kept.accounts, rows);
}

/** From what is kept: the client's own posts that did best, its market's, and the accounts of its market. */
async function postsToShow(db: SupabaseClient, userId: string, pageId: string, row: Row, where: { industry: string; area: string }) {
	const [kept, market, { accounts }] = await Promise.all([
		db.from(TABLE).select("posts").eq("page_id", pageId).maybeSingle<{ posts: PostRow[] | null }>(),
		marketPosts(db, userId, where),
		industryAccounts(db, where.industry, where.area),
	]);
	const name = new Map(row.accounts.map((a) => [accountId(a), { name: a.handle, platform: a.platform }]));
	// Rows of an account since taken off are left out.
	const rows = (kept.data?.posts ?? []).filter((p) => name.has(p.account_id));
	// A client's own account can be among the industry's; its posts are not a competitor's.
	const theirs = new Set(row.accounts.map((a) => a.profileUrl.toLowerCase()));
	const own = new Set(accounts.filter((a) => theirs.has(a.profileUrl.toLowerCase())).map((a) => a.id));
	return {
		ownPosts: bestPosts(rows, (id) => name.get(id) ?? { name: "", platform: "" }, POSTS_SHOWN).posts,
		marketPosts: market.filter((p) => !own.has(p.accountId)),
		others: accounts.filter((a) => !own.has(a.id)),
	};
}

/** That no report is being written, or one was started too long ago to still be. */
const notRunning = () => `started_at.is.null,started_at.lt.${new Date(Date.now() - STALE).toISOString()}`;

/** Shows the newest posts in the research that was made; what Claude wrote stays. One being made again has them by itself. */
export async function freshenReport(db: SupabaseClient, userId: string, pageId: string): Promise<void> {
	const row = await readRow(db, pageId);
	if (!row.report || !row.made_at || !row.industry) return;
	const { ownPosts, marketPosts } = await postsToShow(db, userId, pageId, row, { industry: row.industry, area: row.area });
	rowsOf(await db.from(TABLE).update({ report: { ...row.report, ownPosts, marketPosts, postsAt: new Date().toISOString() } }).eq("page_id", pageId).eq("made_at", row.made_at).or(notRunning()).select("page_id"));
}

async function writeReport(db: SupabaseClient, userId: string, pageId: string, row: Row, where: { industry: string; area: string }, ask: Asker, language: string): Promise<void> {
	const startedAt = new Date().toISOString();
	const taken = rowsOf(await db.from(TABLE).update({ started_at: startedAt }).eq("page_id", pageId).or(notRunning()).select("page_id"));
	if (taken.length === 0) throw new SiteAiError("running", 409);
	const finish = async (change: Partial<Row>) => rowsOf(await db.from(TABLE).update({ ...change, started_at: null }).eq("page_id", pageId).eq("started_at", startedAt).select("page_id"));
	try {
		const [{ ownPosts, marketPosts, others }, findings, places, before] = await Promise.all([
			postsToShow(db, userId, pageId, row, where),
			industryFindings(db, where.industry, where.area),
			where.area === WORLD ? [] : placesById(db, [where.area]),
			onPage(db, pageId, row),
		]);
		const { plan } = await askForPlan(db, ask, {
			...where,
			language,
			pages: [row.website, ...row.accounts.map((a) => a.profileUrl)].filter(Boolean),
			goals: goalsIn(row.goals),
			places: places.map((p) => p.label),
			market: findings,
			before: before?.ideas ?? [],
			ownPosts,
			marketPosts,
		});
		await finish({ report: toReport(plan, ownPosts, marketPosts, others), made_at: new Date().toISOString() });
	} catch (err) {
		await finish({}).catch((e) => console.warn("[business] client plan not freed:", e instanceof Error ? e.message : e));
		throw err;
	}
}

const toReport = (plan: Made, ownPosts: ClientReport["ownPosts"], market: ClientReport["marketPosts"], accounts: IndustryAccount[]): ClientReport => ({
	summary: plan.summary,
	audience: plan.audience,
	reviews: plan.reviews,
	ideas: plan.ideas.map(({ source_url, format, ...i }) => ({ ...i, format: format as ClientReport["ideas"][number]["format"], sourceUrl: source_url })),
	rules: plan.rules.map((r) => ({ rule: r.rule, sourceUrl: r.source_url })),
	ownPosts,
	marketPosts: market,
	watch: plan.watch.flatMap((w) => {
		const a = accounts.find((x) => x.id === w.account_id);
		return a ? [{ platform: a.platform, name: a.name || a.handle, profileUrl: a.profileUrl, style: a.style || a.about, lastPostOn: a.lastPostOn, why: w.why }] : [];
	}),
});

/** What the site's owner sells with a plan (/admin → Access, "Show on client plans"), while it is on sale. */
export async function planPackages(db: SupabaseClient): Promise<PlanPackage[]> {
	const { data, error } = await db.from("access_products").select("*").eq("on_client_plans", true).eq("on_sale", true).order("position", { ascending: true });
	if (error) return [];
	const names = await productLinkNames(db);
	return ((data ?? []) as Record<string, unknown>[]).map(toProduct).map((p) => ({ name: p.name, summary: p.summary, amount: p.amount, currency: p.currency, monthly: p.billing === "monthly", setupFee: Number(p.setup_fee) > 0 ? p.setup_fee : null, path: buyPath({ id: p.id, link_name: names.get(p.id.toLowerCase()) }) }));
}

const made = (row: Row): Pick<PlanResearch, "report" | "madeAt"> | null => (row.report && row.made_at ? { report: row.report, madeAt: row.made_at } : null);

/** What a plan is for, and its research as everyone who sees the plan sees it; null before any is made. */
export async function shownResearch(db: SupabaseClient, pageId: string, name: string): Promise<{ goals: Goal[]; research: PlanResearch | null }> {
	const row = await readRow(db, pageId);
	const done = made(row);
	return { goals: goalsIn(row.goals), research: done && { name, website: row.website, accounts: row.accounts, ...done } };
}

/** Whether a plan's research was made. */
export const isResearched = async (db: SupabaseClient, pageId: string): Promise<boolean> => (await readRow(db, pageId)).made_at !== null;

const postsToApprove = async (db: SupabaseClient, pageId: string): Promise<PostToApprove[]> =>
	(await planPosts(db, pageId)).filter((p) => p.is_post).map((p) => ({ opening: p.title, style: p.body, vote: p.post_status === "approved" ? 1 : p.post_status === "rejected" ? -1 : 0 }));

/** What is on a plan page as a plan: its posts to approve, each with the client's answer, and the ideas of its research. */
const onPage = async (db: SupabaseClient, pageId: string, row: Row): Promise<ContentPlan | null> => planOfPage(made(row), await postsToApprove(db, pageId));

const approvedFirst = (plan: ContentPlan | null): PostToApprove[] => (plan?.ideas ?? []).map(({ opening, style, vote }) => ({ opening, style, vote })).sort((a, b) => b.vote - a.vote);

/** What there is to film on a plan page, with the client's answers: the approved first, the rejected last. */
export const ideasOnPage = async (db: SupabaseClient, pageId: string): Promise<PostToApprove[]> => approvedFirst(await onPage(db, pageId, await readRow(db, pageId)));

/**
 * What an email of a day tells of a plan's own page (plan-mail.ts). The idea is one of those approved, or
 * while none is of those nobody turned down, for the day's network where there is one, and another one each
 * day; the post, the market's best on that network or else of all. `waiting`: posts nobody answered yet.
 */
export async function planNews(db: SupabaseClient, pageId: string, day: Day): Promise<{ website: string; idea: string; post: ClientReport["marketPosts"][number] | null; waiting: number }> {
	const [row, posts] = await Promise.all([readRow(db, pageId), postsToApprove(db, pageId)]);
	const ideas = planOfPage(made(row), posts)?.ideas ?? [];
	const market = row.report?.marketPosts ?? [];
	const ofDay = <T extends { platform: string }>(list: readonly T[]) => list.filter((x) => x.platform === READ_ON[day.weekday]);
	const [approved, open] = [1, 0].map((vote) => ideas.filter((i) => i.opening && i.vote === vote));
	const good = approved.length ? approved : open;
	const fit = ofDay(good);
	return { website: row.website, idea: turnOf(fit.length ? fit : good, day)?.opening ?? "", post: ofDay(market)[0] ?? market[0] ?? null, waiting: posts.filter((p) => p.opening && p.vote === 0).length };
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
