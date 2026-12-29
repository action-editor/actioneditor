/**
 * What does well: the person's own posts, and public posts of the accounts in their industry, each
 * with its numbers. Read only when they press a button. Their own come from the service each account
 * is connected through (`Publisher.posts`), and by Apify, on their own key or one shared
 * with them, for an account nothing reads. The industry's come by Apify and are kept for everyone in it, without who asked. An account
 * with no numbers from any of these shows what Claude saw of it on web pages (answers.ts), found while
 * it answered another question. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { apifyCost, apifyReads, readApifyPosts } from "@/integrations/apify";
import { getProviderSecrets } from "@/lib/credentials/provider-credentials";
import { keyOwnerFor, recordSharedKeyUse } from "@/lib/keys/shares";
import { POSTING_ACCOUNT_COLUMNS, type PostingAccountRow, toPostingAccount } from "@/lib/posting/accounts";
import { postingContext } from "@/lib/posting/connections";
import { knownPublisher } from "@/lib/posting/publishers";
import type { AccountPost } from "@/lib/posting/types";
import { readTypedAccount, type TypedAccount } from "@/lib/social/typed-accounts";
import { subjectOf, WEB, type WebPost } from "./answers";
import { industryAccounts } from "./lookup";
import type { PostNumbers, RankedPost } from "./plan";
import { mainArea } from "./profile";
import { readProfile } from "./store";

const OWN = "own_posts";
const MARKET = "industry_posts";
const DAY = 86_400_000;
/** Posts read of each account. */
export const OWN_POSTS = 16;
const MARKET_POSTS = 10;
const OWN_ACCOUNTS = 10;
const MARKET_ACCOUNTS = 8;
/** An industry's account is not paid for again within this: under a week, so a reading on the same day of each week finds it due. */
const MARKET_FRESH = 6 * DAY;
/** Older posts say little about what works now. */
const COUNTED = 180 * DAY;
/** Under this many posts there is no usual to compare with. */
const ENOUGH = 4;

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
}
interface MarketAccount {
	id: string;
	platform: string;
	handle: string;
	profileUrl: string;
	name: string;
	lastPostOn: string;
	/** When it was found, and when Apify was last asked for its posts; "" for never. */
	foundAt: string;
	readAt: string;
	/** In the person's own area, not one beside it. */
	home: boolean;
}
type OwnAccount = PostingAccountRow & { profile_url: string | null };

function rowsOf<T>({ data, error }: { data: unknown; error: { message: string } | null }): T[] {
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}

