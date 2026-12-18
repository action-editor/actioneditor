import type { getServiceSupabase } from "@/lib/supabase/service";
import { computeVelocity, windowFlags } from "./velocity";
import { filterTopicQuery } from "./topic-filter";
import {
	categoryTagAliases,
	parseUnifiedCategoryId,
	type UnifiedCategoryId,
} from "./platform-categories";

type Supa = ReturnType<typeof getServiceSupabase>;

export type TrendTopicInput = {
	source: "google_trends" | "tiktok_hashtag" | "facebook_watch" | "x_explore" | "pinterest_trends";
	query: string;
	category?: string | null;
	region?: string;
	windowHours?: number;
	volume?: string | null;
	status?: "active" | "lasted";
	rank?: number | null;
	rankChange?: number | null;
};

export async function upsertTrendTopics(
	supabase: Supa,
	rows: TrendTopicInput[],
): Promise<number> {
	let n = 0;
	const now = new Date().toISOString();
	for (const row of rows) {
		const query = filterTopicQuery(row.query);
		if (!query) continue;
		const { error } = await supabase.from("trend_topics").upsert(
			{
				source: row.source,
				query,
				category: row.category ?? null,
				region: row.region ?? "US",
				window_hours: row.windowHours ?? 168,
				volume: row.volume ?? null,
				status: row.status ?? "active",
				rank: row.rank ?? null,
				rank_change: row.rankChange ?? null,
				fetched_at: now,
			},
			{ onConflict: "source,query,region,window_hours" },
		);
		if (!error) n++;
	}
	return n;
}

export async function topicsFreshSince(
	supabase: Supa,
	source: TrendTopicInput["source"],
	maxAgeMs: number,
	now = Date.now(),
): Promise<boolean> {
	const { data } = await supabase
		.from("trend_topics")
		.select("fetched_at")
		.eq("source", source)
		.order("fetched_at", { ascending: false })
		.limit(1)
		.maybeSingle();
	if (!data?.fetched_at) return false;
	return now - new Date(data.fetched_at as string).getTime() < maxAgeMs;
}

export type ViralUpsert = {
	platform: string;
	canonical_url: string;
	embed_id?: string | null;
	published_at?: string | null;
	views?: number | null;
	comments?: number | null;
	caption?: string | null;
	thumbnail_url?: string | null;
	is_ad?: boolean;
	ad_library_id?: string | null;
	scope?: "overall" | "vertical";
	niche_tags?: string[];
	format_id?: string | null;
	seeded_by_topic_id?: string | null;
};

export async function upsertViralReference(
	supabase: Supa,
	row: ViralUpsert,
	now = Date.now(),
): Promise<string | null> {
	const flags = windowFlags(row.published_at ?? null, now);
	const velocity = computeVelocity(row.views ?? null, row.published_at ?? null, now);
	const { data, error } = await supabase
		.from("viral_references")
		.upsert(
			{
				platform: row.platform,
				canonical_url: row.canonical_url,
				embed_id: row.embed_id ?? null,
				published_at: row.published_at ?? null,
				views: row.views ?? null,
				comments: row.comments ?? null,
				last_stats_at: new Date(now).toISOString(),
				velocity,
				caption: row.caption ?? null,
				thumbnail_url: row.thumbnail_url ?? null,
				is_ad: row.is_ad ?? false,
				ad_library_id: row.ad_library_id ?? null,
				scope: row.scope ?? "overall",
				niche_tags: row.niche_tags ?? [],
				window_7d: flags.window_7d,
				window_30d: flags.window_30d,
				format_id: row.format_id ?? null,
				seeded_by_topic_id: row.seeded_by_topic_id ?? null,
			},
			{ onConflict: "platform,canonical_url" },
		)
		.select("id")
		.maybeSingle();
	if (error) {
		console.warn("[inspiration] upsert viral_references", error.message);
		return null;
	}
	return (data?.id as string) ?? null;
}

