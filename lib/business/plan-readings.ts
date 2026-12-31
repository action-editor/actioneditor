/**
 * Reads the numbers of a plan's accounts each week without anyone pressing a button: one network a weekday
 * (plan-week.ts), when the newsletter's automation asks for the day's email fields (/api/beehiiv/webhook).
 * Only where the site's owner turned daily updates on (/admin → Plan emails), for a plan whose own people
 * turned it on, with the own Apify key of the one who did and under the limit they set. Apify is not waited
 * for: it calls /api/plan-read/<name> when the run is over. Server only.
 */
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { apifyCost, apifyReads, type OwnedPost, readApifyRun, startApifyPosts } from "@/integrations/apify";
import { getProviderSecrets } from "@/lib/credentials/provider-credentials";
import { keyOwnerFor } from "@/lib/keys/shares";
import { myPlans } from "@/lib/pages/my-plans-store";
import { signReading } from "@/lib/pages/plan-passes";
import { appOrigin, siteUrl } from "@/lib/site/app-origin";
import { siteSettings } from "@/lib/site/settings";
import { SiteAiError } from "@/lib/site-ai";
import type { TypedAccount } from "@/lib/social/typed-accounts";
import { freshenReport, keepPosts } from "./client-plan-store";
import { announcePlans } from "./plan-mail";
import { type Day, MOST_USD, READ_ON, type WeeklyState } from "./plan-week";
import { accountId } from "./plan-week-store";
import { dueInMarket, handleOf, keepMarketPosts, markRead, toRow, WEEKLY_POSTS } from "./post-numbers";

const PLANS = "plan_research";
const NUMBERS = "plan_numbers";
const DAY = 86_400_000;
/** A reading whose end was not heard of within this is asked about. */
const LOST = 60 * 60_000;
/** Accounts of the plan's industry that are read with its own, those due first (post-numbers.ts readNext). */
const MARKET_EACH = 2;
const NETWORKS = Object.entries(READ_ON).flatMap(([weekday, platform]) => (apifyReads(platform) ? [{ platform, weekday: Number(weekday) }] : []));

interface Plan {
	page_id: string;
	accounts: TypedAccount[];
	industry: string | null;
	area: string;
	weekly_usd: number | null;
	weekly_by: string | null;
}

function rowsOf<T>({ data, error }: { data: unknown; error: { message: string } | null }): T[] {
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}
const plansOf = async (db: SupabaseClient, pageIds: readonly string[]): Promise<Plan[]> => rowsOf<Plan>(await db.from(PLANS).select("page_id, accounts, industry, area, weekly_usd, weekly_by").in("page_id", [...pageIds]));
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
/** Their own Apify key: whoever shared one with them did not say yes to readings nobody presses a button for. */
async function ownKey(db: SupabaseClient, userId: string): Promise<string | null> {
	const [inUse, owner] = await Promise.all([getProviderSecrets(db, userId, "apify"), keyOwnerFor(db, userId, "apify")]);
	return (owner === userId && inUse?.apiKey) || null;
}
/** The most that reading this many accounts costs. */
const costOf = (platform: string, accounts: number): number => apifyCost(platform, accounts * WEEKLY_POSTS);

/** The weekly readings of a plan, for one of its own people. */
export async function weeklyState(db: SupabaseClient, viewer: string, pageId: string): Promise<WeeklyState> {
	const [plans, rows, apify] = await Promise.all([
		plansOf(db, [pageId]),
		db.from(NUMBERS).select("platform, read_at, usd").eq("page_id", pageId).gte("started_at", ago(30 * DAY)).order("started_at", { ascending: false }),
		ownKey(db, viewer),
	]);
	const month = rowsOf<{ platform: string; read_at: string | null; usd: number }>(rows);
	const [plan] = plans;
	return {
		offered: siteSettings().planUpdates,
		usd: plan?.weekly_usd ? Number(plan.weekly_usd) : null,
		by: plan?.weekly_by ? (plan.weekly_by === viewer ? "me" : "other") : null,
		spent: month.reduce((n, r) => n + Number(r.usd), 0),
		hasApify: Boolean(apify),
		reads: NETWORKS.flatMap((n) => {
			const own = plan?.accounts.filter((a) => a.platform === n.platform).length ?? 0;
			return own ? [{ ...n, usd: costOf(n.platform, own + (plan.industry ? MARKET_EACH : 0)), readAt: month.find((r) => r.platform === n.platform && r.read_at)?.read_at ?? null }] : [];
		}),
	};
}

