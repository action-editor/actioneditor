/**
 * What does well: the person's own posts, and public posts of the accounts in their industry, each
 * with its numbers. Read only when they press a button. Their own come from the service each account
 * is connected through (`Publisher.posts`), and by Apify, on their own key or one shared
 * with them, the first time perhaps on the site's, for an account nothing reads. The industry's come by Apify and are kept for everyone in it, without who asked. An account
 * with no numbers from any of these shows what Claude saw of it on web pages (answers.ts), found while
 * it answered another question. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { apifyCost, apifyHears, apifyMostCost, apifyReads, apifyRecent, apifySearchCost, apifyWordsCost, readApifyPosts, twoAtATime } from "@/integrations/apify";
import { getProviderSecrets } from "@/lib/credentials/provider-credentials";
import { keyOwnerFor, recordSharedKeyUse } from "@/lib/keys/shares";
import { POSTING_ACCOUNT_COLUMNS, type PostingAccountRow, toPostingAccount } from "@/lib/posting/accounts";
import { postingContext } from "@/lib/posting/connections";
import { knownPublisher } from "@/lib/posting/publishers";
import type { AccountPost } from "@/lib/posting/types";
import { readTypedAccount, type TypedAccount } from "@/lib/social/typed-accounts";
import { siteAiReady } from "@/lib/site-ai";
import { FIRST_PROFILES, firstReadingReady, startFirstReading } from "@/lib/site-ai/apify";
import { subjectOf, WEB, type WebPost } from "./answers";
import { finishedAt, industryAccounts } from "./lookup";
import { type Built, type PostNumbers, type RankedPost, type Study, studied } from "./plan";
import { reactions } from "./plan-week";
import { mainArea } from "./profile";
import { readProfile } from "./store";

const OWN = "own_posts";
const MARKET = "industry_posts";
const DAY = 86_400_000;
/** Posts read of an account by the service it is connected through, of one of the industry's, and of each in a weekly reading (plan-readings.ts). Apify reads apifyRecent() of the person's own. */
const SERVICE_POSTS = 30;
export const MARKET_POSTS = 10;
export const WEEKLY_POSTS = 16;
const OWN_ACCOUNTS = 10;
const MARKET_ACCOUNTS = 8;
/** Posts of the industry that are shown, and those Claude is given to learn from: the strong ones, and others only while there are fewer than MARKET_LEAST. */
export const MARKET_SHOWN = 8;
export const MARKET_LEARNED = 30;
const MARKET_LEAST = 12;
/** An industry's account, or a search for its best posts, is not paid for again within this: under a week, so a reading on the same day of each week finds it due. */
export const MARKET_FRESH = 6 * DAY;
/** What is searched for in a market by itself, and in each of two (market-search.ts), and how many of its best videos are listened to (market-videos.ts). */
export const PHRASES = { alone: 5, each: 3 };
export const LISTENED = 5;
/** Older posts say little about what works now. */
const COUNTED = 180 * DAY;
/** Under this many posts there is no usual to compare with. */
const ENOUGH = 4;
/** A post did well by more than chance with this many views, or likes, comments and shares where its views are not known, and this many times the usual. */
export const STRONG = { views: 1000, reactions: 50, times: 2 };
/** An account whose posts usually get fewer views has little to teach. */
const SMALL = 300;

export interface PostRow {
	account_id: string;
	platform?: string;
	post_id: string;
	url: string;
	text: string;
	posted_at: string | null;
	views: number | null;
	likes: number | null;
	comments: number | null;
	shares: number | null;
	/** WEB, or the service that gave it. */
	via: string;
	source_url?: string;
	read_at: string;
	/** Of an industry's video that was listened to (market-videos.ts). */
	built?: Built | null;
}
interface MarketAccount {
	id: string;
	platform: string;
	handle: string;
	profileUrl: string;
	name: string;
	lastPostOn: string;
	usualViews: number | null;
	/** When it was found, and when Apify was last asked for its posts; "" for never. */
	foundAt: string;
	readAt: string;
	/** In the person's own area, not one beside it. */
	home: boolean;
	/** Named by the site's owner as one to learn from first. */
	picked: boolean;
}
/** An account as its posts are ranked and shown under. */
interface About {
	name: string;
	platform: string;
	picked?: boolean;
}
type OwnAccount = PostingAccountRow & { profile_url: string | null };

