/**
 * Makes and keeps plans for clients (client-plan.ts). All of it runs when the person presses the
 * button, on the Claude and Apify keys of their own account; only the site's owner, without a Claude
 * key of their own, uses the site's. Every row is read by its owner's id, except by `sharedPlan`
 * (whoever has the link of a plan that is shared) and `planResearch` (a plan its owner put it on).
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { productLinkNames } from "@/lib/access/checkout-page";
import { toProduct } from "@/lib/access/store";
import { buyPath } from "@/lib/access/types";
import { isInstallOwner } from "@/lib/auth/admin";
import { getProviderSecrets } from "@/lib/credentials/provider-credentials";
import { askWebForUser, readOwnKeysState } from "@/lib/llm/own-keys";
import { createPromotionPlan } from "@/lib/pages/plan-store";
import { askSiteAi, SiteAiError, siteAiReady } from "@/lib/site-ai";
import { readTypedAccount, type TypedAccount } from "@/lib/social/typed-accounts";
import { isClientPlanToken } from "@/lib/pages/site-paths";
import { type Asker, line } from "./answers";
import { CLIENT_NAME_MAX, type ClientPlan, type ClientPlans, type ClientReport, type ClientStep, clientOfSteer, MAX_CLIENT_ACCOUNTS, MAX_CLIENTS, type PlanPackage, planOfClient, type SharedPlan } from "./client-plan";
import { findIndustryAccounts, industryAccounts, industryFindings } from "./lookup";
import { type ContentPlan, planSteerId } from "./plan";
import { askForPlan, type Made, readPlan } from "./plan-store";
import { bestPosts, marketPosts, type PostRow, readMarketPosts, readPublicPosts } from "./post-numbers";
import { type IndustryAccount, readWebsite, WORLD } from "./profile";
import { listIndustries, placesById } from "./store";

const TABLE = "client_plans";
const COLUMNS = "id, name, website, accounts, industry, area, report, made_at, started_at, token, shared";
const STALE = 10 * 60_000;
const POSTS_SHOWN = 6;

interface Row {
	id: string;
	name: string;
	website: string;
	accounts: TypedAccount[];
	industry: string | null;
	area: string;
	report: ClientReport | null;
	made_at: string | null;
	started_at: string | null;
	token: string;
	shared: boolean;
}

function rowsOf<T>({ data, error }: { data: unknown; error: { message: string } | null }): T[] {
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}

/** Their plans show what this site sells, on the page they laid out, and may run on the site's own Claude key. */
export async function isSiteOwner(db: SupabaseClient, userId: string): Promise<boolean> {
	const { data } = await db.from("users").select("email").eq("id", userId).maybeSingle<{ email: string | null }>();
	return isInstallOwner(data);
}

const toClient = (r: Row, place: string): ClientPlan => ({
	id: r.id,
	name: r.name,
	website: r.website,
	accounts: r.accounts,
	industry: r.industry ?? "",
	area: r.area,
	place,
	report: r.report,
	madeAt: r.made_at,
	running: Boolean(r.started_at && Date.parse(r.started_at) > Date.now() - STALE),
	shared: r.shared,
	path: `/plan/${r.token}`,
});

/** Whose Claude key makes this person's plans: their own, or for the site's owner without one, the site's. */
async function claudeFor(db: SupabaseClient, userId: string): Promise<"own" | "site" | null> {
	const keys = await readOwnKeysState(db, userId);
	if (keys.providers.some((p) => p.id === "anthropic" && p.connected && p.status === "ok")) return "own";
	return (await isSiteOwner(db, userId)) && (await siteAiReady(db, userId, "client_plan")) ? "site" : null;
}

export async function listClients(db: SupabaseClient, userId: string): Promise<ClientPlans> {
	const [rows, industries, claude, apify] = await Promise.all([
		db.from(TABLE).select(COLUMNS).eq("user_id", userId).order("created_at", { ascending: false }).limit(MAX_CLIENTS).then((r) => rowsOf<Row>(r)),
		listIndustries(db),
		claudeFor(db, userId),
		getProviderSecrets(db, userId, "apify"),
	]);
	const places = new Map((await placesById(db, [...new Set(rows.map((r) => r.area).filter((a) => a !== WORLD))])).map((p) => [p.id, p.label]));
	return {
		clients: rows.map((r) => toClient(r, places.get(r.area) ?? "")),
		industries,
		hasClaude: claude !== null,
		siteKey: claude === "site",
		hasApify: Boolean(apify),
	};
}

const readOne = async (db: SupabaseClient, userId: string, id: string): Promise<Row | undefined> => rowsOf<Row>(await db.from(TABLE).select(COLUMNS).eq("id", id).eq("user_id", userId))[0];