/** Turns them on, to use at most `usd` in 30 days of this person's Apify credit, or off. Throws `SiteAiError` saying what is wrong: usd, or apify without a key of their own. */
export async function switchWeekly(db: SupabaseClient, viewer: string, pageId: string, usd: number | null): Promise<void> {
	if (usd !== null) {
		if (!(usd >= 1 && usd <= MOST_USD)) throw new SiteAiError("usd", 400);
		if (!(await ownKey(db, viewer))) throw new SiteAiError("apify", 400);
	}
	rowsOf(await db.from(PLANS).upsert({ page_id: pageId, weekly_usd: usd, weekly_by: usd === null ? null : viewer }, { onConflict: "page_id" }).select("page_id"));
}

/** Starts the day's readings of the plans this person's emails tell of. One that was read this week, or is being read, is left. */
export async function startReadings(db: SupabaseClient, userId: string, day: Day): Promise<void> {
	const platform = READ_ON[day.weekday];
	if (!siteSettings().planUpdates || !appOrigin({ forOthers: true }) || !apifyReads(platform)) return;
	const { emailed, newsletter } = await myPlans(db, userId);
	if (!newsletter || !emailed.length) return;
	const plans = (await plansOf(db, emailed)).filter((p) => p.weekly_usd && p.accounts.some((a) => a.platform === platform));
	for (const payer of new Set(plans.flatMap((p) => p.weekly_by ?? []))) await startFor(db, payer, platform, day, plans.filter((p) => p.weekly_by === payer));
}

async function startFor(db: SupabaseClient, payer: string, platform: string, day: Day, asked: readonly Plan[]): Promise<void> {
	const key = await ownKey(db, payer);
	if (!key) return;
	// Someone taken off the pipeline since pays for nothing more.
	const { plans } = await myPlans(db, payer);
	const theirs = asked.filter((p) => plans.some((x) => x.pageId === p.page_id && x.edit));
	const ids = theirs.map((p) => p.page_id);
	if (!ids.length) return;
	// Those are settled first: what they read is not paid for twice.
	const lost = rowsOf<{ reading: string }>(await db.from(NUMBERS).select("reading").in("page_id", ids).eq("platform", platform).eq("week", day.week).is("read_at", null).lt("started_at", ago(LOST)));
	for (const reading of new Set(lost.map((r) => r.reading))) await finishReading(db, reading, day);
	const month = rowsOf<{ page_id: string; usd: number }>(await db.from(NUMBERS).select("page_id, usd").in("page_id", ids).gte("started_at", ago(30 * DAY)));
	const reading = randomUUID();
	const wanted = await Promise.all(
		theirs.map(async (plan) => {
			const own = plan.accounts.filter((a) => a.platform === platform).map((a) => a.profileUrl);
			const market = plan.industry ? (await dueInMarket(db, payer, { industry: plan.industry, area: plan.area }, { platform })).slice(0, MARKET_EACH) : [];
			const usd = costOf(platform, own.length + market.length);
			const spent = month.filter((r) => r.page_id === plan.page_id).reduce((n, r) => n + Number(r.usd), 0);
			return { fits: spent + usd <= Number(plan.weekly_usd), urls: [...own, ...market.map((a) => a.url)], row: { page_id: plan.page_id, platform, week: day.week, started_at: new Date().toISOString(), reading, paid_by: payer, usd, market: market.map((a) => a.id) } };
		}),
	);
	const fitting = wanted.filter((w) => w.fits);
	if (!fitting.length) return;
	const taken = rowsOf<{ page_id: string }>(await db.from(NUMBERS).upsert(fitting.map((w) => w.row), { onConflict: "page_id,platform,week", ignoreDuplicates: true }).select("page_id")).map((r) => r.page_id);
	const mine = fitting.filter((w) => taken.includes(w.row.page_id));
	if (!mine.length) return;
	const profiles = new Map(mine.flatMap((w) => w.urls).map((url) => [handleOf(url), url]));
	let run: string;
	try {
		run = await startApifyPosts(key, platform, [...profiles].map(([handle, url]) => ({ handle, url })), WEEKLY_POSTS, siteUrl(`/api/plan-read/${signReading(reading, day.date)}`, { forOthers: true }));
	} catch (err) {
		console.warn("[plans] reading not started:", err instanceof Error ? err.message : err);
		rowsOf(await db.from(NUMBERS).delete().eq("reading", reading).select("page_id"));
		return;
	}
	rowsOf(await db.from(NUMBERS).update({ run_id: run }).eq("reading", reading).select("page_id"));
	await markRead(db, [...new Set(mine.flatMap((w) => w.row.market))]);
}

