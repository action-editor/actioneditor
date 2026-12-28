/**
 * Public posts of public profiles, with the numbers anyone can see on them, read by Apify's
 * scrapers with a person's key. Each run charges that key per post, so the limits in `input` are
 * the limit on the cost. One run reads all the profiles of one platform.
 */
import type { FetchLike } from "@/lib/generators/types";
import { count, idText, moment, webAddress, words } from "@/lib/posting/post-fields";
import type { AccountPost } from "@/lib/posting/types";

const API = "https://api.apify.com/v2";
const RUN_SECONDS = 130;

interface Profile {
	handle: string;
	url: string;
}
type Item = Record<string, unknown>;

interface Scraper {
	actor: string;
	/** The most a post costs, on Apify's free plan (store prices read 2026-12-28). */
	usd: number;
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

/** The newest posts of each profile, at most `limit` each. `owner` is as Apify gives it. */
export async function readApifyPosts(key: string, platform: string, profiles: readonly Profile[], limit: number, fetchImpl: FetchLike = fetch): Promise<Array<{ owner: string; post: AccountPost }>> {
	const scraper = SCRAPERS[platform];
	if (!scraper || profiles.length === 0) return [];
	const res = await fetchImpl(`${API}/acts/${scraper.actor}/run-sync-get-dataset-items?timeout=${RUN_SECONDS}&clean=true`, {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify(scraper.input(profiles, limit)),
		signal: AbortSignal.timeout((RUN_SECONDS + 15) * 1000),
	});
	if (!res.ok) throw new Error(`Apify answered ${res.status} for ${platform}`);
	const items = (await res.json()) as unknown;
	return (Array.isArray(items) ? items : []).flatMap((item: Item | null) => {
		if (!item || item.error) return [];
		const post = scraper.post(item);
		return post.postId ? [{ owner: words(scraper.owner(item)), post }] : [];
	});
}
