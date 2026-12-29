/** Works out and keeps what a plan's accounts did in a week (plan-week.ts). Server only. */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { TypedAccount } from "@/lib/social/typed-accounts";
import type { RankedPost } from "./plan";
import { addDays, byDay, type PlanWeek, today, totals } from "./plan-week";
import { type PostRow, rankPosts } from "./post-numbers";

const TABLE = "plan_numbers";
const DAY = 86_400_000;
const WEEKS = 12;

/** What a plan's rows of posts call its account. */
export const accountId = (a: Pick<TypedAccount, "platform" | "handle">): string => `${a.platform}:${a.handle}`;

function rowsOf<T>({ data, error }: { data: unknown; error: { message: string } | null }): T[] {
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}

type Read = Omit<PlanWeek, "week" | "readAt">;

/** Pure: what the accounts on one network did in the seven days before `now`, by the newest posts read of each; null when none was read. */
export function weekOf(platform: string, accounts: readonly TypedAccount[], rows: readonly PostRow[], now = Date.now()): Read | null {
	const read = new Map(accounts.filter((a) => a.platform === platform && rows.some((r) => r.account_id === accountId(a))).map((a) => [accountId(a), a.handle]));
	if (!read.size) return null;
	const theirs = rows.filter((r) => read.has(r.account_id));
	const recent = theirs.filter((r) => r.posted_at && now - Date.parse(r.posted_at) < 7 * DAY);
	const about = (id: string) => ({ name: read.get(id) ?? "", platform });
	const isNew = (p: RankedPost) => recent.some((r) => r.account_id === p.accountId && r.url === p.url);
	const [best] = rankPosts(theirs, about, theirs.length, now).filter(isNew).sort((a, b) => (b.times ?? 0) - (a.times ?? 0));
	return { platform, accounts: [...read.values()], ...totals(recent), best: best ?? mostSeen(recent, about) };
}

const size = (r: PostRow): number => r.views ?? (r.likes ?? 0) + (r.comments ?? 0) + (r.shares ?? 0);
function mostSeen(rows: readonly PostRow[], about: (id: string) => { name: string; platform: string }): RankedPost | null {
	const [p] = [...rows].sort((a, b) => size(b) - size(a));
	if (!p || !size(p)) return null;
	const { name, platform } = about(p.account_id);
	return { accountId: p.account_id, account: name, platform, url: p.url, text: p.text, postedAt: p.posted_at, views: p.views, likes: p.likes, comments: p.comments, shares: p.shares, times: null, sourceUrl: "" };
}

/** Keeps what the posts just read say of a week, for each network they are of, in place of what an earlier reading in it said. */
export async function keepWeek(db: SupabaseClient, pageId: string, week: string, accounts: readonly TypedAccount[], rows: readonly PostRow[], now = new Date()): Promise<void> {
	const read = [...new Set(accounts.map((a) => a.platform))].flatMap((platform) => weekOf(platform, accounts, rows, now.getTime()) ?? []);
	if (read.length) rowsOf(await db.from(TABLE).upsert(read.map((r) => ({ page_id: pageId, week, read_at: now.toISOString(), ...r })), { onConflict: "page_id,platform,week" }).select("page_id"));
}

/** A plan's weeks, the newest first, and the networks of each in the order they are read. */
export async function planWeeks(db: SupabaseClient, pageId: string, weeks = WEEKS): Promise<PlanWeek[]> {
	const since = addDays(today().week, -7 * (weeks - 1));
	return rowsOf<Omit<PlanWeek, "readAt"> & { read_at: string }>(
		await db.from(TABLE).select("platform, week, read_at, accounts, posts, views, likes, comments, shares, best").eq("page_id", pageId).not("posts", "is", null).gte("week", since).order("week", { ascending: false }).limit(200),
	)
		.map(({ read_at, ...w }) => ({ ...w, readAt: read_at }))
		.sort((a, b) => b.week.localeCompare(a.week) || byDay(a.platform, b.platform));
}
