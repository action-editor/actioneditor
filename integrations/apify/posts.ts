/**
 * Public posts of public profiles, with the numbers anyone can see on them, read by Apify's
 * scrapers with a person's key. Each run charges that key per post, so the limits in `input` are
 * the limit on the cost. One run reads all the profiles of one platform.
 */
import type { FetchLike } from "@/lib/generators/types";
import { count, idText, lasting, moment, webAddress, words } from "@/lib/posting/post-fields";
import type { AccountPost } from "@/lib/posting/types";
import { capped, DONE, type Item, itemsOf, lookAt, OVER, runActor, startRun } from "./run";

/** The longest a run may take that is told back when it is over. */
const TOLD_SECONDS = 900;

interface Profile {
	handle: string;
	url: string;
}

interface Scraper {
	actor: string;
	/** The most a post costs, on Apify's free plan (store prices read 2026-12-28). */
	usd: number;
	/** It refuses a run capped under this. */
	least?: number;
	/** Newest posts to read of a business's own profile: enough to tell one kind of post from another. */
	recent: number;
	input(profiles: readonly Profile[], limit: number): unknown;
	/** Whose post it is: a handle or a profile address. */
	owner(item: Item): unknown;
	post(item: Item): AccountPost;
	/** Whose address leads to no profile, when that is what an item says; one that is private or has no posts is there. */
	gone?(item: Item): unknown;
}

export const SCRAPERS: Record<string, Scraper> = {
	instagram: {
		actor: "apify~instagram-scraper",
		usd: 0.0027,
		recent: 30,
		input: (p, limit) => ({ resultsType: "posts", directUrls: p.map((x) => x.url), resultsLimit: limit }),
		owner: (i) => i.ownerUsername,
		post: (i) => ({ postId: idText(i.id), url: webAddress(i.url), text: words(i.caption), postedAt: moment(i.timestamp), views: count(i.videoPlayCount, i.igPlayCount), likes: count(i.likesCount), comments: count(i.commentsCount), shares: count(i.sharesCount) }),
		gone: (i) => i.error === "not_found" && (i.username || i.url),
	},
	tiktok: {
		actor: "clockworks~tiktok-scraper",
		usd: 0.0037,
		least: 0.5,
		recent: 30,
		input: (p, limit) => ({ profiles: p.map((x) => x.handle), resultsPerPage: limit }),
		owner: (i) => (i.authorMeta as Item | null)?.name,
		post: (i) => ({ postId: idText(i.id), url: webAddress(i.webVideoUrl), text: words(i.text), postedAt: moment(i.createTimeISO), views: count(i.playCount), likes: count(i.diggCount), comments: count(i.commentCount), shares: count(i.shareCount) }),
		gone: (i) => i.errorCode === "NOT_FOUND" && i.url,
	},
	youtube: {
		actor: "streamers~youtube-scraper",
		usd: 0.004,
		recent: 40,
		// Videos and Shorts have a limit each.
		input: (p, limit) => ({ startUrls: p.map((x) => ({ url: x.url })), maxResults: Math.floor(limit / 2), maxResultsShorts: Math.ceil(limit / 2), sortVideosBy: "NEWEST" }),
		owner: (i) => i.input,
		// A search gives the address with the second it would start at.
		post: (i) => ({ postId: idText(i.id), url: webAddress(words(i.url).replace(/&.*/, "")), text: words(i.title), postedAt: moment(i.date), views: count(i.viewCount), likes: count(i.likes), comments: count(i.commentsCount), shares: null, seconds: lasting(i.duration) }),
	},
	facebook: {
		actor: "apify~facebook-posts-scraper",
		usd: 0.005,
		recent: 30,
		input: (p, limit) => ({ startUrls: p.map((x) => ({ url: x.url })), resultsLimit: limit }),
		owner: (i) => i.facebookUrl,
		post: (i) => ({ postId: idText(i.postId), url: webAddress(i.url), text: words(i.text), postedAt: moment(i.time), views: count(i.viewsCount), likes: count(i.likes), comments: count(i.comments), shares: count(i.shares) }),
	},
};

