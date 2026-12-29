/**
 * The numbers of a plan's accounts, week by week (the table plan_numbers). One network is read each
 * weekday, so the work and what it costs are spread, and each day's email update has something new in it.
 * Browser-safe: the days, the shapes and what they add up to. Kept by plan-week-store.ts, read by
 * plan-readings.ts.
 */
import type { RankedPost } from "./plan";

/** What the update of each weekday is about, counted as Date.getUTCDay() does; the last sums the week up. */
export const WHOLE_WEEK = "week";
export const READ_ON: Readonly<Record<number, string>> = { 1: "facebook", 2: "tiktok", 3: "youtube", 4: "instagram", 5: WHOLE_WEEK };

/** The weekdays there is an update for. */
export const WORKDAYS = Object.keys(READ_ON).map(Number);

/** Networks in the order of the week. */
export const byDay = (a: string, b: string): number => {
	const at = (platform: string) => Object.values(READ_ON).indexOf(platform);
	return at(a) - at(b);
};

export interface Day {
	/** YYYY-MM-DD, as all dates here. */
	date: string;
	weekday: number;
	/** The Monday of its week. */
	week: string;
}

export const addDays = (date: string, days: number): string => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

export function dayOf(date: string): Day {
	const weekday = new Date(date).getUTCDay();
	return { date, weekday, week: addDays(date, -((weekday + 6) % 7)) };
}

/** What day it is in a time zone; one nobody knows is UTC. */
export function today(zone = "UTC", now = new Date()): Day {
	const there = (timeZone: string) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
	try {
		return dayOf(there(zone));
	} catch {
		return dayOf(there("UTC"));
	}
}

/** Of a list, the one whose turn it is: another each day, and on the same weekday another each week. */
export const turnOf = <T>(list: readonly T[], day: Day): T | undefined => list[(Math.floor(Date.parse(day.week) / (7 * 86_400_000)) + day.weekday) % (list.length || 1)];

/** What posts got together; null: the network does not say. */
export interface PostTotals {
	posts: number;
	views: number | null;
	likes: number | null;
	comments: number | null;
	shares: number | null;
}

/** The posts of seven days on one network. */
export interface PlanWeek extends PostTotals {
	platform: string;
	week: string;
	readAt: string;
	/** Whose posts they are, as handles. */
	accounts: string[];
	best: RankedPost | null;
}

const sum = (numbers: readonly (number | null)[]): number | null => numbers.reduce<number | null>((all, n) => (n === null ? all : (all ?? 0) + n), null);

export const totals = (rows: readonly Omit<PostTotals, "posts">[], posts = rows.length): PostTotals => ({
	posts,
	views: sum(rows.map((r) => r.views)),
	likes: sum(rows.map((r) => r.likes)),
	comments: sum(rows.map((r) => r.comments)),
	shares: sum(rows.map((r) => r.shares)),
});

/** Likes, comments and shares together. */
export const reactions = (t: Omit<PostTotals, "posts">): number | null => sum([t.likes, t.comments, t.shares]);

/** In percent, how much more than the week before, by views or, where neither has them, by likes, comments and shares; null without the same accounts in both. */
export function growth(now: readonly PlanWeek[], before: readonly PlanWeek[]): number | null {
	const pairs = now.flatMap((n) => {
		const was = before.find((b) => b.platform === n.platform && [...b.accounts].sort().join() === [...n.accounts].sort().join());
		return was ? [{ n, was }] : [];
	});
	for (const of of [(t: PostTotals) => t.views, reactions]) {
		const both = pairs.filter(({ n, was }) => of(n) !== null && of(was) !== null);
		const was = sum(both.map((p) => of(p.was)));
		if (was) return Math.round(((sum(both.map((p) => of(p.n))) ?? 0) / was - 1) * 100);
	}
	return null;
}

/** The best posts' best: against its account's usual or, with none that beat it, the most seen. */
export function bestOf(weeks: readonly PlanWeek[]): RankedPost | null {
	const [best] = weeks.flatMap((w) => w.best ?? []).sort((a, b) => (b.times ?? 0) - (a.times ?? 0) || (b.views ?? 0) - (a.views ?? 0));
	return best ?? null;
}

/** What one update tells of a plan's numbers. */
export interface Told extends PostTotals {
	platforms: string[];
	change: number | null;
	best: RankedPost | null;
}

/**
 * What the update of a day tells: the day's network, once it was read this week; on the day that sums up,
 * and while there is nothing of the day's own, all that was read this week. `news`: it is what the day is for.
 */
export function toldOn(day: Day, weeks: readonly PlanWeek[]): { told: Told | null; news: boolean } {
	const all = weeks.filter((w) => w.week === day.week);
	const due = all.filter((w) => w.platform === READ_ON[day.weekday]);
	const shown = due.length ? due : all;
	if (!shown.length) return { told: null, news: false };
	const before = weeks.filter((w) => w.week === addDays(day.week, -7));
	return {
		told: { ...totals(shown, shown.reduce((n, w) => n + w.posts, 0)), platforms: shown.map((w) => w.platform), change: growth(shown, before), best: bestOf(shown) },
		news: due.length > 0 || READ_ON[day.weekday] === WHOLE_WEEK,
	};
}

/** The weekly readings of a plan, as its own people see them. */
export interface WeeklyState {
	/** This site sends the daily updates the readings are for (/admin → Plan emails). Without them, numbers are read only when someone presses a button. */
	offered: boolean;
	/** The most US dollars they may use in 30 days; null: they are off. */
	usd: number | null;
	/** Whose Apify key pays: the viewer's, or that of someone else the plan belongs to. */
	by: "me" | "other" | null;
	/** The most they used in the last 30 days. */
	spent: number;
	/** They have an Apify key of their own. */
	hasApify: boolean;
	/** The networks of its accounts that can be read, in the order of the week: the most one reading costs, and when the last was. */
	reads: Array<{ platform: string; weekday: number; usd: number; readAt: string | null }>;
}

export const MOST_USD = 1000;
/** What a month of these readings costs at most, in whole US dollars. */
export const monthlyUsd = (reads: readonly { usd: number }[]): number => Math.max(1, Math.ceil((reads.reduce((n, r) => n + r.usd, 0) * 30) / 7));
