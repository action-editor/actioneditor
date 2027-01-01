/**
 * The ways a business can use this app for what it is after, and which of them suit it: clips of its own long
 * recordings, videos for campaigns that pay for them, and videos made from nothing. Claude finds the recordings,
 * picks the campaigns and says which way comes first (plan-store.ts); what has to be there before one is
 * offered is decided here. Pure and browser-safe.
 */
import type { Goal } from "@/lib/onboarding/goals";
import { postKey } from "./answers";
import type { ClipCampaign } from "./clip-campaign";

export const WAYS = ["own", "campaigns", "create"] as const;
export type Way = (typeof WAYS)[number];
/** One of them for one business, and why it comes where it does. */
export interface WayToUse {
	way: Way;
	why: string;
}

/** A long recording clips can be made of: an episode, an interview, a talk. */
export interface Recording {
	title: string;
	url: string;
	/** Null where no page says how long it is. */
	minutes: number | null;
	/** YYYY-MM-DD; empty where no page says. */
	publishedOn: string;
	/** Whose show it is when the business was a guest there; empty for its own. */
	show: string;
	/** What is in it that a clip could be made of. */
	about: string;
}

/** Something a business published. `days`: how long before it was looked for. `episode`: long enough to cut clips from, and on its own pages. */
export interface Published {
	url: string;
	days: number;
	episode: boolean;
}

/** A campaign picked for a business, as its report keeps it: the rest is read when the plan is shown, since campaigns end. */
export interface PickedCampaign {
	id: string;
	why: string;
}
export type ShownCampaign = ClipCampaign & PickedCampaign;

/** A shorter video is a post, not something to cut posts from. */
export const LONG = 8;
const DAY = 86_400_000;

/**
 * Pure: whether to tell a business to cut its own recordings: it has at least two, and still publishes. Four things in two
 * months say so, and so does a show of its own that goes on, which may have one episode a month and nothing else: one in
 * those two months and another within the half year. `posted`: the posts that were read; where none could be (null), a
 * recording of the last half year is enough.
 */
export function clipsOwn(recordings: readonly Recording[], posted: readonly Published[] | null, now = Date.now()): boolean {
	if (recordings.length < 2) return false;
	const all = [...(posted ?? []), ...recordings.filter((r) => r.publishedOn).map((r): Published => ({ url: r.url, days: (now - Date.parse(r.publishedOn)) / DAY, episode: !r.show }))];
	// A recording that is one of the posts is one thing, not two.
	const within = (days: number, of = all) => new Set(of.filter((p) => p.days < days).map((p) => postKey(p.url))).size;
	if (!posted) return within(180) > 0;
	const episodes = all.filter((p) => p.episode);
	return within(60) >= 4 || (within(60, episodes) > 0 && within(180, episodes) > 1);
}

/** Pure: the ways there is something to show for, in the order Claude gave them, and those it left out after them. */
export function rankWays(said: readonly WayToUse[], can: { own: boolean; campaigns: boolean }, goals: readonly Goal[]): WayToUse[] {
	const able = (way: Way) => way === "create" || can[way];
	const paid = goals.length > 0 && goals.every((g) => g === "monetize-social");
	const rest = (paid ? (["campaigns", "own", "create"] as const) : (["own", "create", "campaigns"] as const)).map((way) => ({ way, why: "" }));
	return [...new Map([...rest, ...said].map((w) => [w.way, w])).values()]
		.sort((a, b) => place(said, a.way) - place(said, b.way))
		.filter((w) => able(w.way));
}
const place = (said: readonly WayToUse[], way: Way): number => {
	const at = said.findIndex((w) => w.way === way);
	return at < 0 ? said.length : at;
};
