/**
 * Public posts of public profiles, with the numbers anyone can see on them, read by Apify's
 * scrapers with a person's key. Each run charges that key per post, so the limits in `input` are
 * the limit on the cost. One run reads all the profiles of one platform.
 */
import type { FetchLike } from "@/lib/generators/types";
import { count, idText, moment, webAddress, words } from "@/lib/posting/post-fields";
import type { AccountPost } from "@/lib/posting/types";

const API = "https://api.apify.com/v2";
/** The longest a run may take that someone waits for, and one that is told back. Two that someone waits for, one after the other, fit in a request to our server. */
const RUN_SECONDS = 140;
const TOLD_SECONDS = 900;
/** Apify answers a question about a run once it is over, or after this many seconds: the most it takes. */
const WAIT_SECONDS = 60;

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
	/** Newest posts to read of a business's own profile: enough to tell one kind of post from another. */
	recent: number;
	input(profiles: readonly Profile[], limit: number): unknown;
	/** Whose post it is: a handle or a profile address. */
	owner(item: Item): unknown;
	post(item: Item): AccountPost;
	/** Whose address leads to no profile, when that is what an item says; one that is private or has no posts is there. */
	gone?(item: Item): unknown;
}

const SCRAPERS: Record<string, Scraper> = {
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
		post: (i) => ({ postId: idText(i.id), url: webAddress(i.url), text: words(i.title), postedAt: moment(i.date), views: count(i.viewCount), likes: count(i.likes), comments: count(i.commentsCount), shares: null }),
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

/** `owner` is as Apify gives it: a handle or a profile address. */
export interface OwnedPost {
	owner: string;
	post: AccountPost;
}
/** Of a run that was stopped, a profile it has fewer posts of is left out: those can be old ones pinned to its top, and say nothing of the others. */
const BEGUN = 4;
const itemsIn = (body: unknown): Item[] => (Array.isArray(body) ? body : []).filter((item): item is Item => typeof item === "object" && item !== null);
function postsIn(scraper: Scraper, items: readonly Item[], whole: boolean): OwnedPost[] {
	const posts = items.flatMap((item) => {
		if (item.error) return [];
		const post = scraper.post(item);
		return post.postId ? [{ owner: words(scraper.owner(item)), post }] : [];
	});
	return whole ? posts : posts.filter((p) => posts.filter((other) => other.owner === p.owner).length >= BEGUN);
}

const ASK_MS = 20_000;
const PAUSE_MS = 1000;
const DONE = "SUCCEEDED";
const OVER = [DONE, "FAILED", "ABORTED", "TIMED-OUT"];

interface Run {
	id: string;
	status: string;
	/** Its dataset: what it has read so far. */
	set: string;
}
function runIn(body: unknown): Run | null {
	const run = (body as { data?: { id?: unknown; status?: unknown; defaultDatasetId?: unknown } } | null)?.data;
	return typeof run?.id === "string" && run.id ? { id: run.id, status: String(run.status), set: String(run.defaultDatasetId) } : null;
}

/** Starts a run that reads these profiles, `limit` posts of each. `within`: its limits, as the address has them. */
async function start(key: string, platform: string, profiles: readonly Profile[], limit: number, within: Record<string, string>, fetchImpl: FetchLike): Promise<Run> {
	const res = await fetchImpl(`${API}/acts/${SCRAPERS[platform].actor}/runs?${new URLSearchParams(within)}`, {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify(SCRAPERS[platform].input(profiles, limit)),
		signal: AbortSignal.timeout(ASK_MS),
	});
	const run = res.ok ? runIn(await res.json().catch(() => null)) : null;
	if (!run) throw new Error(`Apify answered ${res.status} for ${platform}`);
	return run;
}

/** What Apify has at an address; null when it let go of it, or it is of a key that was replaced since. A failure is asked about once more: what a run read is paid for. */
async function get(key: string, path: string, fetchImpl: FetchLike, wait = 0): Promise<unknown> {
	const ask = () => fetchImpl(`${API}${path}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(ASK_MS + wait * 1000) });
	let res = await ask().catch(() => null);
	if (!res || res.status === 429 || res.status >= 500) {
		await new Promise((done) => setTimeout(done, PAUSE_MS));
		res = await ask();
	}
	if ([401, 403, 404].includes(res.status)) return null;
	if (!res.ok) throw new Error(`Apify answered ${res.status} for a run`);
	return res.json();
}
/** `wait`: seconds to give it to be over. */
const lookAt = async (key: string, runId: string, fetchImpl: FetchLike, wait = 0): Promise<Run | null> => runIn(await get(key, `/actor-runs/${encodeURIComponent(runId)}${wait ? `?waitForFinish=${wait}` : ""}`, fetchImpl, wait));
async function itemsOf(key: string, run: Run, fetchImpl: FetchLike): Promise<Item[] | null> {
	const items = await get(key, `/datasets/${encodeURIComponent(run.set)}/items?clean=true&format=json&limit=1000`, fetchImpl);
	return items === null ? null : itemsIn(items);
}

/** What a run that someone waited for read. */
export interface ApifyPosts {
	posts: OwnedPost[];
	/** Whose address leads to no profile, written as `owner` is. */
	gone: string[];
	/** False for a run that was stopped before it had them all, at the end of its time or of the person's Apify credit. */
	whole: boolean;
}

/** The newest posts of each profile, at most `limit` each. */
export async function readApifyPosts(key: string, platform: string, profiles: readonly Profile[], limit: number, fetchImpl: FetchLike = fetch): Promise<ApifyPosts> {
	const scraper = SCRAPERS[platform];
	if (!scraper || profiles.length === 0) return { posts: [], gone: [], whole: true };
	let run = await start(key, platform, profiles, limit, { timeout: String(RUN_SECONDS) }, fetchImpl);
	const until = Date.now() + RUN_SECONDS * 1000 + ASK_MS;
	while (!OVER.includes(run.status) && Date.now() < until) {
		// A question nobody answers does not end the run.
		const now = await lookAt(key, run.id, fetchImpl, WAIT_SECONDS).catch(() => run);
		if (!now) break;
		run = now;
	}
	const items = await itemsOf(key, run, fetchImpl);
	const whole = run.status === DONE;
	if (!items || (!whole && items.length === 0)) throw new Error(`Apify read nothing for ${platform} (${run.status})`);
	return { posts: postsIn(scraper, items, whole), gone: items.flatMap((item) => words(scraper.gone?.(item)) || []), whole };
}

/**
 * Starts the same reading for nobody to wait for, and answers the run's id. Apify stops it at what the
 * posts asked for cost, and calls `tell` when it is over
 * (https://docs.apify.com/platform/integrations/webhooks/ad-hoc-webhooks).
 */
export async function startApifyPosts(key: string, platform: string, profiles: readonly Profile[], limit: number, tell: string, fetchImpl: FetchLike = fetch): Promise<string> {
	// A little over, so the last post does not end the run.
	const most = Math.max(SCRAPERS[platform].least ?? 0, apifyCost(platform, profiles.length * limit) * 1.1);
	const webhook = { eventTypes: OVER.map((status) => `ACTOR.RUN.${status.replace("-", "_")}`), requestUrl: tell };
	return (await start(key, platform, profiles, limit, { timeout: String(TOLD_SECONDS), maxTotalChargeUsd: most.toFixed(3), webhooks: btoa(JSON.stringify([webhook])) }, fetchImpl)).id;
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
