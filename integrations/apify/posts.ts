/**
 * Public posts of public profiles, with the numbers anyone can see on them, read by Apify's
 * scrapers with a person's key. Each run charges that key per post, so the limits in `input` are
 * the limit on the cost. One run reads all the profiles of one platform.
 */
import type { FetchLike } from "@/lib/generators/types";
import { count, idText, moment, webAddress, words } from "@/lib/posting/post-fields";
import type { AccountPost } from "@/lib/posting/types";

const API = "https://api.apify.com/v2";
/** The longest a run may take that someone waits for, and one that is told back. */
const RUN_SECONDS = 130;
const TOLD_SECONDS = 900;

interface Profile {
	handle: string;
	url: string;
}
type Item = Record<string, unknown>;

interface Scraper {
	actor: string;
	/** The most a post costs, on Apify's free plan (store prices read 2026-12-28). */
	usd: number;
	/** It refuses a run that may cost less than this. */
	least?: number;
	input(profiles: readonly Profile[], limit: number): unknown;
	/** Whose post it is: a handle or a profile address. */
	owner(item: Item): unknown;
	post(item: Item): AccountPost;
}

const SCRAPERS: Record<string, Scraper> = {
	instagram: {
		actor: "apify~instagram-scraper",
		usd: 0.0027,
		input: (p, limit) => ({ resultsType: "posts", directUrls: p.map((x) => x.url), resultsLimit: limit }),
		owner: (i) => i.ownerUsername,
		post: (i) => ({ postId: idText(i.id), url: webAddress(i.url), text: words(i.caption), postedAt: moment(i.timestamp), views: count(i.videoPlayCount, i.igPlayCount), likes: count(i.likesCount), comments: count(i.commentsCount), shares: count(i.sharesCount) }),
	},
	tiktok: {
		actor: "clockworks~tiktok-scraper",
		usd: 0.0037,
		least: 0.5,
		input: (p, limit) => ({ profiles: p.map((x) => x.handle), resultsPerPage: limit }),
		owner: (i) => (i.authorMeta as Item | null)?.name,
		post: (i) => ({ postId: idText(i.id), url: webAddress(i.webVideoUrl), text: words(i.text), postedAt: moment(i.createTimeISO), views: count(i.playCount), likes: count(i.diggCount), comments: count(i.commentCount), shares: count(i.shareCount) }),
	},
	youtube: {
		actor: "streamers~youtube-scraper",
		usd: 0.004,
		// Videos and Shorts have a limit each.
		input: (p, limit) => ({ startUrls: p.map((x) => ({ url: x.url })), maxResults: Math.floor(limit / 2), maxResultsShorts: Math.ceil(limit / 2), sortVideosBy: "NEWEST" }),
		owner: (i) => i.input,
		post: (i) => ({ postId: idText(i.id), url: webAddress(i.url), text: words(i.title), postedAt: moment(i.date), views: count(i.viewCount), likes: count(i.likes), comments: count(i.commentsCount), shares: null }),
	},
	facebook: {
		actor: "apify~facebook-posts-scraper",
		usd: 0.005,
		input: (p, limit) => ({ startUrls: p.map((x) => ({ url: x.url })), resultsLimit: limit }),
		owner: (i) => i.facebookUrl,
		post: (i) => ({ postId: idText(i.postId), url: webAddress(i.url), text: words(i.text), postedAt: moment(i.time), views: count(i.viewsCount), likes: count(i.likes), comments: count(i.comments), shares: count(i.shares) }),
	},
};

export const apifyReads = (platform: string): boolean => Object.hasOwn(SCRAPERS, platform);
/** The most US dollars reading `posts` posts costs. */
export const apifyCost = (platform: string, posts: number): number => (SCRAPERS[platform]?.usd ?? 0) * posts + 0.001;

