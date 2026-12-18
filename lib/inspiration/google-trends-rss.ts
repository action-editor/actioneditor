/**
 * Parse Google Trends "Trending now" RSS.
 * https://trends.google.com/trending/rss?geo=US
 * Writes trend_topics only — never pipeline_rss_feeds.
 */

import { filterTopicQuery } from "./topic-filter";

export const GOOGLE_TRENDS_RSS_US = "https://trends.google.com/trending/rss?geo=US";

export type ParsedTrendItem = {
	query: string;
	volume: string | null;
	approxTraffic: string | null;
	publishedAt: string | null;
};

function decodeXml(s: string): string {
	return s
		.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.trim();
}

export function parseGoogleTrendsRss(xml: string): ParsedTrendItem[] {
	const items = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
	const out: ParsedTrendItem[] = [];
	for (const block of items) {
		const title = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1];
		const query = filterTopicQuery(decodeXml(title ?? ""));
		if (!query) continue;
		const traffic =
			block.match(/<ht:approx_traffic>([\s\S]*?)<\/ht:approx_traffic>/i)?.[1] ??
			block.match(/<approx_traffic>([\s\S]*?)<\/approx_traffic>/i)?.[1] ??
			null;
		const pub = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] ?? null;
		out.push({
			query,
			volume: traffic ? decodeXml(traffic) : null,
			approxTraffic: traffic ? decodeXml(traffic) : null,
			publishedAt: pub ? decodeXml(pub) : null,
		});
	}
	return out;
}
