/**
 * Idle-tab Pulse fetch. Never Clore/Salad.
 * Server applies filter + upsert; the tab only GETs public JSON/RSS.
 */

import { parseGoogleTrendsRss, GOOGLE_TRENDS_RSS_US } from "./google-trends-rss";
import type { TrendTopicInput } from "./catalog";
import { filterTopicQuery } from "./topic-filter";

export const TREND_POLL_TOOL = "trend_poll";
export const TREND_POLL_CONCURRENCY_CAP = 2;

export type ChromePollSource = TrendTopicInput["source"];

export type ChromePollPayload = {
	source: ChromePollSource;
	items: Array<{
		query?: string;
		volume?: string;
		rank?: number;
		rankChange?: number;
		category?: string;
		status?: "active" | "lasted";
		videoUrl?: string;
		cover?: string;
	}>;
};

export function parseChromePollBody(body: unknown): TrendTopicInput[] {
	const raw = (body ?? {}) as ChromePollPayload;
	const source = raw.source;
	if (
		source !== "google_trends" &&
		source !== "tiktok_hashtag" &&
		source !== "facebook_watch" &&
		source !== "x_explore" &&
		source !== "pinterest_trends"
	) {
		return [];
	}
	const out: TrendTopicInput[] = [];
	for (const item of raw.items ?? []) {
		const query = filterTopicQuery(String(item.query ?? ""));
		if (!query) continue;
		out.push({
			source,
			query,
			volume: item.volume ?? null,
			rank: item.rank ?? null,
			rankChange: item.rankChange ?? null,
			category: item.category ?? null,
			status: item.status ?? "active",
			region: "US",
			windowHours: source === "google_trends" ? 24 : 168,
		});
	}
	return out;
}

export async function fetchGoogleTrendsRssText(): Promise<string> {
	const res = await fetch(GOOGLE_TRENDS_RSS_US, {
		headers: { Accept: "application/rss+xml, application/xml, text/xml" },
	});
	if (!res.ok) throw new Error(`Google Trends RSS ${res.status}`);
	return res.text();
}

export function topicsFromGoogleRssXml(xml: string): TrendTopicInput[] {
	return parseGoogleTrendsRss(xml).map((item) => ({
		source: "google_trends" as const,
		query: item.query,
		volume: item.volume,
		status: "active" as const,
		region: "US",
		windowHours: 24,
	}));
}