/** What was typed about a client. `accounts`: profile addresses. */
export interface ClientChange {
	name?: unknown;
	website?: unknown;
	accounts?: unknown;
	industry?: unknown;
	area?: unknown;
	shared?: unknown;
}

/** The part of a change that is there, checked. Throws `SiteAiError` for what the person can put right. */
async function checkedChange(db: SupabaseClient, c: ClientChange): Promise<Partial<Row>> {
	const row: Partial<Row> = {};
	if (c.name !== undefined) {
		row.name = line(c.name, CLIENT_NAME_MAX);
		if (!row.name) throw new SiteAiError("name", 400);
	}
	if (c.website !== undefined) {
		const typed = typeof c.website === "string" ? c.website.trim() : "";
		const website = typed ? readWebsite(typed) : "";
		if (website === null) throw new SiteAiError("website", 400);
		row.website = website;
	}
	if (c.accounts !== undefined) {
		const typed = (Array.isArray(c.accounts) ? c.accounts : []).filter((a): a is string => typeof a === "string" && a.trim() !== "");
		const read = typed.slice(0, MAX_CLIENT_ACCOUNTS).map((a) => readTypedAccount(a));
		row.accounts = read.map((a) => {
			if (!a.ok) throw new SiteAiError("accounts", 400);
			return { platform: a.platform, handle: a.handle, profileUrl: a.profileUrl };
		});
	}
	if (c.industry !== undefined) {
		if (!(await listIndustries(db)).some((i) => i.id === c.industry)) throw new SiteAiError("industry", 400);
		row.industry = c.industry as string;
	}
	if (c.area !== undefined) {
		if (typeof c.area !== "string" || (c.area !== WORLD && (await placesById(db, [c.area])).length === 0)) throw new SiteAiError("area", 400);
		row.area = c.area;
	}
	if (typeof c.shared === "boolean") row.shared = c.shared;
	return row;
}

export async function addClient(db: SupabaseClient, userId: string, c: ClientChange): Promise<string> {
	const row = await checkedChange(db, { website: "", accounts: [], area: WORLD, ...c, name: c.name ?? "", industry: c.industry ?? "", shared: false });
	if (!row.website && !row.accounts?.length) throw new SiteAiError("pages", 400);
	const have = rowsOf(await db.from(TABLE).select("id").eq("user_id", userId).limit(MAX_CLIENTS));
	if (have.length >= MAX_CLIENTS) throw new SiteAiError("full", 409);
	return rowsOf<{ id: string }>(await db.from(TABLE).insert({ ...row, user_id: userId }).select("id"))[0].id;
}

/** False when the client is not theirs. */
export async function changeClient(db: SupabaseClient, userId: string, id: string, c: ClientChange): Promise<boolean> {
	const row = await checkedChange(db, c);
	if (Object.keys(row).length === 0) return Boolean(await readOne(db, userId, id));
	return rowsOf(await db.from(TABLE).update(row).eq("id", id).eq("user_id", userId).select("id")).length > 0;
}

/** Its page goes with it: the comments and answers on it, and its layout. */
export async function removeClient(db: SupabaseClient, userId: string, id: string): Promise<boolean> {
	const gone = rowsOf<{ token: string }>(await db.from(TABLE).delete().eq("id", id).eq("user_id", userId).select("token"))[0];
	if (gone) rowsOf(await db.from("pages").delete().eq("kind", "promotion").eq("slug", gone.token).eq("created_by", userId).select("id"));
	return Boolean(gone);
}

/** The page behind a client's code, where people comment and answer. Nothing happens when it is there. */
export const openClientPage = (db: SupabaseClient, token: string, name: string, userId: string): Promise<boolean> => createPromotionPlan(db, token, { title: name }, userId, true);

/**
 * One step of the work. Answers the names of accounts whose posts could not be read. The first two
 * may be left out or fail: the plan is then made from what is there.
 */
export async function runClientStep(db: SupabaseClient, userId: string, id: string, step: ClientStep, language: string): Promise<string[]> {
	const client = await readOne(db, userId, id);
	if (!client?.industry) throw new SiteAiError("industry", 404);
	const where = { industry: client.industry, area: client.area };
	const site = step !== "posts" && (await claudeFor(db, userId)) === "site";
	const ask: Asker = (question) => (site ? askSiteAi(db, userId, "client_plan", question) : askWebForUser(db, userId, "client_plan", question));
	if (step === "accounts") {
		await findIndustryAccounts(db, userId, where.industry, where.area, false, ask);
		return [];
	}
	if (step === "posts") {
		// One after the other: a free Apify plan runs two at a time.
		const own = await readPublicPosts(db, userId, client.accounts);
		if (own.rows.length) rowsOf(await db.from(TABLE).update({ posts: own.rows }).eq("id", id).eq("user_id", userId).select("id"));
		return [...own.failed, ...(await readMarketPosts(db, userId, where))];
	}
	await writeReport(db, userId, client, where, ask, language);
	return [];
}

