/**
 * What does well: the person's own posts, and public posts of the accounts in their industry, each
 * with its numbers. Read only when they press a button. Their own come from the service each account
 * is connected through (`Publisher.posts`), and by Apify, on their own key or one shared
 * with them, for an account nothing reads. The industry's come by Apify and are kept for everyone in it, without who asked. An account
 * with no numbers from any of these shows what Claude saw of it on web pages (answers.ts), found while
 * it answered another question. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { apifyCost, apifyReads, apifyRecent, readApifyPosts } from "@/integrations/apify";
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
import { reactions } from "./plan-week";
import { mainArea } from "./profile";
import { readProfile } from "./store";

const OWN = "own_posts";
const MARKET = "industry_posts";
const DAY = 86_400_000;
/** Posts read of an account by the service it is connected through, of one of the industry's, and of each in a weekly reading (plan-readings.ts). Apify reads apifyRecent() of the person's own. */
const SERVICE_POSTS = 30;
const MARKET_POSTS = 10;
export const WEEKLY_POSTS = 16;
const OWN_ACCOUNTS = 10;
const MARKET_ACCOUNTS = 8;
/** Posts of the industry that are shown, and those Claude is given to learn from: the strong ones, and others only while there are fewer than MARKET_LEAST. */
export const MARKET_SHOWN = 8;
export const MARKET_LEARNED = 30;
const MARKET_LEAST = 12;
/** An industry's account is not paid for again within this: under a week, so a reading on the same day of each week finds it due. */
const MARKET_FRESH = 6 * DAY;
/** Older posts say little about what works now. */
const COUNTED = 180 * DAY;
/** Under this many posts there is no usual to compare with. */
const ENOUGH = 4;
/** A post did well by more than chance with this many views, or likes, comments and shares where its views are not known, and this many times the usual. */
const STRONG = { views: 1000, reactions: 50, times: 2 };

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

/** Pure: whether a post did well by more than chance. A few hundred views can be nine times the usual of a small account. */
export const isStrong = (p: Pick<RankedPost, "views" | "likes" | "comments" | "shares" | "times">): boolean => (p.times ?? 0) >= STRONG.times && (p.views === null ? (reactions(p) ?? 0) >= STRONG.reactions : p.views >= STRONG.views);

const toRanked = (p: PostRow, about: (accountId: string) => { name: string; platform: string }, times: number | null): RankedPost => {
	const { name, platform } = about(p.account_id);
	return { accountId: p.account_id, account: name, platform, url: p.url, text: p.text, postedAt: p.posted_at, views: p.views, likes: p.likes, comments: p.comments, shares: p.shares, times, sourceUrl: times === null ? (p.source_url ?? "") : "" };
};

/**
 * Pure: the posts that did best, each against what its own account usually gets, since a view on one
 * platform is not a view on another. The strong ones come first; among them, and then among the others,
 * each account's best comes before any account's second: one account with a few lucky posts does not fill the list.
 */
export function rankPosts(rows: readonly PostRow[], about: (accountId: string) => { name: string; platform: string }, max: number, now = Date.now()): RankedPost[] {
	const ranked = [...new Set(rows.map((r) => r.account_id))].flatMap((id) =>
		against(rows.filter((r) => r.account_id === id), now)
			.filter((s) => s.size > s.usual)
			.sort((a, b) => b.size - a.size)
			.map(({ row, times }, turn) => {
				const post = toRanked(row, about, times);
				return { post, times, turn, strong: isStrong(post) };
			}),
	);
	return ranked
		.sort((a, b) => Number(b.strong) - Number(a.strong) || a.turn - b.turn || b.times - a.times)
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
	const size = (r: PostRow) => r.views ?? reactions(r) ?? 0;
	const seen = web.sort((a, b) => size(b) - size(a)).map((p) => toRanked(p, about, null));
	return { posts: [...rankPosts(real, about, max, now), ...seen].slice(0, max), used: [...real, ...web] };
}

/** Pure: lists as one, the first of each, then the second of each; what is in more than one is there once. */
export function inTurn<T>(lists: readonly (readonly T[])[], key: (item: T) => string): T[] {
	const longest = Math.max(0, ...lists.map((l) => l.length));
	return [...new Map(Array.from({ length: longest }, (_, n) => lists.flatMap((l) => l.slice(n, n + 1))).flat().map((item) => [key(item), item])).values()];
}