const median = (sorted: number[]): number => (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2;

/**
 * Pure: the posts that did best, each against what its own account usually gets, since a view on one
 * platform is not a view on another. By views where the account's posts have them, else by likes,
 * comments and shares together. Each account's best comes first, then each one's second: one account
 * with a few lucky posts does not fill the list.
 */
export function rankPosts(rows: readonly PostRow[], about: (accountId: string) => { name: string; platform: string }, max: number, now = Date.now()): RankedPost[] {
	const ranked: Array<{ post: RankedPost; times: number; turn: number }> = [];
	for (const id of new Set(rows.map((r) => r.account_id))) {
		const posts = rows.filter((r) => r.account_id === id && r.posted_at && now - Date.parse(r.posted_at) < COUNTED);
		const byViews = posts.filter((p) => p.views !== null).length >= ENOUGH;
		const of = (p: PostRow): number | null => (byViews ? p.views : p.likes === null && p.comments === null && p.shares === null ? null : (p.likes ?? 0) + (p.comments ?? 0) + (p.shares ?? 0));
		const scored = posts.flatMap((p) => {
			const n = of(p);
			return n === null ? [] : [{ p, n }];
		});
		if (scored.length < ENOUGH) continue;
		const usual = Math.max(1, median(scored.map((s) => s.n).sort((a, b) => a - b)));
		const above = scored.filter((s) => s.n > usual).sort((a, b) => b.n - a.n);
		above.forEach(({ p, n }, turn) => {
			const times = Math.round((n / usual) * 10) / 10;
			ranked.push({ post: { accountId: id, account: about(id).name, platform: about(id).platform, url: p.url, text: p.text, postedAt: p.posted_at, views: p.views, likes: p.likes, comments: p.comments, shares: p.shares, times, sourceUrl: "" }, times, turn });
		});
	}
	return ranked
		.sort((a, b) => a.turn - b.turn || b.times - a.times)
		.slice(0, max)
		.map((r) => r.post);
}

const counted = (r: PostRow): boolean => [r.views, r.likes, r.comments, r.shares].some((n) => n !== null);

/**
 * Pure: the posts to show. What Claude saw on the web counts only for an account no service gave a
 * number of, comes after the others, and is not compared with a usual: a page names the posts that
 * did well, not the rest.
 */
export function bestPosts(rows: readonly PostRow[], about: (accountId: string) => { name: string; platform: string }, max: number, now = Date.now()): { posts: RankedPost[]; used: PostRow[] } {
	const real = rows.filter((r) => r.via !== WEB);
	const known = new Set(real.filter(counted).map((r) => r.account_id));
	const web = rows.filter((r) => r.via === WEB && !known.has(r.account_id) && (!r.posted_at || now - Date.parse(r.posted_at) < COUNTED));
	const size = (r: PostRow) => r.views ?? (r.likes ?? 0) + (r.comments ?? 0) + (r.shares ?? 0);
	const seen = web
		.sort((a, b) => size(b) - size(a))
		.map((p) => ({ accountId: p.account_id, account: about(p.account_id).name, platform: about(p.account_id).platform, url: p.url, text: p.text, postedAt: p.posted_at, views: p.views, likes: p.likes, comments: p.comments, shares: p.shares, times: null, sourceUrl: p.source_url ?? "" }));
	return { posts: [...rankPosts(real, about, max, now), ...seen].slice(0, max), used: [...real, ...web] };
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
async function ownWhere(db: SupabaseClient, userId: string): Promise<Where> {
	const profile = await readProfile(db, userId);
	return { industry: profile.industries[0] ?? "", area: mainArea(profile) };
}

/** The industry's accounts that still post: the ones they were told to watch first, then by newest post. */
async function marketAccounts(db: SupabaseClient, userId: string, where?: Where): Promise<MarketAccount[]> {
	const { industry, area } = where ?? (await ownWhere(db, userId));
	if (!industry) return [];
	const [{ accounts }, watch] = await Promise.all([industryAccounts(db, industry, area), db.from("content_watch").select("account_id").eq("user_id", userId)]);
	const watched = new Set(rowsOf<{ account_id: string }>(watch).map((w) => w.account_id));
	const posting = accounts.filter((a) => !goneQuiet(a.lastPostOn));
	if (!posting.length) return [];
	const times = new Map(rowsOf<{ id: string; areas: string[] | null; found_at: string; posts_read_at: string | null }>(await db.from("industry_accounts").select("id, areas, found_at, posts_read_at").in("id", posting.map((a) => a.id))).map((r) => [r.id, r]));
	return posting
		.map((a) => ({ ...a, foundAt: times.get(a.id)?.found_at ?? "", readAt: times.get(a.id)?.posts_read_at ?? "", home: times.get(a.id)?.areas?.includes(area) ?? false }))
		.sort((a, b) => Number(watched.has(b.id)) - Number(watched.has(a.id)) || b.lastPostOn.localeCompare(a.lastPostOn));
}
/**
 * Pure: those to read with Apify next. The ones never read come first, those of the person's own
 * area before those near it and the last found before the others, then the ones read before MARKET_FRESH, in
 * the order given. One read since waits, also when nothing came of it.
 */
export function readNext<A extends { platform: string; foundAt: string; readAt: string; home: boolean }>(accounts: readonly A[], now = Date.now()): A[] {
	const due = accounts.filter((a) => apifyReads(a.platform) && !(a.readAt && now - Date.parse(a.readAt) < MARKET_FRESH));
	const fresh = due.filter((a) => !a.readAt).sort((a, b) => Number(b.home) - Number(a.home) || b.foundAt.localeCompare(a.foundAt));
	return [...fresh, ...due.filter((a) => a.readAt)].slice(0, MARKET_ACCOUNTS);
}

const readMarket = async (db: SupabaseClient, accounts: readonly MarketAccount[]): Promise<PostRow[]> => (accounts.length ? rowsOf<PostRow>(await db.from(MARKET).select("*").in("account_id", accounts.slice(0, 60).map((a) => a.id)).order("read_at", { ascending: false }).limit(1000)) : []);
const latest = (rows: readonly PostRow[]): string | null => rows.reduce<string | null>((at, r) => (!at || r.read_at > at ? r.read_at : at), null);

export async function postNumbers(db: SupabaseClient, userId: string): Promise<PostNumbers> {
	const [accounts, own, theirs, key, keyOwner] = await Promise.all([
		ownAccounts(db, userId),
		db.from(OWN).select("*").eq("user_id", userId).order("posted_at", { ascending: false }).limit(500),
		marketAccounts(db, userId),
		getProviderSecrets(db, userId, "apify"),
		keyOwnerFor(db, userId, "apify"),
	]);
	const ownRows = rowsOf<PostRow>(own);
	const marketRows = await readMarket(db, theirs);
	const nameOf = new Map(accounts.map((a) => [a.id, { name: a.display_name ?? a.platform ?? "", platform: a.platform ?? "" }]));
	const marketName = new Map(theirs.map((a) => [a.id, { name: a.name, platform: a.platform }]));
	const none = { name: "", platform: "" };
	const byApify = accounts.filter((a) => readerOf(a) === "apify");
	const due = readNext(theirs);
	const mine = bestPosts(ownRows, (id) => nameOf.get(id) ?? none, 6);
	const market = bestPosts(marketRows, (id) => marketName.get(id) ?? none, MARKET_ACCOUNTS);
	return {
		hasApify: Boolean(key),
		sharedKey: Boolean(key) && keyOwner !== userId,
		own: { posts: mine.posts, readAt: latest(mine.used), accounts: accounts.filter((a) => readerOf(a) === "service").length + (key ? byApify.length : 0), needApify: key ? 0 : byApify.length, usd: key ? byApify.reduce((n, a) => n + apifyCost(a.platform ?? "", OWN_POSTS), 0) : 0 },
		market: { posts: market.posts, readAt: latest(market.used), accounts: key ? due.length : 0, needApify: key ? 0 : due.length, usd: key ? due.reduce((n, a) => n + apifyCost(a.platform, MARKET_POSTS), 0) : 0 },
	};
}

/** The industry's posts that did best. */
export async function marketPosts(db: SupabaseClient, userId: string, where: Where): Promise<RankedPost[]> {
	const accounts = await marketAccounts(db, userId, where);
	const name = new Map(accounts.map((a) => [a.id, { name: a.name, platform: a.platform }]));
	return bestPosts(await readMarket(db, accounts), (id) => name.get(id) ?? { name: "", platform: "" }, MARKET_ACCOUNTS).posts;
}

/** The newest posts of public accounts, by Apify on this person's key, as rows to rank. An account's id is `platform:handle`. */
export async function readPublicPosts(db: SupabaseClient, userId: string, accounts: readonly TypedAccount[]): Promise<{ rows: PostRow[]; failed: string[] }> {
	const rows: PostRow[] = [];
	const readable = accounts.filter((a) => apifyReads(a.platform)).map((a) => ({ id: `${a.platform}:${a.handle}`, platform: a.platform, url: a.profileUrl, label: a.handle }));
	const failed = await byApify(db, userId, readable, OWN_POSTS, async (a, posts) => {
		rows.push(...posts.map((p) => ({ ...toRow(p), account_id: a.id, via: "apify" })));
	});
	return { rows, failed };
}

/** One Apify run for each platform, two at a time: a free Apify plan has memory for no more. `save` keeps a profile's posts; `none` is told of one the run had nothing for. */
async function byApify<A extends { platform: string; url: string; label: string }>(db: SupabaseClient, userId: string, accounts: readonly A[], limit: number, save: (account: A, posts: AccountPost[]) => Promise<void>, none?: (account: A) => Promise<void>): Promise<string[]> {
	if (accounts.length === 0) return [];
	const key = (await getProviderSecrets(db, userId, "apify"))?.apiKey;
	if (!key) return [];
	const failed: string[] = [];
	const read = async (platform: string) => {
		const mine = accounts.filter((a) => a.platform === platform).map((account) => ({ account, handle: handleOf(account.url) }));
		try {
			const items = await readApifyPosts(key, platform, mine.map((m) => ({ handle: m.handle, url: m.account.url })), limit);
			await recordSharedKeyUse(db, userId, "apify", "post_numbers", platform);
			for (const { account, handle } of mine) {
				const posts = items.filter((i) => handleOf(i.owner, platform) === handle).map((i) => i.post);
				if (posts.length) await save(account, posts);
				else {
					failed.push(account.label);
					await none?.(account);
				}
			}
		} catch (err) {
			console.warn("[business] posts not read:", err instanceof Error ? err.message : err);
			failed.push(...mine.map((m) => m.account.label));
		}
	};
	const platforms = [...new Set(accounts.map((a) => a.platform))];
	for (let i = 0; i < platforms.length; i += 2) await Promise.all(platforms.slice(i, i + 2).map(read));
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
					await save(row, service?.id ?? "", (await service?.posts?.(toPostingAccount(row), OWN_POSTS, ctx)) ?? []);
				} catch (err) {
					console.warn("[business] posts not read:", err instanceof Error ? err.message : err);
					failed.push(label(row));
				}
			}),
		byApify(db, userId, accounts.filter((a) => readerOf(a) === "apify").map((row) => ({ row, platform: row.platform ?? "", url: row.profile_url ?? "", label: label(row) })), OWN_POSTS, (a, posts) => save(a.row, "apify", posts)).then((f) => failed.push(...f)),
	]);
	return failed;
}