function rowsOf<T>({ data, error }: { data: unknown; error: { message: string } | null }): T[] {
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}

export const median = (sorted: readonly number[]): number => (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2;

/** Pure: an account's posts of the last COUNTED days with how many times the usual each got, by views where the posts have them, else by likes, comments and shares together; none with too few to have a usual. */
function against(rows: readonly PostRow[], now: number): Array<{ row: PostRow; size: number; usual: number; times: number }> {
	const posts = rows.filter((r) => r.posted_at && now - Date.parse(r.posted_at) < COUNTED);
	const byViews = posts.filter((p) => p.views !== null).length >= ENOUGH;
	const scored = posts.flatMap((row) => {
		const size = byViews ? row.views : reactions(row);
		return size === null ? [] : [{ row, size }];
	});
	if (scored.length < ENOUGH) return [];
	const usual = Math.max(1, median(scored.map((s) => s.size).sort((a, b) => a - b)));
	return scored.map((s) => ({ ...s, usual, times: Math.round((s.size / usual) * 10) / 10 }));
}

/** Pure: the views posts usually get, of those of the last COUNTED days; null with too few that show theirs. */
export function usualOf(posts: ReadonlyArray<Pick<AccountPost, "views" | "postedAt">>, now = Date.now()): number | null {
	const views = posts.flatMap((p) => (p.views !== null && p.postedAt && now - Date.parse(p.postedAt) < COUNTED ? [p.views] : [])).sort((a, b) => a - b);
	return views.length < ENOUGH ? null : Math.round(median(views));
}

/** Pure: whether a post did well by more than chance. A few hundred views can be nine times the usual of a small account. */
export const isStrong = (p: Pick<RankedPost, "views" | "likes" | "comments" | "shares" | "times">): boolean => (p.times ?? 0) >= STRONG.times && (p.views === null ? (reactions(p) ?? 0) >= STRONG.reactions : p.views >= STRONG.views);

/** Pure: whether an account's posts are known to be watched by next to nobody. */
export const isSmall = (usualViews: number | null): boolean => usualViews !== null && usualViews < SMALL;

const toRanked = (p: PostRow, about: (accountId: string) => About, times: number | null): RankedPost => {
	const { name, platform } = about(p.account_id);
	return { accountId: p.account_id, account: name, platform, url: p.url, text: p.text, postedAt: p.posted_at, views: p.views, likes: p.likes, comments: p.comments, shares: p.shares, times, sourceUrl: times === null ? (p.source_url ?? "") : "", ...(p.built ? { built: p.built } : {}) };
};

/**
 * Pure: the posts that did best, each against what its own account usually gets, since a view on one
 * platform is not a view on another. The strong ones come first; among them, and then among the others,
 * each account's best comes before any account's second: one account with a few lucky posts does not fill the
 * list. Of those, the ones of the accounts the site's owner named come before others.
 */
export function rankPosts(rows: readonly PostRow[], about: (accountId: string) => About, max: number, now = Date.now()): RankedPost[] {
	const ranked = [...new Set(rows.map((r) => r.account_id))].flatMap((id) =>
		against(rows.filter((r) => r.account_id === id), now)
			.filter((s) => s.size > s.usual)
			.sort((a, b) => b.size - a.size)
			.map(({ row, times }, turn) => {
				const post = toRanked(row, about, times);
				return { post, times, turn, strong: isStrong(post), picked: about(id).picked === true };
			}),
	);
	return ranked
		.sort((a, b) => Number(b.strong) - Number(a.strong) || a.turn - b.turn || Number(b.picked) - Number(a.picked) || b.times - a.times)
		.slice(0, max)
		.map((r) => r.post);
}

/** Pure: the newest posts of each account, in turn, with what each got against that account's usual, whether it did well or not: to see which kinds of post do. */
export function samplePosts(rows: readonly PostRow[], about: (accountId: string) => About, max: number, now = Date.now()): RankedPost[] {
	const each = [...new Set(rows.map((r) => r.account_id))].map((id) =>
		against(rows.filter((r) => r.account_id === id && r.via !== WEB), now)
			.sort((a, b) => newestFirst(a.row, b.row))
			.map(({ row, times }) => toRanked(row, about, times)),
	);
	return inTurn(each, (p) => p.url || `${p.accountId} ${p.text}`).slice(0, max);
}

const counted = (r: PostRow): boolean => [r.views, r.likes, r.comments, r.shares].some((n) => n !== null);

/**
 * Pure: the posts to show. What Claude saw on the web counts only for an account no service gave a
 * number of, comes after the others, and is not compared with a usual: a page names the posts that
 * did well, not the rest.
 */
export function bestPosts(rows: readonly PostRow[], about: (accountId: string) => About, max: number, now = Date.now()): { posts: RankedPost[]; used: PostRow[] } {
	const real = rows.filter((r) => r.via !== WEB);
	const known = new Set(real.filter(counted).map((r) => r.account_id));
	const web = rows.filter((r) => r.via === WEB && !known.has(r.account_id) && (!r.posted_at || now - Date.parse(r.posted_at) < COUNTED));
	const size = (r: PostRow) => r.views ?? reactions(r) ?? 0;
	const seen = web.sort((a, b) => size(b) - size(a)).map((p) => toRanked(p, about, null));
	return { posts: [...rankPosts(real, about, max, now), ...seen].slice(0, max), used: [...real, ...web] };
}

/** Pure: lists as one, the first of each, then the second of each; what is in more than one is there once. */
export function inTurn<T>(lists: readonly (readonly T[])[], key: (item: T) => string): T[] {
	const longest = Math.max(0, ...lists.map((l) => l.length));
	return [...new Map(Array.from({ length: longest }, (_, n) => lists.flatMap((l) => l.slice(n, n + 1))).flat().map((item) => [key(item), item])).values()];
}

/** Pure: of the industry's posts Claude learned from, those to show: the ones an idea rests on (`used`, addresses) first, then the best of the others. `off`: those that teach nothing. */
export function shownPosts(posts: readonly RankedPost[], used: readonly string[], off: readonly string[] = []): RankedPost[] {
	const left = posts.filter((p) => !off.includes(p.url));
	const rests = (p: RankedPost) => p.url !== "" && used.includes(p.url);
	return [...left.filter(rests), ...left.filter((p) => !rests(p))].slice(0, MARKET_SHOWN);
}

const newestFirst = (a: PostRow, b: PostRow): number => (b.posted_at ?? "").localeCompare(a.posted_at ?? "");
/** Older posts of the person's own are neither kept nor told to Claude. */
const YEAR = 365 * DAY;
/** Of one profile, and of all of them together, that Claude is told. */
const TOLD_EACH = 40;
const TOLD_ALL = 160;

/** The newest posts of one of a business's own profiles. */
export interface OwnProfile {
	platform: string;
	/** Empty for an account whose address is not known. */
	url: string;
	readAt: string;
	/** Newest first; `times` null where the account has no usual. */
	posts: RankedPost[];
}

/** Pure: what Claude is told of a business's own posts, all of the newest and not only those that did well: what does not work is as much to learn from. Those it saw on the web itself are left out. */
export function recentPosts(rows: readonly PostRow[], profiles: ReadonlyArray<{ id: string; platform: string; url: string }>, now = Date.now()): OwnProfile[] {
	const found = profiles.flatMap((profile) => {
		const theirs = rows.filter((r) => r.account_id === profile.id && r.via !== WEB);
		const listed = theirs.filter((r) => r.posted_at && now - Date.parse(r.posted_at) < YEAR).sort(newestFirst);
		return listed.length ? [{ profile, theirs, listed }] : [];
	});
	const each = Math.min(TOLD_EACH, Math.floor(TOLD_ALL / (found.length || 1)));
	return found.map(({ profile: { id: _, ...profile }, theirs, listed }) => {
		const times = new Map(against(theirs, now).map((s) => [s.row, s.times]));
		return { ...profile, readAt: latest(theirs) ?? "", posts: listed.slice(0, each).map((r) => ({ ...toRanked(r, () => ({ name: "", platform: profile.platform }), times.get(r) ?? null), sourceUrl: "" })) };
	});
}

/** Posts a profile can keep at its top, however old they are. */
const PINNED = 3;
/** Rows kept of one profile. */
const KEPT_EACH = 60;

/** Pure: the rows to keep once the newest posts of some accounts were read again: those, and the older ones kept before, a year back at most. One as new as those just read that did not come again was taken down. */
export function withOlder(kept: readonly PostRow[], read: readonly PostRow[], now = Date.now()): PostRow[] {
	const accounts = [...new Set(read.map((r) => r.account_id))];
	return [
		...kept.filter((r) => !accounts.includes(r.account_id)),
		...accounts.flatMap((id) => {
			const newest = read.filter((r) => r.account_id === id);
			const from = newest.flatMap((r) => r.posted_at ?? []).sort()[PINNED] ?? "";
			const older = kept.filter((r) => r.account_id === id && r.posted_at !== null && r.posted_at < from && now - Date.parse(r.posted_at) < YEAR && !newest.some((n) => n.post_id === r.post_id));
			return [...newest, ...older.sort(newestFirst)].slice(0, KEPT_EACH);
		}),
	];
}

export const toRow = (post: AccountPost) => ({ post_id: post.postId, url: post.url, text: post.text, posted_at: post.postedAt, views: post.views, likes: post.likes, comments: post.comments, shares: post.shares, read_at: new Date().toISOString() });

const ownAccounts = async (db: SupabaseClient, userId: string): Promise<OwnAccount[]> =>
	rowsOf<OwnAccount>(await db.from("user_social_connections").select(`${POSTING_ACCOUNT_COLUMNS}, profile_url`).eq("user_id", userId).limit(50)).slice(0, OWN_ACCOUNTS);

/** The reader of an account's posts: its service, Apify, or nothing. */
function readerOf(row: OwnAccount): "service" | "apify" | null {
	if (row.status !== "needs_reconnect" && knownPublisher(row.publisher)?.posts) return "service";
	return row.profile_url && apifyReads(row.platform ?? "") ? "apify" : null;
}

/** Pure: whether an account's newest known post is too old to learn from. One with no known date may be posting. */
export const goneQuiet = (lastPostOn: string, now = Date.now()): boolean => lastPostOn !== "" && now - Date.parse(lastPostOn) > COUNTED;

/** An industry and the area to look in: the person's own unless said. */
export interface Where {
	industry: string;
	area: string;
}
export async function ownWhere(db: SupabaseClient, userId: string): Promise<Where> {
	const profile = await readProfile(db, userId);
	return { industry: profile.industries[0] ?? "", area: mainArea(profile) };
}

/** The industry's accounts that still post: the ones they were told to watch first, then those the site's owner named, then by newest post. */
async function marketAccounts(db: SupabaseClient, userId: string, { industry, area }: Where): Promise<MarketAccount[]> {
	if (!industry) return [];
	const [{ accounts }, watch] = await Promise.all([industryAccounts(db, industry, area), db.from("content_watch").select("account_id").eq("user_id", userId)]);
	const watched = new Set(rowsOf<{ account_id: string }>(watch).map((w) => w.account_id));
	const posting = accounts.filter((a) => !goneQuiet(a.lastPostOn));
	if (!posting.length) return [];
	const times = new Map(rowsOf<{ id: string; areas: string[] | null; found_at: string; posts_read_at: string | null }>(await db.from("industry_accounts").select("id, areas, found_at, posts_read_at").in("id", posting.map((a) => a.id))).map((r) => [r.id, r]));
	return posting
		.map((a) => ({ ...a, foundAt: times.get(a.id)?.found_at ?? "", readAt: times.get(a.id)?.posts_read_at ?? "", home: times.get(a.id)?.areas?.includes(area) ?? false, picked: a.picked === true }))
		.sort((a, b) => Number(watched.has(b.id)) - Number(watched.has(a.id)) || Number(b.picked) - Number(a.picked) || b.lastPostOn.localeCompare(a.lastPostOn));
}
/**
 * Pure: those to read with Apify next. The ones never read come first: those the site's owner named, then those
 * of the person's own area before those near it, and the last found before the others. Then the ones read before
 * MARKET_FRESH, the one read longest ago first and the small ones last; the named and the others in turn, so a
 * long list of the one does not keep the other from being read. One read since waits, also when nothing came of it.
 */
export function readNext<A extends { id: string; platform: string; foundAt: string; readAt: string; home: boolean; usualViews: number | null; picked: boolean }>(accounts: readonly A[], now = Date.now()): A[] {
	const due = accounts.filter((a) => apifyReads(a.platform) && !(a.readAt && now - Date.parse(a.readAt) < MARKET_FRESH));
	const fresh = due.filter((a) => !a.readAt).sort((a, b) => Number(b.picked) - Number(a.picked) || Number(b.home) - Number(a.home) || b.foundAt.localeCompare(a.foundAt));
	const again = due.filter((a) => a.readAt).sort((a, b) => Number(isSmall(a.usualViews)) - Number(isSmall(b.usualViews)) || a.readAt.localeCompare(b.readAt));
	return [...fresh, ...inTurn([true, false].map((picked) => again.filter((a) => a.picked === picked)), (a) => a.id)].slice(0, MARKET_ACCOUNTS);
}

const readMarket = async (db: SupabaseClient, accounts: readonly MarketAccount[]): Promise<PostRow[]> => (accounts.length ? rowsOf<PostRow>(await db.from(MARKET).select("account_id, post_id, url, text, posted_at, views, likes, comments, shares, via, source_url, read_at, built").in("account_id", accounts.slice(0, 60).map((a) => a.id)).order("read_at", { ascending: false }).limit(1000)) : []);
function latest(rows: readonly PostRow[]): string | null {
	return rows.reduce<string | null>((at, r) => (!at || r.read_at > at ? r.read_at : at), null);
}

const NOBODY: About = { name: "", platform: "" };
const ownRows = async (db: SupabaseClient, userId: string): Promise<PostRow[]> => rowsOf<PostRow>(await db.from(OWN).select("*").eq("user_id", userId).order("posted_at", { ascending: false }).limit(500));
function named(accounts: readonly MarketAccount[]) {
	const about = new Map<string, About>(accounts.map((a) => [a.id, a]));
	return (id: string) => about.get(id) ?? NOBODY;
}
const bestOfMarket = async (db: SupabaseClient, accounts: readonly MarketAccount[], max: number) => bestPosts(await readMarket(db, accounts), named(accounts), max);

/** `language`: of the page these are shown on, for who has no plan yet. */
export async function postNumbers(db: SupabaseClient, userId: string, language = "English"): Promise<PostNumbers> {
	const where = await ownWhere(db, userId);
	const [accounts, rows, theirs, key, keyOwner, asks, study] = await Promise.all([
		ownAccounts(db, userId),
		ownRows(db, userId),
		marketAccounts(db, userId, where),
		getProviderSecrets(db, userId, "apify"),
		keyOwnerFor(db, userId, "apify"),
		siteAiReady(db, userId, "industry_accounts"),
		db.from("content_plans").select("study").eq("user_id", userId).maybeSingle<{ study: Study | null }>(),
	]);
	const about = new Map(accounts.map((a) => [a.id, { name: a.display_name ?? a.platform ?? "", platform: a.platform ?? "" }]));
	const byApify = accounts.filter((a) => readerOf(a) === "apify");
	const services = accounts.filter((a) => readerOf(a) === "service").length;
	/** Those read for them, on their key or the first time on the site's. */
	const free = !key && byApify.length > 0 && (await firstReadingReady(db, userId));
	const readable = key ? byApify.length : free ? Math.min(byApify.length, FIRST_PROFILES) : 0;
	const work = await marketWork(db, userId, [where], asks);
	const mine = bestPosts(rows, (id) => about.get(id) ?? NOBODY, 6);
	const market = await bestOfMarket(db, theirs, MARKET_SHOWN);
	// Beside their plan, in its language.
	const said = study.data?.study?.language ?? language;
	return {
		hasApify: Boolean(key),
		sharedKey: Boolean(key) && keyOwner !== userId,
		own: { posts: studied(mine.posts, study.data?.study, said), readAt: latest(mine.used), accounts: services + readable, free, needApify: byApify.length - readable, usd: key ? byApify.reduce((n, a) => n + apifyCost(a.platform ?? "", apifyRecent(a.platform ?? "")), 0) : 0 },
		market: { posts: studied(market.posts, study.data?.study, said), readAt: latest(market.used), accounts: key ? work.accounts : 0, search: Boolean(key) && work.search, needApify: key ? 0 : work.accounts, usd: key ? work.usd : 0 },
	};
}

/** The posts that did best in these industries, for Claude to learn from. Of two industries the strong ones of both come first, and those of each in turn. */
export async function marketPosts(db: SupabaseClient, userId: string, wheres: readonly Where[]): Promise<RankedPost[]> {
	const each = await Promise.all(wheres.map(async (where) => (await bestOfMarket(db, await marketAccounts(db, userId, where), MARKET_LEARNED)).posts));
	const [strong, others] = [true, false].map((is) => inTurn(each.map((posts) => posts.filter((p) => isStrong(p) === is)), (p) => p.url || `${p.accountId} ${p.text}`));
	return [...strong, ...others.slice(0, Math.max(0, MARKET_LEAST - strong.length))].slice(0, MARKET_LEARNED);
}

/** The newest posts of these industries, well watched or not. */
export async function marketSample(db: SupabaseClient, userId: string, wheres: readonly Where[], max: number): Promise<RankedPost[]> {
	const each = await Promise.all(
		wheres.map(async (where) => {
			const accounts = await marketAccounts(db, userId, where);
			return samplePosts(await readMarket(db, accounts), named(accounts), max);
		}),
	);
	return inTurn(each, (p) => p.url || `${p.accountId} ${p.text}`).slice(0, max);
}

/** Pure: the best videos of a market to know the build of: strong ones, on a platform that can be listened to. */
export const videosIn = (posts: readonly RankedPost[]): RankedPost[] => posts.filter((p) => isStrong(p) && p.views !== null && p.url !== "" && apifyHears(p.platform));

export interface MarketWork {
	/** It was not searched this week. */
	search: boolean;
	/** Accounts to read. */
	accounts: number;
	/** About the most US dollars of Apify credit it all costs. */
	usd: number;
}
/** About the most US dollars of Apify credit it costs to search so many markets, read the accounts that are due and listen to the best videos. */
export const searchedCost = (markets: number): number => apifySearchCost(markets > 1 ? PHRASES.each * markets : PHRASES.alone) + apifyMostCost(MARKET_POSTS) * MARKET_ACCOUNTS * markets + apifyWordsCost(LISTENED);
/** What there is to do now, with an Apify key, in these markets: search, then read accounts, then listen to the best videos. `searchable`: whether Claude can be asked. */
export async function marketWork(db: SupabaseClient, userId: string, markets: readonly Where[], searchable: boolean): Promise<MarketWork> {
	const wheres = markets.filter((w) => w.industry);
	const search = searchable && (await Promise.all(wheres.map(({ industry, area }) => searchIsDue(db, industry, area)))).includes(true);
	const due = inTurn(await Promise.all(wheres.map((where) => dueInMarket(db, userId, where))), (a) => a.id);
	// What a search finds is read right after it.
	const read = due.reduce((n, a) => n + apifyCost(a.platform, MARKET_POSTS), searchable && due.length ? apifyWordsCost(LISTENED) : 0);
	return { search, accounts: due.length, usd: search ? searchedCost(wheres.length) : read };
}

/** What Claude is told for a plan of the person's own: their newest posts, and the ones that did best in their industry. */
export async function postsToLearnFrom(db: SupabaseClient, userId: string): Promise<{ ownPosts: OwnProfile[]; marketPosts: RankedPost[] }> {
	const [accounts, rows, market] = await Promise.all([ownAccounts(db, userId), ownRows(db, userId), marketPosts(db, userId, [await ownWhere(db, userId)])]);
	return { ownPosts: recentPosts(rows, accounts.map((a) => ({ id: a.id, platform: a.platform ?? "", url: a.profile_url ?? "" }))), marketPosts: market };
}

/** The newest posts of a business's own public accounts, by Apify, as rows to rank. An account's id is `platform:handle`. `gone`: the ids of those whose network says there is no such profile. */
export async function readPublicPosts(db: SupabaseClient, userId: string, accounts: readonly TypedAccount[]): Promise<{ rows: PostRow[]; failed: string[]; gone: string[] }> {
	const rows: PostRow[] = [];
	const missing: string[] = [];
	const readable = accounts.filter((a) => apifyReads(a.platform)).map((a) => ({ id: `${a.platform}:${a.handle}`, platform: a.platform, url: a.profileUrl, label: a.handle }));
	const failed = await ownByApify(db, userId, readable, {
		limit: apifyRecent,
		save: async (a, posts) => {
			rows.push(...posts.map((p) => ({ ...toRow(p), account_id: a.id, via: "apify" })));
		},
		none: async (a, gone) => {
			if (gone) missing.push(a.id);
		},
	});
	return { rows, failed, gone: missing };
}

interface Readable {
	platform: string;
	url: string;
	label: string;
}
interface Reading<A> {
	/** The posts of each profile. */
	limit: (platform: string) => number;
	/** Keeps a profile's posts. */
	save: (account: A, posts: AccountPost[]) => Promise<void>;
	/** Told of a profile the run had nothing for, and whether its network says there is no such profile. */
	none?: (account: A, gone: boolean) => Promise<void>;
}

const apifyKey = async (db: SupabaseClient, userId: string): Promise<string | undefined> => (await getProviderSecrets(db, userId, "apify"))?.apiKey;

/** Reads profiles on the person's Apify key, or one shared with them. Answers the names of those nothing was kept of. */
async function byApify<A extends Readable>(db: SupabaseClient, userId: string, accounts: readonly A[], reading: Reading<A>): Promise<string[]> {
	const key = accounts.length ? await apifyKey(db, userId) : undefined;
	return key ? readWith(key, accounts, reading, (platform) => recordSharedKeyUse(db, userId, "apify", "post_numbers", platform)) : [];
}

/** The same for a business's own profiles: without a key the site may pay, the first time (lib/site-ai/apify.ts). */
async function ownByApify<A extends Readable>(db: SupabaseClient, userId: string, accounts: readonly A[], reading: Reading<A>): Promise<string[]> {
	if (!accounts.length || (await apifyKey(db, userId))) return byApify(db, userId, accounts, reading);
	const some = accounts.slice(0, FIRST_PROFILES);
	const first = await startFirstReading(db, userId, some.map((a) => a.platform));
	if (!first) return [];
	let posts = 0;
	const save = (account: A, read: AccountPost[]) => {
		posts += read.length;
		return reading.save(account, read);
	};
	try {
		return [...(await readWith(first.key, some, { ...reading, limit: first.posts, save })), ...accounts.slice(some.length).map((a) => a.label)];
	} finally {
		await first.done(posts);
	}
}

/** One Apify run for each platform. */
async function readWith<A extends Readable>(key: string, accounts: readonly A[], { limit, save, none }: Reading<A>, onRun?: (platform: string) => Promise<void>): Promise<string[]> {
	const failed: string[] = [];
	const read = async (platform: string) => {
		const mine = accounts.filter((a) => a.platform === platform).map((account) => ({ account, handle: handleOf(account.url) }));
		try {
			const found = await readApifyPosts(key, platform, mine.map((m) => ({ handle: m.handle, url: m.account.url })), limit(platform));
			await onRun?.(platform);
			const gone = new Set(found.gone.map((owner) => handleOf(owner, platform)));
			for (const { account, handle } of mine) {
				const posts = found.posts.filter((i) => handleOf(i.owner, platform) === handle).map((i) => i.post);
				if (posts.length) await save(account, posts);
				else {
					failed.push(account.label);
					// A run that was cut short may not have come to it.
					if (found.whole || gone.has(handle)) await none?.(account, gone.has(handle));
				}
			}
		} catch (err) {
			console.warn("[business] posts not read:", err instanceof Error ? err.message : err);
			failed.push(...mine.map((m) => m.account.label));
		}
	};
	await twoAtATime([...new Set(accounts.map((a) => a.platform))], read);
	return failed;
}

/** The handle in an address, or a handle itself, as one spelling. */
export function handleOf(text: string, platform?: string): string {
	const got = readTypedAccount(text, platform);
	return got.ok ? got.handle.toLowerCase() : "";
}

/** Reads the newest posts of the person's accounts. Answers the names of those that could not be read. */
export async function readOwnPosts(db: SupabaseClient, userId: string): Promise<string[]> {
	const accounts = await ownAccounts(db, userId);
	const ctx = postingContext(db, userId);
	const save = async (row: OwnAccount, via: string, posts: AccountPost[]) => {
		if (posts.length === 0) return;
		const unique = [...new Map(posts.map((p) => [p.postId, p])).values()];
		rowsOf(await db.from(OWN).upsert(unique.map((p) => ({ ...toRow(p), user_id: userId, platform: row.platform, account_id: row.id, via })), { onConflict: "user_id,platform,post_id" }));
	};
	const label = (row: OwnAccount) => row.display_name ?? row.platform ?? "";
	const failed: string[] = [];
	await Promise.all([
		...accounts
			.filter((a) => readerOf(a) === "service")
			.map(async (row) => {
				const service = knownPublisher(row.publisher);
				try {
					await save(row, service?.id ?? "", (await service?.posts?.(toPostingAccount(row), SERVICE_POSTS, ctx)) ?? []);
				} catch (err) {
					console.warn("[business] posts not read:", err instanceof Error ? err.message : err);
					failed.push(label(row));
				}
			}),
		ownByApify(db, userId, accounts.filter((a) => readerOf(a) === "apify").map((row) => ({ row, platform: row.platform ?? "", url: row.profile_url ?? "", label: label(row) })), { limit: apifyRecent, save: (a, posts) => save(a.row, "apify", posts) }).then((f) => failed.push(...f)),
	]);
	return failed;
}

/** Whether an industry and area were not searched for their best posts this week. */
async function searchIsDue(db: SupabaseClient, industry: string, area: string): Promise<boolean> {
	const last = await finishedAt(db, "industry_post_searches", industry, area);
	return !last || Date.parse(last) < Date.now() - MARKET_FRESH;
}

/** Which of an industry's accounts: on one network, or only those the site's owner named. */
export interface Only {
	platform?: string;
	picked?: true;
}
/** Those of the industry's accounts to read next. */
export async function dueInMarket(db: SupabaseClient, userId: string, where: Where, only: Only = {}): Promise<Array<{ id: string; platform: string; url: string; label: string }>> {
	const accounts = (await marketAccounts(db, userId, where)).filter((a) => (!only.platform || a.platform === only.platform) && (!only.picked || a.picked));
	return readNext(accounts).map((a) => ({ id: a.id, platform: a.platform, url: a.profileUrl, label: a.name }));
}

/** Accounts Apify was asked for: they wait MARKET_FRESH for the next time. `posts`: the newest of the one account, where some came of it. */
export async function markRead(db: SupabaseClient, ids: readonly string[], posts: readonly AccountPost[] = []): Promise<void> {
	const newest = posts.map((p) => p.postedAt ?? "").sort().at(-1);
	const usual = usualOf(posts);
	if (ids.length) rowsOf(await db.from("industry_accounts").update({ posts_read_at: new Date().toISOString(), ...(newest ? { last_post_on: newest.slice(0, 10) } : {}), ...(usual === null ? {} : { usual_views: usual }) }).in("id", [...ids]));
}

/** Adds posts to those of an industry's account, for everyone in the industry. */
export async function addMarketPosts(db: SupabaseClient, accountId: string, posts: readonly AccountPost[]): Promise<void> {
	const unique = [...new Map(posts.map((p) => [p.postId, p])).values()];
	rowsOf(await db.from(MARKET).upsert(unique.map((p) => ({ ...toRow(p), account_id: accountId, via: "apify" })), { onConflict: "account_id,post_id" }));
}
/** The newest posts of an industry's account, as they were read. */
export async function keepMarketPosts(db: SupabaseClient, accountId: string, posts: readonly AccountPost[]): Promise<void> {
	await addMarketPosts(db, accountId, posts);
	await markRead(db, [accountId], posts);
}

/** Reads the newest public posts of the accounts that are due in the person's industry, or in these. When Apify itself fails, none counts as read; nor does one that a run was stopped before or at the start of. */
export async function readMarketPosts(db: SupabaseClient, userId: string, wheres?: readonly Where[], only?: Only): Promise<string[]> {
	const due = await Promise.all((wheres ?? [await ownWhere(db, userId)]).map((where) => dueInMarket(db, userId, where, only)));
	return byApify(db, userId, inTurn(due, (a) => a.id), { limit: () => MARKET_POSTS, save: (a, posts) => keepMarketPosts(db, a.id, posts), none: (a) => markRead(db, [a.id]) });
}

/** Keeps what Claude saw of the person's own posts on the web, in place of what it saw before. */
export async function keepWebPosts(db: SupabaseClient, userId: string, posts: readonly WebPost[]): Promise<void> {
	const accounts = rowsOf<{ id: string; platform: string | null; profile_url: string | null }>(await db.from("user_social_connections").select("id, platform, profile_url").eq("user_id", userId).limit(50));
	const rows = posts.flatMap(({ subject, ...post }) => {
		const account = accounts.find((a) => a.profile_url && subjectOf(a.profile_url) === subject);
		return account ? [{ ...post, user_id: userId, account_id: account.id, platform: account.platform ?? "" }] : [];
	});
	rowsOf(await db.from(OWN).delete().eq("user_id", userId).eq("via", WEB));
	if (rows.length) rowsOf(await db.from(OWN).upsert(rows, { onConflict: "user_id,platform,post_id" }));
}