/** `owner` is as Apify gives it: a handle or a profile address. */
export interface OwnedPost {
	owner: string;
	post: AccountPost;
}
function postsIn(scraper: Scraper, items: unknown): OwnedPost[] {
	return (Array.isArray(items) ? items : []).flatMap((item: Item | null) => {
		if (!item || item.error) return [];
		const post = scraper.post(item);
		return post.postId ? [{ owner: words(scraper.owner(item)), post }] : [];
	});
}

/** The newest posts of each profile, at most `limit` each. */
export async function readApifyPosts(key: string, platform: string, profiles: readonly Profile[], limit: number, fetchImpl: FetchLike = fetch): Promise<OwnedPost[]> {
	const scraper = SCRAPERS[platform];
	if (!scraper || profiles.length === 0) return [];
	const res = await fetchImpl(`${API}/acts/${scraper.actor}/run-sync-get-dataset-items?timeout=${RUN_SECONDS}&clean=true`, {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify(scraper.input(profiles, limit)),
		signal: AbortSignal.timeout((RUN_SECONDS + 15) * 1000),
	});
	if (!res.ok) throw new Error(`Apify answered ${res.status} for ${platform}`);
	return postsIn(scraper, await res.json());
}

const ASK_MS = 20_000;
const RUN_OVER = ["ACTOR.RUN.SUCCEEDED", "ACTOR.RUN.FAILED", "ACTOR.RUN.ABORTED", "ACTOR.RUN.TIMED_OUT"];

/**
 * Starts the same reading for nobody to wait for, and answers the run's id. Apify stops it at what the
 * posts asked for cost, and calls `tell` when it is over
 * (https://docs.apify.com/platform/integrations/webhooks/ad-hoc-webhooks).
 */
export async function startApifyPosts(key: string, platform: string, profiles: readonly Profile[], limit: number, tell: string, fetchImpl: FetchLike = fetch): Promise<string> {
	const scraper = SCRAPERS[platform];
	// A little over, so the last post does not end the run.
	const most = Math.max(scraper.least ?? 0, apifyCost(platform, profiles.length * limit) * 1.1);
	const query = new URLSearchParams({ timeout: String(TOLD_SECONDS), maxTotalChargeUsd: most.toFixed(3), webhooks: btoa(JSON.stringify([{ eventTypes: RUN_OVER, requestUrl: tell }])) });
	const res = await fetchImpl(`${API}/acts/${scraper.actor}/runs?${query}`, {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify(scraper.input(profiles, limit)),
		signal: AbortSignal.timeout(ASK_MS),
	});
	const id = res.ok ? ((await res.json().catch(() => null)) as { data?: { id?: unknown } } | null)?.data?.id : null;
	if (typeof id !== "string" || !id) throw new Error(`Apify answered ${res.status} for ${platform}`);
	return id;
}

/** What a run read: also one that was stopped, when it had some by then. "going": it is not over; "failed": it ended with nothing, or is not to be had. */
export async function readApifyRun(key: string, platform: string, runId: string, fetchImpl: FetchLike = fetch): Promise<OwnedPost[] | "going" | "failed"> {
	const get = async (path: string): Promise<unknown> => {
		const res = await fetchImpl(`${API}${path}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(ASK_MS) });
		// Apify let go of it, or it is of a key that was replaced since.
		if ([401, 403, 404].includes(res.status)) return null;
		if (!res.ok) throw new Error(`Apify answered ${res.status} for a run`);
		return res.json();
	};
	const run = ((await get(`/actor-runs/${encodeURIComponent(runId)}`)) as { data?: { status?: unknown; defaultDatasetId?: unknown } } | null)?.data;
	if (!run) return "failed";
	const status = String(run.status);
	if (!["SUCCEEDED", "FAILED", "ABORTED", "TIMED-OUT"].includes(status)) return "going";
	const items = await get(`/datasets/${encodeURIComponent(String(run.defaultDatasetId))}/items?clean=true&format=json&limit=1000`);
	const posts = postsIn(SCRAPERS[platform], items);
	return posts.length || (items && status === "SUCCEEDED") ? posts : "failed";
}