export const apifyReads = (platform: string): boolean => Object.hasOwn(SCRAPERS, platform);
/** How many of the newest posts are read of a business's own profile. */
export const apifyRecent = (platform: string): number => SCRAPERS[platform]?.recent ?? 0;
/** The most US dollars reading `posts` posts costs. */
export const apifyCost = (platform: string, posts: number): number => (SCRAPERS[platform]?.usd ?? 0) * posts + 0.001;
/** The same where the platform is not known yet: of the dearest. */
export const apifyMostCost = (posts: number): number => Math.max(...Object.keys(SCRAPERS).map((platform) => apifyCost(platform, posts)));

/** `owner` is as Apify gives it: a handle or a profile address. */
export interface OwnedPost {
	owner: string;
	post: AccountPost;
}
/** Of a run that was stopped, a profile it has fewer posts of is left out: those can be old ones pinned to its top, and say nothing of the others. */
const BEGUN = 4;
function postsIn(scraper: Scraper, items: readonly Item[], whole: boolean): OwnedPost[] {
	const posts = items.flatMap((item) => {
		if (item.error) return [];
		const post = scraper.post(item);
		return post.postId ? [{ owner: words(scraper.owner(item)), post }] : [];
	});
	return whole ? posts : posts.filter((p) => posts.filter((other) => other.owner === p.owner).length >= BEGUN);
}

/** What a run that someone waited for read. */
export interface ApifyPosts {
	posts: OwnedPost[];
	/** Whose address leads to no profile, written as `owner` is. */
	gone: string[];
	/** Whose page could not be read this time, written so too: that it has no post here says nothing of it. */
	unread: string[];
	/** False for a run that was stopped before it had them all, at the end of its time or of the person's Apify credit. */
	whole: boolean;
}

/** The newest posts of each profile, at most `limit` each. */
export async function readApifyPosts(key: string, platform: string, profiles: readonly Profile[], limit: number, fetchImpl: FetchLike = fetch): Promise<ApifyPosts> {
	const scraper = SCRAPERS[platform];
	if (!scraper || profiles.length === 0) return { posts: [], gone: [], unread: [], whole: true };
	const { items, whole } = await runActor(key, scraper.actor, scraper.input(profiles, limit), {}, fetchImpl);
	const named = (of: (item: Item) => unknown) => items.flatMap((item) => words(of(item)) || []);
	// Apify's own scrapers list the requests that failed beside the error.
	const unread = named((i) => i.error && Array.isArray(i.requestErrorMessages) && i.requestErrorMessages.length > 0 && (i.username || i.inputUrl || i.url));
	return { posts: postsIn(scraper, items, whole), gone: named((i) => scraper.gone?.(i)), unread, whole };
}

/**
 * Starts the same reading for nobody to wait for, and answers the run's id. Apify stops it at what the
 * posts asked for cost, and calls `tell` when it is over
 * (https://docs.apify.com/platform/integrations/webhooks/ad-hoc-webhooks).
 */
export async function startApifyPosts(key: string, platform: string, profiles: readonly Profile[], limit: number, tell: string, fetchImpl: FetchLike = fetch): Promise<string> {
	const { actor, input, least } = SCRAPERS[platform];
	const webhook = { eventTypes: OVER.map((status) => `ACTOR.RUN.${status.replace("-", "_")}`), requestUrl: tell };
	const within = { timeout: String(TOLD_SECONDS), ...capped(apifyCost(platform, profiles.length * limit), least), webhooks: btoa(JSON.stringify([webhook])) };
	return (await startRun(key, actor, input(profiles, limit), within, fetchImpl)).id;
}

/** What a run read: also one that was stopped, when it had some by then. "going": it is not over; "failed": it ended with nothing, or is not to be had. */
export async function readApifyRun(key: string, platform: string, runId: string, fetchImpl: FetchLike = fetch): Promise<OwnedPost[] | "going" | "failed"> {
	const run = await lookAt(key, runId, fetchImpl);
	if (!run) return "failed";
	if (!OVER.includes(run.status)) return "going";
	const items = await itemsOf(key, run, fetchImpl);
	const whole = run.status === DONE;
	const posts = postsIn(SCRAPERS[platform], items ?? [], whole);
	return posts.length || (items && whole) ? posts : "failed";
}