/** Those of the industry's accounts to read next, on one network or on all of them. */
export async function dueInMarket(db: SupabaseClient, userId: string, where?: Where, platform?: string): Promise<Array<{ id: string; platform: string; url: string; label: string }>> {
	const accounts = await marketAccounts(db, userId, where);
	return readNext(platform ? accounts.filter((a) => a.platform === platform) : accounts).map((a) => ({ id: a.id, platform: a.platform, url: a.profileUrl, label: a.name }));
}

/** Accounts Apify was asked for: they wait MARKET_FRESH for the next time. `newest`: the date of the newest post, where one came of it. */
export async function markRead(db: SupabaseClient, ids: readonly string[], newest = ""): Promise<void> {
	if (ids.length) rowsOf(await db.from("industry_accounts").update({ posts_read_at: new Date().toISOString(), ...(newest ? { last_post_on: newest.slice(0, 10) } : {}) }).in("id", [...ids]));
}

/** Keeps posts of an industry's account, for everyone in the industry. */
export async function keepMarketPosts(db: SupabaseClient, accountId: string, posts: readonly AccountPost[]): Promise<void> {
	const unique = [...new Map(posts.map((p) => [p.postId, p])).values()];
	rowsOf(await db.from(MARKET).upsert(unique.map((p) => ({ ...toRow(p), account_id: accountId, via: "apify" })), { onConflict: "account_id,post_id" }));
	await markRead(db, [accountId], unique.map((p) => p.postedAt ?? "").sort().at(-1));
}

/** Reads the newest public posts of the industry's accounts that are due. When Apify itself fails, none counts as read. */
export async function readMarketPosts(db: SupabaseClient, userId: string, where?: Where): Promise<string[]> {
	return byApify(db, userId, await dueInMarket(db, userId, where), MARKET_POSTS, (a, posts) => keepMarketPosts(db, a.id, posts), (a) => markRead(db, [a.id]));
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
