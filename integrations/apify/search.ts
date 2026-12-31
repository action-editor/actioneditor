/**
 * The most watched posts of the last month that a platform's own search finds for what people type
 * there, and who made them: by the scrapers that read profiles (posts.ts), with a person's key.
 * Instagram's and Facebook's have no search by views.
 */
import type { FetchLike } from "@/lib/generators/types";
import { count, webAddress, words } from "@/lib/posting/post-fields";
import type { AccountPost } from "@/lib/posting/types";
import { cutText } from "@/lib/util/cut-text";
import { SCRAPERS } from "./posts";
import { type Item, runActor } from "./run";

/** Who posted it. */
export interface Maker {
	url: string;
	name: string;
	followers: number | null;
	/** What their profile says of them or, where a search gives none of it, the text under the post, where many say who they are. */
	about: string;
}
export interface FoundPost {
	platform: string;
	phrase: string;
	maker: Maker;
	post: AccountPost;
}

interface Search {
	/** The most a post costs, on Apify's free plan (store prices read 2026-12-30). */
	usd: number;
	input(phrases: readonly string[], each: number): unknown;
	phrase(item: Item): unknown;
	maker(item: Item): Maker;
}

const author = (i: Item): Item => (i.authorMeta as Item | null) ?? {};
/** Of a long text its first and last 300 characters: under a video, who made it stands in either. */
const startAndEnd = (v: unknown): string => {
	const text = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
	return text.length > 600 ? `${cutText(text, 300)} … ${cutText(text.slice(-300), 300)}` : cutText(text, 600);
};
const SEARCHES: Record<string, Search> = {
	youtube: {
		usd: 0.004,
		// Shorts are a search of their own there, which takes three times as long.
		input: (phrases, each) => ({ searchQueries: phrases, sortingOrder: "views", dateFilter: "month", maxResults: each, maxResultsShorts: 0 }),
		phrase: (i) => i.input,
		maker: (i) => ({ url: webAddress(i.channelUrl), name: words(i.channelName), followers: count(i.numberOfSubscribers), about: startAndEnd(i.text) }),
	},
	tiktok: {
		usd: 0.0063,
		// It sorts by likes, not by views.
		input: (phrases, each) => ({ searchQueries: phrases, searchSection: "/video", videoSearchSorting: "MOST_LIKED", videoSearchDateFilter: "PAST_MONTH", resultsPerPage: each }),
		phrase: (i) => i.searchQuery,
		maker: (i) => ({ url: webAddress(author(i).profileUrl), name: words(author(i).nickName), followers: count(author(i).fans), about: words(author(i).signature) }),
	},
};
export const APIFY_SEARCHES: readonly string[] = Object.keys(SEARCHES);

/** Posts asked for each phrase, on each platform. */
const EACH = 5;
/** The most US dollars a search for so many phrases costs, on all platforms together. */
export const apifySearchCost = (phrases: number): number => Object.values(SEARCHES).reduce((usd, s) => usd + s.usd * EACH * phrases + 0.001, 0);

/** TikTok's search gives some characters of a text as their codes, written out. */
const spelled = (text: unknown): unknown => (typeof text === "string" ? text.replace(/\\u([\da-f]{4})/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16))) : text);

export async function searchApify(key: string, platform: string, phrases: readonly string[], fetchImpl: FetchLike = fetch): Promise<FoundPost[]> {
	const search = SEARCHES[platform];
	const { actor, post } = SCRAPERS[platform];
	const { items } = await runActor(key, actor, search.input(phrases, EACH), {}, fetchImpl);
	return items.flatMap((item) => {
		const found = { platform, phrase: words(search.phrase(item)), maker: search.maker(item), post: post({ ...item, text: spelled(item.text) }) };
		return !item.error && found.post.postId && found.maker.url ? [found] : [];
	});
}
