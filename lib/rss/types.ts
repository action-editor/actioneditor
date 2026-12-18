export const RSS_PROVIDER = "Rss";
export const MAX_FEEDS_PER_PIPELINE = 10;
export const MAX_FEEDS_PER_USER = 25;
export const MAX_HISTORY_LIMIT = 100;
export const DEFAULT_HISTORY_LIMIT = 1;
export const MAX_CHECKS_PER_DAY = 4;
export const MIN_GAP_HOURS = 6;
/**
 * How large a feed document may be, in MB. Each feed carries its own figure
 * (`max_feed_mb`, the "Largest feed" setting); a feed that says nothing gets
 * the default, and 0 means no limit. A podcast with a long back catalogue
 * runs to 20 MB and more.
 *
 * The setting is for the reads a person's own computer makes (a browser tab,
 * the desktop app, a pipeline kept in the browser): there is no upper limit
 * on those, and no server of ours reads a feed.
 */
export const DEFAULT_FEED_MAX_MB = 50;
export const NO_FEED_LIMIT = 0;
/** The sizes the editor offers; 0 is "No limit". Any whole number is accepted. */
export const FEED_MAX_MB_CHOICES = [5, 10, 25, 50, 100, 250, 500, NO_FEED_LIMIT] as const;
export const FEED_BODY_MAX_BYTES = DEFAULT_FEED_MAX_MB * 1024 * 1024;
/** A page, a sitemap, or any document read with no feed's setting to go by. */
export const PUBLIC_DOC_MAX_BYTES = 5_000_000;
/**
 * The most feed text a tab hands our server in one request. The host refuses
 * a request body over 4.5 MB, and JSON escaping adds to the text, so a larger
 * feed is cut to its newest items first (lib/rss/trim-feed.ts).
 */
export const FEED_POST_MAX_BYTES = 3_500_000;

/** A feed's size setting: a whole number of MB, 0 for no limit, or the fallback when it is not a number. */
export function parseFeedMaxMb(raw: unknown, fallback = DEFAULT_FEED_MAX_MB): number {
	const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : Number.NaN;
	if (!Number.isFinite(n)) return fallback;
	return n <= 0 ? NO_FEED_LIMIT : Math.max(1, Math.floor(n));
}

/** The byte cap when the person's own computer reads the feed: the setting, with no upper limit. */
export function feedMaxBytes(maxFeedMb: unknown): number {
	const mb = parseFeedMaxMb(maxFeedMb);
	return mb === NO_FEED_LIMIT ? Number.MAX_SAFE_INTEGER : mb * 1024 * 1024;
}

/** "Feed is larger than 50 MB", for whichever cap applied. */
export function feedTooLargeMessage(maxBytes: number): string {
	if (maxBytes === PUBLIC_DOC_MAX_BYTES) return "Feed is larger than 5 MB";
	if (maxBytes >= Number.MAX_SAFE_INTEGER) return "Feed is too large to read";
	if (maxBytes < 1024 * 1024) return `Feed is larger than ${Math.ceil(maxBytes / 1024)} KB`;
	const mb = maxBytes / (1024 * 1024);
	return `Feed is larger than ${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}
export const ITEM_TEXT_MAX_CHARS = 200_000;
export const MEDIA_IMPORTS_PER_TICK = 4;
export const POLL_LEASE_MS = 10 * 60_000;
export const DEFAULT_TIMEZONE = "America/New_York";
export const DEFAULT_TIME_SLOT = "09:00";

export type RssCadence = "daily" | "weekly" | "biweekly" | "monthly";
export type RssKitScope = "project" | "pipeline";
export type RssFetchVia = "browser" | "server";
export type RssItemStatus =
	| "pending"
	| "ingested"
	| "skipped_history"
	| "skipped"
	| "failed";

export interface RssScheduleInput {
	cadence: RssCadence;
	timeSlots: string[];
	timezone: string;
	activeDays: number[];
	monthDay: number | null;
	anchorAt: string | null;
	pausedAt?: string | null;
}

export interface RssFeedRow {
	id: string;
	pipeline_id: string;
	user_id: string;
	url: string;
	title: string | null;
	timezone: string;
	cadence: RssCadence;
	time_slots: string[];
	active_days: number[];
	month_day: number | null;
	anchor_at: string | null;
	history_limit: number;
	/** Largest feed document read, in MB. Absent on a row read before the column existed. */
	max_feed_mb?: number | null;
	kit_scope: RssKitScope;
	etag: string | null;
	last_modified: string | null;
	paused_at: string | null;
	catch_up_requested_at: string | null;
	first_sync_at: string | null;
	polling_at: string | null;
	last_seen_published_at: string | null;
	last_checked_at: string | null;
	next_due_at: string | null;
	checks_on_date: string | null;
	checks_on_date_count: number;
	last_fetch_via: RssFetchVia | null;
	last_error: string | null;
}

export interface ParsedRssItem {
	guid: string;
	title: string;
	link: string;
	publishedAt: string | null;
	enclosureUrl: string | null;
	enclosureType: string | null;
	bodyText: string;
}

export interface ParsedRssFeed {
	title: string;
	items: ParsedRssItem[];
}

export function rssSourceId(feedId: string): string {
	return `rss:${feedId}`;
}

export function parseRssSourceId(sourceId: string): string | null {
	const raw = sourceId.trim();
	if (!raw.startsWith("rss:")) return null;
	const id = raw.slice(4).trim();
	return id || null;
}

export function isRssTextContentType(contentType?: string | null): boolean {
	const ct = (contentType ?? "").trim().toLowerCase();
	return ct.startsWith("text/");
}

export function isRssFootageFile(file: {
	provider?: string | null;
	contentType?: string | null;
	url?: string | null;
}): boolean {
	if (isRssTextContentType(file.contentType)) return false;
	if (file.provider === RSS_PROVIDER) return !!file.url?.trim();
	if (!file.url?.trim()) return false;
	return true;
}

/** Footage for clip ideas / CLIP_SRC. Keeps HighLevel rows that have no URL yet. */
export function isSelectedFootageFile(file: {
	provider?: string | null;
	contentType?: string | null;
	url?: string | null;
}): boolean {
	if (isRssTextContentType(file.contentType)) return false;
	if (file.provider === RSS_PROVIDER) return !!file.url?.trim();
	return true;
}