/** Pure: of the industry's posts Claude learned from, those to show, in their order: the ones an idea rests on (`used`, addresses), then the best of the others. `off`: those that teach nothing. */
export function shownPosts(posts: readonly RankedPost[], used: readonly string[], off: readonly string[] = []): RankedPost[] {
	const left = posts.filter((p) => !off.includes(p.url));
	const rests = (p: RankedPost) => p.url !== "" && used.includes(p.url);
	const shown = new Set([...left.filter(rests), ...left.filter((p) => !rests(p))].slice(0, MARKET_SHOWN));
	return left.filter((p) => shown.has(p));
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
function latest(rows: readonly PostRow[]): string | null {
	return rows.reduce<string | null>((at, r) => (!at || r.read_at > at ? r.read_at : at), null);
}

const NOBODY = { name: "", platform: "" };
const ownRows = async (db: SupabaseClient, userId: string): Promise<PostRow[]> => rowsOf<PostRow>(await db.from(OWN).select("*").eq("user_id", userId).order("posted_at", { ascending: false }).limit(500));
async function bestOfMarket(db: SupabaseClient, accounts: readonly MarketAccount[], max: number) {
	const about = new Map(accounts.map((a) => [a.id, { name: a.name, platform: a.platform }]));
	return bestPosts(await readMarket(db, accounts), (id) => about.get(id) ?? NOBODY, max);
}

export async function postNumbers(db: SupabaseClient, userId: string): Promise<PostNumbers> {
	const [accounts, rows, theirs, key, keyOwner] = await Promise.all([ownAccounts(db, userId), ownRows(db, userId), marketAccounts(db, userId), getProviderSecrets(db, userId, "apify"), keyOwnerFor(db, userId, "apify")]);
	const about = new Map(accounts.map((a) => [a.id, { name: a.display_name ?? a.platform ?? "", platform: a.platform ?? "" }]));
	const byApify = accounts.filter((a) => readerOf(a) === "apify");
	const due = readNext(theirs);
	const mine = bestPosts(rows, (id) => about.get(id) ?? NOBODY, 6);
	const market = await bestOfMarket(db, theirs, MARKET_SHOWN);
	return {
		hasApify: Boolean(key),
		sharedKey: Boolean(key) && keyOwner !== userId,
		own: { posts: mine.posts, readAt: latest(mine.used), accounts: accounts.filter((a) => readerOf(a) === "service").length + (key ? byApify.length : 0), needApify: key ? 0 : byApify.length, usd: key ? byApify.reduce((n, a) => n + apifyCost(a.platform ?? "", apifyRecent(a.platform ?? "")), 0) : 0 },
		market: { posts: market.posts, readAt: latest(market.used), accounts: key ? due.length : 0, needApify: key ? 0 : due.length, usd: key ? due.reduce((n, a) => n + apifyCost(a.platform, MARKET_POSTS), 0) : 0 },
	};
}

/** The posts that did best in these industries, for Claude to learn from. Of two industries the strong ones of both come first, and those of each in turn. */
export async function marketPosts(db: SupabaseClient, userId: string, wheres: readonly Where[]): Promise<RankedPost[]> {
	const each = await Promise.all(wheres.map(async (where) => (await bestOfMarket(db, await marketAccounts(db, userId, where), MARKET_LEARNED)).posts));
	const [strong, others] = [true, false].map((is) => inTurn(each.map((posts) => posts.filter((p) => isStrong(p) === is)), (p) => p.url || `${p.accountId} ${p.text}`));
	return [...strong, ...others.slice(0, Math.max(0, MARKET_LEAST - strong.length))].slice(0, MARKET_LEARNED);
}

/** What Claude is told for a plan of the person's own: their newest posts, and the ones that did best in their industry. */
export async function postsToLearnFrom(db: SupabaseClient, userId: string): Promise<{ ownPosts: OwnProfile[]; marketPosts: RankedPost[] }> {
	const [accounts, rows, market] = await Promise.all([ownAccounts(db, userId), ownRows(db, userId), marketPosts(db, userId, [await ownWhere(db, userId)])]);
	return { ownPosts: recentPosts(rows, accounts.map((a) => ({ id: a.id, platform: a.platform ?? "", url: a.profile_url ?? "" }))), marketPosts: market };
}

/** The newest posts of public accounts, by Apify on this person's key, as rows to rank. An account's id is `platform:handle`. `gone`: the ids of those whose network says there is no such profile. */
export async function readPublicPosts(db: SupabaseClient, userId: string, accounts: readonly TypedAccount[]): Promise<{ rows: PostRow[]; failed: string[]; gone: string[] }> {
	const rows: PostRow[] = [];
	const missing: string[] = [];
	const readable = accounts.filter((a) => apifyReads(a.platform)).map((a) => ({ id: `${a.platform}:${a.handle}`, platform: a.platform, url: a.profileUrl, label: a.handle }));
	const failed = await byApify(db, userId, readable, {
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

interface Reading<A> {
	/** The posts of each profile. */
	limit: (platform: string) => number;
	/** Keeps a profile's posts. */
	save: (account: A, posts: AccountPost[]) => Promise<void>;
	/** Told of a profile the run had nothing for, and whether its network says there is no such profile. */
	none?: (account: A, gone: boolean) => Promise<void>;
}

/** One Apify run for each platform, two at a time: a free Apify plan has memory for no more. Answers the names of the profiles nothing was kept of. */
async function byApify<A extends { platform: string; url: string; label: string }>(db: SupabaseClient, userId: string, accounts: readonly A[], { limit, save, none }: Reading<A>): Promise<string[]> {
	if (accounts.length === 0) return [];
	const key = (await getProviderSecrets(db, userId, "apify"))?.apiKey;
	if (!key) return [];
	const failed: string[] = [];
	const read = async (platform: string) => {
		const mine = accounts.filter((a) => a.platform === platform).map((account) => ({ account, handle: handleOf(account.url) }));
		try {
			const found = await readApifyPosts(key, platform, mine.map((m) => ({ handle: m.handle, url: m.account.url })), limit(platform));
			await recordSharedKeyUse(db, userId, "apify", "post_numbers", platform);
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
	const platforms = [...new Set(accounts.map((a) => a.platform))];
	const lane = async () => {
		for (let next = platforms.shift(); next; next = platforms.shift()) await read(next);
	};
	await Promise.all([lane(), lane()]);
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
		byApify(db, userId, accounts.filter((a) => readerOf(a) === "apify").map((row) => ({ row, platform: row.platform ?? "", url: row.profile_url ?? "", label: label(row) })), { limit: apifyRecent, save: (a, posts) => save(a.row, "apify", posts) }).then((f) => failed.push(...f)),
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

/** Reads the newest public posts of the accounts that are due in the person's industry, or in these. When Apify itself fails, none counts as read; nor does one that a run was stopped before or at the start of. */
export async function readMarketPosts(db: SupabaseClient, userId: string, wheres?: readonly Where[]): Promise<string[]> {
	const due = wheres ? await Promise.all(wheres.map((where) => dueInMarket(db, userId, where))) : [await dueInMarket(db, userId)];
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