/**
 * Keeps what a run read, once Apify says it is over, and brings the emails of everyone who has those plans
 * up to date. "wait": it is not over after all, and Apify is to say so again. Saying it twice changes nothing.
 */
export async function finishReading(db: SupabaseClient, reading: string, day: Day): Promise<"done" | "wait"> {
	const rows = rowsOf<{ page_id: string; platform: string; week: string; started_at: string; read_at: string | null; run_id: string | null; paid_by: string | null; market: string[] }>(
		await db.from(NUMBERS).select("page_id, platform, week, started_at, read_at, run_id, paid_by, market").eq("reading", reading),
	);
	const open = rows.filter((r) => !r.read_at);
	if (open.length) {
		const [{ platform, week, started_at, run_id, paid_by }] = open;
		// The run's id is kept a moment after it started, or never.
		if (!run_id && started_at > ago(LOST)) return "wait";
		const key = paid_by && (await ownKey(db, paid_by));
		const posts = key && run_id ? await readApifyRun(key, platform, run_id) : "failed";
		if (posts === "going") return "wait";
		if (posts === "failed") {
			console.warn("[plans] a reading came to nothing:", platform);
			// The week is free again: the next to ask for the day's email starts another.
			rowsOf(await db.from(NUMBERS).delete().eq("reading", reading).is("read_at", null).select("page_id"));
			return "done";
		}
		await keepRun(db, paid_by as string, platform, week, posts, open);
		// Also of a plan whose accounts gave nothing: they are not paid for again this week.
		rowsOf(await db.from(NUMBERS).update({ read_at: new Date().toISOString() }).eq("reading", reading).is("read_at", null).select("page_id"));
	}
	await tellReaders(db, rows.map((r) => r.page_id), day);
	return "done";
}

async function keepRun(db: SupabaseClient, payer: string, platform: string, week: string, posts: readonly OwnedPost[], rows: ReadonlyArray<{ page_id: string; market: string[] }>): Promise<void> {
	const of = (url: string) => posts.filter((p) => handleOf(p.owner, platform) === handleOf(url)).map((p) => p.post);
	const market = [...new Set(rows.flatMap((r) => r.market))];
	for (const a of market.length ? rowsOf<{ id: string; profile_url: string }>(await db.from("industry_accounts").select("id, profile_url").in("id", market)) : []) {
		const theirs = of(a.profile_url);
		if (theirs.length) await keepMarketPosts(db, a.id, theirs);
	}
	for (const plan of await plansOf(db, rows.map((r) => r.page_id))) {
		const own = plan.accounts.filter((a) => a.platform === platform);
		await keepPosts(db, plan.page_id, week, own.flatMap((a) => of(a.profileUrl).map((post) => ({ ...toRow(post), account_id: accountId(a), via: "apify" }))));
		await freshenReport(db, payer, plan.page_id);
	}
}

/** For everyone whose emails can tell of these plans: who made them, or whose pipeline it is and whoever it is shared with. */
async function tellReaders(db: SupabaseClient, pageIds: readonly string[], day: Day): Promise<void> {
	const pages = pageIds.length ? rowsOf<{ created_by: string | null; pipeline_id: string | null }>(await db.from("pages").select("created_by, pipeline_id").in("id", [...pageIds])) : [];
	const pipelines = pages.flatMap((p) => p.pipeline_id ?? []);
	const inPipelines = pipelines.length ? await Promise.all([db.from("pipeline_configs").select("user_id").in("id", pipelines), db.from("pipeline_shares").select("user_id").in("pipeline_id", pipelines)]) : [];
	const people = [...new Set([...pages.flatMap((p) => (p.pipeline_id ? [] : (p.created_by ?? []))), ...inPipelines.flatMap((r) => rowsOf<{ user_id: string }>(r).map((u) => u.user_id))])];
	for (let i = 0; i < people.length; i += 4) await Promise.all(people.slice(i, i + 4).map((who) => announcePlans(db, who, day)));
}