export async function listDiscoverReferences(
	supabase: Supa,
	opts: {
		scope?: "overall" | "vertical";
		windowDays?: 7 | 30;
		formatId?: string | null;
		niche?: string | null;
		category?: UnifiedCategoryId | null;
		limit?: number;
	},
) {
	const windowCol = (opts.windowDays ?? 7) === 30 ? "window_30d" : "window_7d";
	const category = parseUnifiedCategoryId(opts.category ?? opts.niche);
	let q = supabase
		.from("viral_references")
		.select(
			"id, platform, canonical_url, embed_id, published_at, views, comments, velocity, caption, thumbnail_url, is_ad, format_id, niche_tags, scope",
		)
		.eq(windowCol, true)
		.order("velocity", { ascending: false })
		.limit(opts.limit ?? 40);
	if (opts.scope && !category) q = q.eq("scope", opts.scope);
	if (opts.formatId) q = q.eq("format_id", opts.formatId);
	if (category) {
		q = q.overlaps("niche_tags", categoryTagAliases(category));
	} else if (opts.niche) {
		q = q.contains("niche_tags", [opts.niche]);
	}
	q = q.neq("platform", "meta_ads").eq("is_ad", false);
	const { data } = await q;
	return data ?? [];
}

export async function listActiveTopics(
	supabase: Supa,
	opts: { limit?: number; niche?: string | null } = {},
) {
	let q = supabase
		.from("trend_topics")
		.select("id, source, query, category, volume, status, rank, fetched_at")
		.eq("status", "active")
		.not("query", "like", "__%")
		.order("fetched_at", { ascending: false })
		.limit(opts.limit ?? 24);
	if (opts.niche) q = q.ilike("category", `%${opts.niche}%`);
	const { data } = await q;
	return data ?? [];
}

/** One niche's weekly format and topic card (niche_pattern_cards). */
export type PatternCardHint = {
	formats?: Array<{ format_id?: string; label?: string; rising?: boolean; fading?: boolean }>;
	topics?: Array<{ query?: string; source?: string }>;
	hint?: string | null;
};

export async function loadPatternCard(
	supabase: Supa,
	niche: string,
	windowDays = 7,
): Promise<PatternCardHint | null> {
	const { data } = await supabase
		.from("niche_pattern_cards")
		.select("formats, topics, hint")
		.eq("niche", niche)
		.eq("window_days", windowDays)
		.order("rolled_up_at", { ascending: false })
		.limit(1)
		.maybeSingle();
	if (!data) {
		const { data: overall } = await supabase
			.from("niche_pattern_cards")
			.select("formats, topics, hint")
			.eq("niche", "overall")
			.eq("window_days", windowDays)
			.maybeSingle();
		if (!overall) return null;
		return overall as PatternCardHint;
	}
	return data as PatternCardHint;
}

export async function loadHashtagSuggestions(
	supabase: Supa,
	opts: { niche?: string | null; max?: number },
): Promise<string[]> {
	const card = await loadPatternCard(supabase, opts.niche ?? "overall", 7);
	const fromTopics = (card?.topics ?? [])
		.map((t) => t.query?.replace(/^#/, "").replace(/\s+/g, "").toLowerCase())
		.filter((q): q is string => !!q && q.length >= 2 && q.length <= 30);
	const { data: topics } = await supabase
		.from("trend_topics")
		.select("query")
		.eq("status", "active")
		.eq("source", "tiktok_hashtag")
		.order("rank", { ascending: true })
		.limit(opts.max ?? 5);
	const fromHashtags = (topics ?? [])
		.map((t) => String(t.query).replace(/^#/, "").replace(/\s+/g, ""))
		.filter(Boolean);
	const seen = new Set<string>();
	const out: string[] = [];
	for (const tag of [...fromHashtags, ...fromTopics]) {
		const key = tag.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(tag);
		if (out.length >= (opts.max ?? 5)) break;
	}
	return out;
}