async function writeReport(db: SupabaseClient, userId: string, client: Row, where: { industry: string; area: string }, ask: Asker, language: string): Promise<void> {
	const startedAt = new Date().toISOString();
	const taken = rowsOf(
		await db
			.from(TABLE)
			.update({ started_at: startedAt })
			.eq("id", client.id)
			.eq("user_id", userId)
			.or(`started_at.is.null,started_at.lt.${new Date(Date.now() - STALE).toISOString()}`)
			.select("id"),
	);
	if (taken.length === 0) throw new SiteAiError("running", 409);
	const finish = async (row: Partial<Row>) => rowsOf(await db.from(TABLE).update({ ...row, started_at: null }).eq("id", client.id).eq("user_id", userId).eq("started_at", startedAt).select("id"));
	try {
		const [kept, market, findings, places] = await Promise.all([
			db.from(TABLE).select("posts").eq("id", client.id).eq("user_id", userId).maybeSingle<{ posts: PostRow[] | null }>(),
			marketPosts(db, userId, where),
			industryFindings(db, where.industry, where.area),
			where.area === WORLD ? [] : placesById(db, [where.area]),
		]);
		const name = new Map(client.accounts.map((a) => [`${a.platform}:${a.handle}`, { name: a.handle, platform: a.platform }]));
		// Rows of an account since taken off the client are left out.
		const rows = (kept.data?.posts ?? []).filter((p) => name.has(p.account_id));
		const ownPosts = bestPosts(rows, (id) => name.get(id) ?? { name: "", platform: "" }, POSTS_SHOWN).posts;
		// A client's own account can be among the industry's; its posts are not a competitor's.
		const theirs = new Set(client.accounts.map((a) => a.profileUrl.toLowerCase()));
		const { accounts } = await industryAccounts(db, where.industry, where.area);
		const own = new Set(accounts.filter((a) => theirs.has(a.profileUrl.toLowerCase())).map((a) => a.id));
		const others = market.filter((p) => !own.has(p.accountId));
		const { plan } = await askForPlan(db, ask, {
			...where,
			language,
			pages: [client.website, ...client.accounts.map((a) => a.profileUrl)].filter(Boolean),
			goals: [],
			places: places.map((p) => p.label),
			market: findings,
			before: planOfClient({ report: client.report, madeAt: client.made_at })?.ideas ?? [],
			ownPosts,
			marketPosts: others,
		});
		await finish({ report: toReport(plan, ownPosts, others, accounts.filter((a) => !own.has(a.id))), made_at: new Date().toISOString() });
		await openClientPage(db, client.token, client.name, userId);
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

/** A client's plan with what the server needs to know of it; only `plan` is for whoever sees it. */
export interface FoundPlan {
	plan: SharedPlan;
	/** The client (client_plans). */
	id: string;
	ownerId: string;
	/** Made by the site's owner: it may be laid out as their page and shows what the site sells. */
	siteOwners: boolean;
}

async function found(db: SupabaseClient, row: (Row & { user_id: string }) | undefined): Promise<FoundPlan | null> {
	if (!row?.report || !row.made_at) return null;
	const siteOwners = await isSiteOwner(db, row.user_id);
	return {
		plan: { shared: row.shared, name: row.name, website: row.website, accounts: row.accounts, madeAt: row.made_at, report: row.report, packages: siteOwners ? await planPackages(db) : [] },
		id: row.id,
		ownerId: row.user_id,
		siteOwners,
	};
}

/**
 * The plan behind a link; null when there is none, nothing is made yet, or it is off and `viewer` is
 * not who made it.
 */
export async function sharedPlan(db: SupabaseClient, token: string, viewer: string | null): Promise<FoundPlan | null> {
	if (!isClientPlanToken(token)) return null;
	const row = rowsOf<Row & { user_id: string }>(await db.from(TABLE).select(`${COLUMNS}, user_id`).eq("token", token))[0];
	return row && (row.shared || row.user_id === viewer) ? found(db, row) : null;
}

/** The research its owner put on a plan of another name (plan-store.ts `research`): whoever sees that plan sees this. */
export const planResearch = async (db: SupabaseClient, id: string): Promise<FoundPlan | null> =>
	found(db, rowsOf<Row & { user_id: string }>(await db.from(TABLE).select(`${COLUMNS}, user_id`).eq("id", id))[0]);

/** The plan a pipeline's `agent.steerList` names, when it is this person's: their own, or a client's. */
export async function planOfSteer(db: SupabaseClient, userId: string, listId: string): Promise<ContentPlan | null> {
	if (listId === planSteerId(userId)) return readPlan(db, userId);
	const id = clientOfSteer(listId);
	if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return null;
	const row = await readOne(db, userId, id);
	return planOfClient(row && { report: row.report, madeAt: row.made_at });
}
