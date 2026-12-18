/**
 * RSS feeds and websites on a pipeline that lives only in this browser
 * (`lpipe_*`): what a guest, or anyone on a local pipeline, gets in place of
 * the server's feed and website tables.
 *
 * Nothing here reaches a server of ours. A feed or page is read by the tab
 * (lib/rss/tab-fetch.ts: the desktop app, else a plain fetch that a site's
 * CORS headers must allow), parsed with the same code the server uses, and
 * kept in a store the caller supplies (IndexedDB in the editor, memory in
 * tests). Answers have the shapes the server routes give, so the Sources
 * sections read both the same way (router.ts).
 *
 * What differs from an account:
 * - In a browser tab, media is not copied anywhere: an item's or page's media
 *   is its own address on the site, played from there. In the desktop app the
 *   media is saved into the library folder and listed under "This computer"
 *   (`saveMedia`), a few files per check, as the server saves an account's
 *   into its storage.
 * - A page that needs JavaScript to show its content is marked failed: there
 *   is no machine to render it on.
 * - Nothing runs while no tab is open. A feed is checked when it is due and
 *   the Sources tab is on screen, or when "check now" is pressed.
 * - No limit on checks per day: the requests are the person's own.
 */

import { classifyMediaLink } from "@/lib/mcp/classify-media-link";
import { assignFirstSyncStatuses, classifyRssItem, shouldImportAsNew } from "@/lib/rss/classify-item";
import { discoverFeedHref, looksLikeFeed, looksLikeHtml, parseFeedXml } from "@/lib/rss/parse-feed";
import { nextDueAt, validateRssSchedule } from "@/lib/rss/schedule";
import { TAB_CANNOT_READ, type TabFetchOptions, type TabFetchResult, tabFetchTarget, upgradeClause, upgradePageUrl } from "@/lib/rss/tab-fetch";
import {
	DEFAULT_HISTORY_LIMIT,
	DEFAULT_TIME_SLOT,
	DEFAULT_TIMEZONE,
	MAX_FEEDS_PER_PIPELINE,
	MAX_HISTORY_LIMIT,
	MEDIA_IMPORTS_PER_TICK,
	feedMaxBytes,
	parseFeedMaxMb,
	type ParsedRssItem,
	type RssCadence,
	type RssItemStatus,
	type RssScheduleInput,
} from "@/lib/rss/types";
import type { WebSourcesTransfer } from "@/lib/pipeline/bundle/web-sources";
import { extractPage, isJsShell, sameSite, sitemapLocs } from "@/lib/website/extract";
import { canonicalPageUrl, siteHostKey } from "@/lib/website/page-url";
import {
	MAX_PAGES_PER_SOURCE,
	MAX_WEBSITES_PER_PIPELINE,
	type WebsiteAssetKind,
	type WebsiteMode,
	type WebsitePageStatus,
	websiteMediaFileId,
} from "@/lib/website/types";

export const LOCAL_FEED_PREFIX = "lrss_";
export const LOCAL_SITE_PREFIX = "lweb_";
const LOCAL_ITEM_PREFIX = "lrssi_";
const LOCAL_PAGE_PREFIX = "lwebp_";

export function isLocalFeedId(id: string | null | undefined): boolean {
	return typeof id === "string" && id.startsWith(LOCAL_FEED_PREFIX);
}
export function isLocalSiteId(id: string | null | undefined): boolean {
	return typeof id === "string" && id.startsWith(LOCAL_SITE_PREFIX);
}

/** A refusal with the HTTP status the server route would have used. */
export class LocalSourceError extends Error {
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = "LocalSourceError";
		this.status = status;
	}
}

export interface LocalFeedRow {
	id: string;
	pipelineId: string;
	url: string;
	title: string | null;
	timezone: string;
	cadence: RssCadence;
	timeSlots: string[];
	activeDays: number[];
	monthDay: number | null;
	anchorAt: string | null;
	historyLimit: number;
	/** Largest feed document read, in MB. Absent on a feed saved before the setting. */
	maxFeedMb?: number;
	etag: string | null;
	lastModified: string | null;
	pausedAt: string | null;
	firstSyncAt: string | null;
	lastSeenPublishedAt: string | null;
	lastCheckedAt: string | null;
	nextDueAt: string | null;
	lastError: string | null;
	createdAt: string;
}

export interface LocalFeedItemRow {
	id: string;
	feedId: string;
	guid: string;
	title: string | null;
	itemUrl: string | null;
	publishedAt: string | null;
	enclosureUrl: string | null;
	enclosureType: string | null;
	/** The media file's own address on the site, when the item has one a player can open. */
	mediaUrl: string | null;
	/** The "This computer" file the desktop app saved the media as, once it has. */
	localFileId?: string | null;
	/** Why the last try to save it failed. */
	mediaCopyError?: string | null;
	bodyText: string | null;
	status: RssItemStatus;
	skipReason: string | null;
	createdAt: string;
}

export interface LocalSiteRow {
	id: string;
	pipelineId: string;
	url: string;
	title: string | null;
	mode: WebsiteMode;
	lastCheckedAt: string | null;
	lastError: string | null;
	createdAt: string;
}

export interface LocalPageAsset {
	kind: WebsiteAssetKind;
	/** The file's own address on the site. */
	url: string;
	contentType: string | null;
	/** The "This computer" file the desktop app saved it as, once it has. */
	localFileId?: string | null;
	/** Why the last try to save it failed. */
	mediaCopyError?: string | null;
}

export interface LocalPageRow {
	id: string;
	siteId: string;
	url: string;
	title: string | null;
	bodyText: string | null;
	etag: string | null;
	lastModified: string | null;
	status: WebsitePageStatus;
	error: string | null;
	assets: LocalPageAsset[];
	position: number;
}

export type LocalStoreName = "feeds" | "items" | "sites" | "pages";

/** Where the rows are kept. Small sets: callers filter what `all` returns. */
export interface LocalWebStore {
	all<T>(store: LocalStoreName): Promise<T[]>;
	get<T>(store: LocalStoreName, id: string): Promise<T | null>;
	put<T extends { id: string }>(store: LocalStoreName, row: T): Promise<void>;
	del(store: LocalStoreName, id: string): Promise<void>;
}

export interface LocalWebDeps {
	store: LocalWebStore;
	/** Reads a public address from this tab. lib/rss/tab-fetch.ts in the editor. */
	fetchDoc: (url: string, opts?: TabFetchOptions) => Promise<TabFetchResult>;
	now?: () => Date;
	newId?: (prefix: string) => string;
	/**
	 * Save a media file onto this computer and list it under "This computer",
	 * answering that file's id. Only the desktop app can (a tab has nowhere to
	 * put a file it may not even read); absent, media stays on its site.
	 */
	saveMedia?: (url: string, opts: { name: string; folder: string }) => Promise<{ localFileId: string } | { error: string }>;
	/** After a feed or website is deleted, so its selected files can leave the pipeline. */
	afterDelete?: (kind: "feed" | "site", pipelineId: string, id: string) => Promise<void> | void;
}

/** Rows in memory, for tests. */
export function memoryWebStore(): LocalWebStore {
	const data: Record<LocalStoreName, Map<string, unknown>> = {
		feeds: new Map(),
		items: new Map(),
		sites: new Map(),
		pages: new Map(),
	};
	const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
	return {
		all: async <T>(store: LocalStoreName) => [...data[store].values()].map((v) => copy(v as T)),
		get: async <T>(store: LocalStoreName, id: string) => (data[store].has(id) ? copy(data[store].get(id) as T) : null),
		put: async (store, row) => {
			data[store].set(row.id, copy(row));
		},
		del: async (store, id) => {
			data[store].delete(id);
		},
	};
}

function nowOf(deps: LocalWebDeps): Date {
	return deps.now ? deps.now() : new Date();
}

function idOf(deps: LocalWebDeps, prefix: string): string {
	if (deps.newId) return deps.newId(prefix);
	const rand =
		typeof crypto !== "undefined" && "randomUUID" in crypto
			? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
			: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
	return `${prefix}${rand}`;
}

/** A public http(s) address, in the words the server routes use. */
function publicUrl(raw: string): URL {
	const target = tabFetchTarget(raw.trim());
	if ("error" in target) throw new LocalSourceError(target.error, 422);
	return target.url;
}

/**
 * Why a read failed, for the person. A site that does not let a tab read it
 * is not broken: the desktop app can read it, and so can a paid account's
 * server. The address is our upgrade page; the editor shows it as a link
 * (packages/actioneditor-editor/editor/SourceErrorText.tsx).
 */
export { upgradePageUrl };

export function localFetchError(what: "feed" | "page", fetched: TabFetchResult): string {
	if (fetched.error && fetched.error !== TAB_CANNOT_READ) return fetched.error;
	return `Your browser could not read this ${what}: the site does not allow it. Use the Action Editor desktop app, which can read any public ${what}${upgradeClause(`, or log in and upgrade at ${upgradePageUrl()} so our servers read it for you`)}.`;
}

// ─── RSS feeds ───────────────────────────────────────────────────────────────

function scheduleOf(feed: LocalFeedRow): RssScheduleInput {
	return {
		cadence: feed.cadence,
		timeSlots: feed.timeSlots,
		timezone: feed.timezone,
		activeDays: feed.activeDays,
		monthDay: feed.monthDay,
		anchorAt: feed.anchorAt,
		pausedAt: null,
	};
}

function scheduleFromBody(body: Record<string, unknown>, existing?: LocalFeedRow): RssScheduleInput {
	try {
		return validateRssSchedule({
			cadence: (body.cadence as RssCadence) ?? existing?.cadence ?? "daily",
			timeSlots: Array.isArray(body.timeSlots) ? (body.timeSlots as string[]) : (existing?.timeSlots ?? [DEFAULT_TIME_SLOT]),
			timezone: typeof body.timezone === "string" && body.timezone.trim() ? body.timezone.trim() : (existing?.timezone ?? DEFAULT_TIMEZONE),
			activeDays: Array.isArray(body.activeDays) ? (body.activeDays as number[]) : (existing?.activeDays ?? []),
			monthDay: typeof body.monthDay === "number" ? body.monthDay : (existing?.monthDay ?? null),
			anchorAt: typeof body.anchorAt === "string" ? body.anchorAt : (existing?.anchorAt ?? null),
			pausedAt: null,
		});
	} catch (e) {
		throw new LocalSourceError(e instanceof Error ? e.message : String(e), 400);
	}
}

function historyLimitOf(raw: unknown, fallback = DEFAULT_HISTORY_LIMIT): number {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(0, Math.min(MAX_HISTORY_LIMIT, Math.floor(n)));
}

async function feedsOf(deps: LocalWebDeps, pipelineId: string): Promise<LocalFeedRow[]> {
	const rows = await deps.store.all<LocalFeedRow>("feeds");
	return rows.filter((f) => f.pipelineId === pipelineId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

async function itemsOf(deps: LocalWebDeps, feedId: string): Promise<LocalFeedItemRow[]> {
	const rows = await deps.store.all<LocalFeedItemRow>("items");
	return rows.filter((i) => i.feedId === feedId);
}

/** The shape `serializeFeed` gives (lib/rss/feeds.ts). */
export function serializeLocalFeed(feed: LocalFeedRow, counts: { pendingCount?: number; itemCount?: number } = {}) {
	return {
		id: feed.id,
		pipelineId: feed.pipelineId,
		url: feed.url,
		title: feed.title,
		timezone: feed.timezone,
		cadence: feed.cadence,
		timeSlots: feed.timeSlots,
		activeDays: feed.activeDays,
		monthDay: feed.monthDay,
		anchorAt: feed.anchorAt,
		historyLimit: feed.historyLimit,
		maxFeedMb: parseFeedMaxMb(feed.maxFeedMb),
		paused: !!feed.pausedAt,
		pausedAt: feed.pausedAt,
		catchUpRequestedAt: null,
		firstSyncAt: feed.firstSyncAt,
		lastCheckedAt: feed.lastCheckedAt,
		nextDueAt: feed.nextDueAt,
		lastFetchVia: feed.lastCheckedAt ? ("browser" as const) : null,
		lastError: feed.lastError,
		pendingCount: counts.pendingCount ?? 0,
		itemCount: counts.itemCount ?? 0,
	};
}

/** The shape the items route gives. `hostedUrl` is the media's own address. */
export function serializeLocalItem(item: LocalFeedItemRow) {
	const body = (item.bodyText ?? "").trim();
	return {
		id: item.id,
		guid: item.guid,
		title: item.title,
		itemUrl: item.itemUrl,
		publishedAt: item.publishedAt,
		enclosureUrl: item.enclosureUrl,
		enclosureType: item.enclosureType,
		status: item.status,
		skipReason: item.skipReason,
		hostedUrl: item.status === "ingested" ? item.mediaUrl : null,
		localFileId: item.localFileId ?? null,
		mediaCopyError: item.localFileId ? null : (item.mediaCopyError ?? null),
		mediaItemId: null,
		hasText: item.status === "ingested" && (body.length > 0 || (item.title ?? "").trim().length > 0),
		bodyPreview: body.slice(0, 280),
	};
}

export async function listLocalFeeds(deps: LocalWebDeps, pipelineId: string) {
	const feeds = await feedsOf(deps, pipelineId);
	const items = await deps.store.all<LocalFeedItemRow>("items");
	return feeds.map((feed) => {
		const own = items.filter((i) => i.feedId === feed.id);
		return serializeLocalFeed(feed, { itemCount: own.length, pendingCount: own.filter((i) => i.status === "pending").length });
	});
}

async function feedOrThrow(deps: LocalWebDeps, id: string): Promise<LocalFeedRow> {
	const feed = await deps.store.get<LocalFeedRow>("feeds", id);
	if (!feed) throw new LocalSourceError("Feed not found", 404);
	return feed;
}

/** Media files saved onto this computer in one feed check, as the server imports a few per check. */
export const LOCAL_MEDIA_COPIES_PER_CHECK = MEDIA_IMPORTS_PER_TICK;
/** Media files saved in one read of a website. */
export const LOCAL_PAGE_MEDIA_COPIES = 8;

export interface LocalCheckResult {
	ok: boolean;
	/** Media files saved onto this computer in this check (desktop app only). */
	savedHere?: number;
	notModified?: boolean;
	title: string | null;
	discovered: number;
	pending: number;
	imported: number;
	skipped: number;
	failed: number;
}

/**
 * The item's media file, when its address or its enclosure type says it is
 * one. The server takes any reachable address and lets the file's content
 * type decide; nothing is fetched here, so an article's own link, which says
 * neither, is not media.
 */
function localMediaUrl(item: ParsedRssItem): string | null {
	const candidates: Array<[string | null, string | null]> = [
		[item.enclosureUrl, item.enclosureType],
		[item.link || null, null],
	];
	for (const [url, type] of candidates) {
		if (!url) continue;
		const cls = classifyMediaLink(url);
		if (!cls.ingestible) continue;
		if (cls.mediaType || /^(audio|video|image)\//i.test(type ?? "")) return cls.fetchUrl;
	}
	return null;
}

/** What one parsed item is kept as: nothing is imported, so it is ready or skipped at once. */
function itemRowFrom(deps: LocalWebDeps, feedId: string, item: ParsedRssItem, keep: boolean, at: string): LocalFeedItemRow {
	const cls = classifyRssItem(item);
	const mediaUrl = localMediaUrl(item);
	let status: RssItemStatus = keep ? "ingested" : "skipped_history";
	let skipReason: string | null = null;
	if (keep && !mediaUrl && !cls.hasText) {
		status = "skipped";
		skipReason = cls.skipReason ?? "No media file or article text";
	}
	return {
		id: idOf(deps, LOCAL_ITEM_PREFIX),
		feedId,
		guid: item.guid,
		title: item.title || null,
		itemUrl: item.link || null,
		publishedAt: item.publishedAt,
		enclosureUrl: item.enclosureUrl,
		enclosureType: item.enclosureType,
		mediaUrl,
		bodyText: item.bodyText || null,
		status,
		skipReason,
		createdAt: at,
	};
}

/**
 * Save the media of the feed's kept items onto this computer, newest first,
 * a few per check; items whose last try failed come after those not tried.
 * Does nothing where there is no `saveMedia` (a browser tab).
 */
async function saveFeedMedia(deps: LocalWebDeps, feed: Pick<LocalFeedRow, "id" | "title" | "url">): Promise<number> {
	if (!deps.saveMedia) return 0;
	const waiting = (await itemsOf(deps, feed.id)).filter((i) => i.status === "ingested" && i.mediaUrl && !i.localFileId);
	const when = (i: LocalFeedItemRow) => (i.publishedAt ? Date.parse(i.publishedAt) : 0);
	waiting.sort((a, b) => Number(!!a.mediaCopyError) - Number(!!b.mediaCopyError) || when(b) - when(a));
	const folder = feed.title || new URL(feed.url).hostname;
	let saved = 0;
	for (const item of waiting.slice(0, LOCAL_MEDIA_COPIES_PER_CHECK)) {
		const result = await deps.saveMedia(item.mediaUrl as string, { name: item.title || "RSS media", folder }).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
		if ("localFileId" in result) {
			saved++;
			await deps.store.put("items", { ...item, localFileId: result.localFileId, mediaCopyError: null });
		} else {
			await deps.store.put("items", { ...item, mediaCopyError: result.error });
		}
	}
	return saved;
}

/**
 * Read the feed from this tab and keep what is new. The first read keeps the
 * newest `historyLimit` items and marks the rest as history; later reads keep
 * items published since the last one. A failure is written on the feed
 * (`lastError`) and thrown.
 */
export async function checkLocalFeed(deps: LocalWebDeps, id: string): Promise<LocalCheckResult> {
	const feed = await feedOrThrow(deps, id);
	if (feed.pausedAt) throw new LocalSourceError("Feed is paused", 409);
	const now = nowOf(deps);
	const at = now.toISOString();
	const nextDue = nextDueAt(scheduleOf(feed), now)?.toISOString() ?? feed.nextDueAt;

	const fail = async (message: string, status = 502): Promise<never> => {
		await deps.store.put("feeds", { ...feed, lastCheckedAt: at, lastError: message, nextDueAt: nextDue });
		throw new LocalSourceError(message, status);
	};

	const maxBytes = feedMaxBytes(feed.maxFeedMb);
	let fetched = await deps.fetchDoc(feed.url, { etag: feed.etag, lastModified: feed.lastModified, maxBytes });
	if (!fetched.ok) return fail(localFetchError("feed", fetched));
	if (!fetched.notModified && looksLikeHtml(fetched.body ?? "", fetched.contentType) && !looksLikeFeed(fetched.body ?? "")) {
		const href = discoverFeedHref(fetched.body ?? "", feed.url);
		if (!href) return fail("That page has no RSS or Atom feed link", 422);
		fetched = await deps.fetchDoc(href, { maxBytes });
		if (!fetched.ok) return fail(localFetchError("feed", fetched));
	}

	if (fetched.notModified) {
		await deps.store.put("feeds", {
			...feed,
			lastCheckedAt: at,
			lastError: null,
			nextDueAt: nextDue,
			etag: fetched.etag ?? feed.etag,
			lastModified: fetched.lastModified ?? feed.lastModified,
		});
		// Nothing new, but media of earlier items may still be waiting its turn.
		const savedHere = await saveFeedMedia(deps, feed);
		return { ok: true, notModified: true, title: feed.title, discovered: 0, pending: 0, imported: 0, skipped: 0, failed: 0, savedHere };
	}

	let parsed: ReturnType<typeof parseFeedXml>;
	try {
		parsed = parseFeedXml(fetched.body ?? "");
	} catch (e) {
		return fail(e instanceof Error ? e.message : "That is not an RSS or Atom feed", 422);
	}

	const isFirstSync = !feed.firstSyncAt;
	const existing = new Map((await itemsOf(deps, feed.id)).map((i) => [i.guid, i.status as string]));
	const first = isFirstSync ? assignFirstSyncStatuses(parsed.items, feed.historyLimit) : null;
	let newest = feed.lastSeenPublishedAt;
	let imported = 0;
	let skipped = 0;
	let discovered = 0;
	for (let i = 0; i < parsed.items.length; i++) {
		const item = parsed.items[i];
		if (item.publishedAt && (!newest || Date.parse(item.publishedAt) > Date.parse(newest))) newest = item.publishedAt;
		const prior = existing.get(item.guid);
		if (isFirstSync) {
			if (prior) continue;
		} else if (
			!shouldImportAsNew({
				alreadyStored: !!prior,
				previousStatus: prior,
				publishedAt: item.publishedAt,
				lastSeenPublishedAt: feed.lastSeenPublishedAt,
				isFirstSync: false,
			})
		) {
			continue;
		}
		const keep = first ? first[i].firstStatus === "pending" : true;
		const row = itemRowFrom(deps, feed.id, item, keep, at);
		await deps.store.put("items", row);
		existing.set(item.guid, row.status);
		discovered++;
		if (row.status === "ingested") imported++;
		else if (row.status === "skipped") skipped++;
	}

	const title = feed.title || parsed.title || null;
	await deps.store.put("feeds", {
		...feed,
		title,
		lastCheckedAt: at,
		lastError: null,
		firstSyncAt: feed.firstSyncAt ?? at,
		lastSeenPublishedAt: newest,
		etag: fetched.etag ?? feed.etag,
		lastModified: fetched.lastModified ?? feed.lastModified,
		nextDueAt: nextDue,
	});
	const savedHere = await saveFeedMedia(deps, { id: feed.id, title, url: feed.url });
	return { ok: true, title, discovered, pending: 0, imported, skipped, failed: 0, savedHere };
}

export async function createLocalFeed(deps: LocalWebDeps, body: Record<string, unknown>) {
	const pipelineId = String(body.pipelineId ?? "");
	const rawUrl = String(body.url ?? "").trim();
	if (!pipelineId || !rawUrl) throw new LocalSourceError("pipelineId and url are required", 400);
	const url = publicUrl(rawUrl).toString();
	const feeds = await feedsOf(deps, pipelineId);
	if (feeds.length >= MAX_FEEDS_PER_PIPELINE) throw new LocalSourceError(`This pipeline already has ${MAX_FEEDS_PER_PIPELINE} RSS feeds`, 400);
	if (feeds.some((f) => f.url === url)) throw new LocalSourceError("This feed is already on the pipeline", 409);
	const schedule = scheduleFromBody(body);
	const at = nowOf(deps).toISOString();
	const feed: LocalFeedRow = {
		id: idOf(deps, LOCAL_FEED_PREFIX),
		pipelineId,
		url,
		title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : null,
		timezone: schedule.timezone,
		cadence: schedule.cadence,
		timeSlots: schedule.timeSlots,
		activeDays: schedule.activeDays,
		monthDay: schedule.monthDay,
		anchorAt: schedule.anchorAt,
		historyLimit: historyLimitOf(body.historyLimit),
		maxFeedMb: parseFeedMaxMb(body.maxFeedMb),
		etag: null,
		lastModified: null,
		pausedAt: null,
		firstSyncAt: null,
		lastSeenPublishedAt: null,
		lastCheckedAt: null,
		nextDueAt: at,
		lastError: null,
		createdAt: at,
	};
	await deps.store.put("feeds", feed);
	let check: LocalCheckResult | null = null;
	let error: string | null = null;
	try {
		check = await checkLocalFeed(deps, feed.id);
	} catch (e) {
		error = e instanceof Error ? e.message : String(e);
	}
	const latest = (await deps.store.get<LocalFeedRow>("feeds", feed.id)) ?? feed;
	return { feed: serializeLocalFeed(latest), check, via: "browser" as const, error };
}

export async function updateLocalFeed(deps: LocalWebDeps, id: string, body: Record<string, unknown>) {
	const feed = await feedOrThrow(deps, id);
	const now = nowOf(deps);
	const next: LocalFeedRow = { ...feed };
	if (typeof body.title === "string") next.title = body.title.trim() || null;
	if (body.cadence || body.timeSlots || body.timezone || body.activeDays || body.monthDay || body.anchorAt) {
		const schedule = scheduleFromBody(body, feed);
		next.cadence = schedule.cadence;
		next.timeSlots = schedule.timeSlots;
		next.timezone = schedule.timezone;
		next.activeDays = schedule.activeDays;
		next.monthDay = schedule.monthDay;
		next.anchorAt = schedule.anchorAt;
		if (!feed.pausedAt && body.paused !== true) next.nextDueAt = nextDueAt(scheduleOf(next), now)?.toISOString() ?? null;
	}
	if (typeof body.historyLimit === "number") next.historyLimit = historyLimitOf(body.historyLimit);
	if (typeof body.maxFeedMb === "number") next.maxFeedMb = parseFeedMaxMb(body.maxFeedMb);
	if (body.paused === true && !feed.pausedAt) {
		next.pausedAt = now.toISOString();
		next.nextDueAt = null;
	}
	const resumed = body.paused === false && !!feed.pausedAt;
	if (resumed) {
		next.pausedAt = null;
		next.nextDueAt = nextDueAt(scheduleOf(next), now)?.toISOString() ?? null;
	}
	await deps.store.put("feeds", next);
	let check: LocalCheckResult | null = null;
	let error: string | null = null;
	if (resumed) {
		try {
			check = await checkLocalFeed(deps, id);
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
	}
	const latest = (await deps.store.get<LocalFeedRow>("feeds", id)) ?? next;
	return { feed: serializeLocalFeed(latest), check, via: resumed ? ("browser" as const) : null, error };
}

export async function deleteLocalFeed(deps: LocalWebDeps, id: string): Promise<void> {
	const feed = await feedOrThrow(deps, id);
	for (const item of await itemsOf(deps, id)) await deps.store.del("items", item.id);
	await deps.store.del("feeds", id);
	await deps.afterDelete?.("feed", feed.pipelineId, id);
}

export async function listLocalFeedItems(deps: LocalWebDeps, feedId: string) {
	await feedOrThrow(deps, feedId);
	const items = await itemsOf(deps, feedId);
	items.sort((a, b) => (b.publishedAt ? Date.parse(b.publishedAt) : 0) - (a.publishedAt ? Date.parse(a.publishedAt) : 0));
	return items.slice(0, 200).map(serializeLocalItem);
}

export async function readLocalFeedItem(deps: LocalWebDeps, feedId: string, itemId: string) {
	const item = await deps.store.get<LocalFeedItemRow>("items", itemId);
	if (!item || item.feedId !== feedId) throw new LocalSourceError("Item not found", 404);
	return { ...serializeLocalItem(item), bodyText: item.bodyText ?? "" };
}

/**
 * Check every feed on the pipeline whose time has come. Failures stay on the
 * feed's row; the count is of feeds that were read.
 */
export async function checkDueLocalFeeds(deps: LocalWebDeps, pipelineId: string): Promise<number> {
	const now = nowOf(deps).getTime();
	let checked = 0;
	for (const feed of await feedsOf(deps, pipelineId)) {
		if (feed.pausedAt || !feed.nextDueAt || Date.parse(feed.nextDueAt) > now) continue;
		try {
			await checkLocalFeed(deps, feed.id);
			checked++;
		} catch {
			// The reason is on the feed (lastError), and its next time is set.
		}
	}
	return checked;
}

// ─── Websites ────────────────────────────────────────────────────────────────

async function sitesOf(deps: LocalWebDeps, pipelineId: string): Promise<LocalSiteRow[]> {
	const rows = await deps.store.all<LocalSiteRow>("sites");
	return rows.filter((s) => s.pipelineId === pipelineId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

async function pagesOf(deps: LocalWebDeps, siteId: string): Promise<LocalPageRow[]> {
	const rows = await deps.store.all<LocalPageRow>("pages");
	return rows.filter((p) => p.siteId === siteId).sort((a, b) => a.position - b.position);
}

async function siteOrThrow(deps: LocalWebDeps, id: string): Promise<LocalSiteRow> {
	const site = await deps.store.get<LocalSiteRow>("sites", id);
	if (!site) throw new LocalSourceError("Website not found", 404);
	return site;
}

/** The shape `serializeWebsiteSource` gives (lib/website/sources.ts). */
export function serializeLocalSite(site: LocalSiteRow, counts: { pageCount?: number; pendingCount?: number } = {}) {
	return {
		id: site.id,
		pipelineId: site.pipelineId,
		onPipeline: true,
		url: site.url,
		title: site.title,
		mode: site.mode,
		lastCheckedAt: site.lastCheckedAt,
		lastFetchVia: site.lastCheckedAt ? ("browser" as const) : null,
		lastError: site.lastError,
		scriptRendered: false,
		pageCount: counts.pageCount ?? 0,
		pendingCount: counts.pendingCount ?? 0,
	};
}

/** The shape `serializeWebsitePage` gives. An asset's `hostedUrl` is its own address on the site. */
export function serializeLocalPage(page: LocalPageRow) {
	const text = (page.bodyText ?? "").trim();
	return {
		id: page.id,
		url: page.url,
		title: page.title,
		status: page.status,
		error: page.error,
		scriptRendered: false,
		hasText: text.length > 0,
		bodyPreview: text.slice(0, 280),
		assets: page.assets.map((asset) => ({
			fileId: websiteMediaFileId(page.id, asset.url),
			kind: asset.kind,
			originalUrl: asset.url,
			hostedUrl: asset.url,
			localFileId: asset.localFileId ?? null,
			mediaCopyError: asset.localFileId ? null : (asset.mediaCopyError ?? null),
			contentType: asset.contentType,
			name: page.title || asset.kind,
		})),
	};
}

export async function listLocalSites(deps: LocalWebDeps, pipelineId: string) {
	const sites = await sitesOf(deps, pipelineId);
	const pages = await deps.store.all<LocalPageRow>("pages");
	return sites.map((site) => {
		const own = pages.filter((p) => p.siteId === site.id);
		return serializeLocalSite(site, { pageCount: own.length, pendingCount: own.filter((p) => p.status === "pending").length });
	});
}

/** The page at `rootUrl`, the same-site pages it links to, and those in its sitemap. */
export async function discoverLocalPages(deps: LocalWebDeps, rootUrl: string): Promise<{ title: string; pages: Array<{ url: string; title: string }>; scriptRendered: false }> {
	const start = publicUrl(rootUrl).toString();
	const fetched = await deps.fetchDoc(start);
	if (!fetched.ok) throw new LocalSourceError(localFetchError("page", fetched), 502);
	const extracted = extractPage(fetched.body ?? "", start);
	const root = canonicalPageUrl(start);
	const pages = [{ url: root, title: extracted.title || root }];
	const seen = new Set([root]);
	const push = (url: string) => {
		if (pages.length >= MAX_PAGES_PER_SOURCE) return;
		let canon: string;
		try {
			canon = canonicalPageUrl(url);
		} catch {
			return;
		}
		if (seen.has(canon) || !sameSite(canon, root)) return;
		seen.add(canon);
		pages.push({ url: canon, title: canon });
	};
	for (const link of extracted.links) push(link);
	const sitemap = await deps.fetchDoc(`${new URL(root).origin}/sitemap.xml`).catch(() => null);
	// A missing sitemap is normal.
	if (sitemap?.ok && sitemap.body) for (const loc of sitemapLocs(sitemap.body, root)) push(loc);
	return { title: extracted.title || root, pages, scriptRendered: false };
}

/** The root and the same-site extras, in one spelling each, capped. */
export function resolveLocalPageUrls(rootRaw: string, extras: string[], mode: WebsiteMode): string[] {
	const root = publicUrl(rootRaw);
	const rootKey = siteHostKey(root.hostname);
	const urls: string[] = [];
	const push = (value: string) => {
		if (urls.length < MAX_PAGES_PER_SOURCE && !urls.includes(value)) urls.push(value);
	};
	push(canonicalPageUrl(root.toString()));
	if (mode === "page") return urls;
	for (const extra of extras) {
		const trimmed = extra.trim();
		if (!trimmed) continue;
		let canon: string;
		try {
			canon = canonicalPageUrl(trimmed, root.toString());
		} catch {
			throw new LocalSourceError("Not a valid URL", 422);
		}
		const page = publicUrl(canon);
		if (siteHostKey(page.hostname) !== rootKey) throw new LocalSourceError("Pages must stay on the same site as the root URL", 422);
		push(canonicalPageUrl(page.toString()));
	}
	return urls;
}

function assetsOf(extracted: ReturnType<typeof extractPage>): LocalPageAsset[] {
	const out: LocalPageAsset[] = [];
	const add = (kind: WebsiteAssetKind, urls: string[]) => {
		for (const url of urls) {
			const cls = classifyMediaLink(url);
			out.push({ kind, url: cls.ingestible ? cls.fetchUrl : url, contentType: null });
		}
	};
	add("image", extracted.images);
	add("video", extracted.videos);
	add("audio", extracted.audios);
	return out;
}

/**
 * Save the media of the site's pages onto this computer: video and audio
 * before images, files not tried before those that failed, a few per read.
 * Does nothing where there is no `saveMedia` (a browser tab).
 */
async function saveSiteMedia(deps: LocalWebDeps, site: Pick<LocalSiteRow, "id" | "title" | "url">): Promise<number> {
	if (!deps.saveMedia) return 0;
	const folder = site.title || new URL(site.url).hostname;
	const rank = (a: LocalPageAsset) => (a.mediaCopyError ? 10 : 0) + (a.kind === "video" ? 0 : a.kind === "audio" ? 1 : 2);
	const waiting: Array<{ pageId: string; url: string; name: string; rank: number }> = [];
	for (const page of await pagesOf(deps, site.id)) {
		if (page.status !== "ingested") continue;
		for (const asset of page.assets) {
			if (!asset.localFileId) waiting.push({ pageId: page.id, url: asset.url, name: page.title || asset.kind, rank: rank(asset) });
		}
	}
	waiting.sort((a, b) => a.rank - b.rank);
	let saved = 0;
	for (const want of waiting.slice(0, LOCAL_PAGE_MEDIA_COPIES)) {
		const result = await deps.saveMedia(want.url, { name: want.name, folder }).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
		// Read the page again: an earlier save in this loop may have written it.
		const page = await deps.store.get<LocalPageRow>("pages", want.pageId);
		if (!page) continue;
		if ("localFileId" in result) saved++;
		await deps.store.put("pages", {
			...page,
			assets: page.assets.map((a) =>
				a.url !== want.url ? a : "localFileId" in result ? { ...a, localFileId: result.localFileId, mediaCopyError: null } : { ...a, mediaCopyError: result.error },
			),
		});
	}
	return saved;
}

export interface LocalRefreshResult {
	ok: boolean;
	/** Media files saved onto this computer in this read (desktop app only). */
	savedHere?: number;
	pages: number;
	ingested: number;
	failed: number;
	unchanged: number;
}

/** Read every page of the site from this tab and keep its text and the addresses of its media. */
export async function refreshLocalSite(deps: LocalWebDeps, id: string): Promise<LocalRefreshResult> {
	const site = await siteOrThrow(deps, id);
	const pages = await pagesOf(deps, id);
	if (pages.length === 0) throw new LocalSourceError("This website has no pages", 400);
	let ingested = 0;
	let failed = 0;
	let unchanged = 0;
	let firstError: string | null = null;
	for (const page of pages) {
		const fetched = await deps.fetchDoc(page.url, { etag: page.etag, lastModified: page.lastModified });
		if (!fetched.ok) {
			const error = localFetchError("page", fetched);
			firstError ??= error;
			failed++;
			// A page read before keeps what it had; only its error is new.
			await deps.store.put("pages", { ...page, status: page.bodyText ? page.status : "failed", error });
			continue;
		}
		if (fetched.notModified) {
			unchanged++;
			await deps.store.put("pages", { ...page, error: null });
			continue;
		}
		const extracted = extractPage(fetched.body ?? "", page.url);
		if (isJsShell(extracted)) {
			const error = "This page needs JavaScript to show its content, which cannot be run here";
			firstError ??= error;
			failed++;
			await deps.store.put("pages", { ...page, status: "failed", error });
			continue;
		}
		ingested++;
		await deps.store.put("pages", {
			...page,
			title: extracted.title || page.title,
			bodyText: extracted.text || null,
			etag: fetched.etag ?? null,
			lastModified: fetched.lastModified ?? null,
			status: "ingested",
			error: null,
			// A file already saved here stays saved when the page is read again.
			assets: assetsOf(extracted).map((asset) => {
				const before = page.assets.find((a) => a.url === asset.url);
				return before ? { ...asset, localFileId: before.localFileId ?? null, mediaCopyError: before.mediaCopyError ?? null } : asset;
			}),
		});
	}
	const savedHere = await saveSiteMedia(deps, site);
	const first = (await pagesOf(deps, id))[0];
	await deps.store.put("sites", {
		...site,
		title: site.title || first?.title || null,
		lastCheckedAt: nowOf(deps).toISOString(),
		lastError: ingested + unchanged === 0 ? firstError : null,
	});
	return { ok: ingested + unchanged > 0, pages: pages.length, ingested, failed, unchanged, savedHere };
}

export async function createLocalSite(deps: LocalWebDeps, body: Record<string, unknown>) {
	const pipelineId = String(body.pipelineId ?? "");
	const rawUrl = String(body.url ?? "").trim();
	if (!pipelineId || !rawUrl) throw new LocalSourceError("pipelineId and url are required", 400);
	const mode: WebsiteMode = body.mode === "pages" || body.mode === "discover" ? body.mode : "page";
	const sites = await sitesOf(deps, pipelineId);
	if (sites.length >= MAX_WEBSITES_PER_PIPELINE) throw new LocalSourceError(`This pipeline already has ${MAX_WEBSITES_PER_PIPELINE} websites`, 400);

	let extras = Array.isArray(body.pageUrls) ? body.pageUrls.map((v) => String(v ?? "").trim()).filter(Boolean) : [];
	let title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : null;
	if (mode === "discover" && extras.length === 0) {
		const found = await discoverLocalPages(deps, rawUrl);
		title ??= found.title;
		const root = canonicalPageUrl(publicUrl(rawUrl).toString());
		extras = found.pages.map((p) => p.url).filter((url) => url !== root);
	}
	const pageUrls = resolveLocalPageUrls(rawUrl, extras, mode === "page" ? "page" : "pages");
	if (sites.some((s) => s.url === pageUrls[0])) throw new LocalSourceError("This website is already on the pipeline", 409);

	const at = nowOf(deps).toISOString();
	const site: LocalSiteRow = { id: idOf(deps, LOCAL_SITE_PREFIX), pipelineId, url: pageUrls[0], title, mode, lastCheckedAt: null, lastError: null, createdAt: at };
	await deps.store.put("sites", site);
	for (let i = 0; i < pageUrls.length; i++) {
		const page: LocalPageRow = {
			id: idOf(deps, LOCAL_PAGE_PREFIX),
			siteId: site.id,
			url: pageUrls[i],
			title: null,
			bodyText: null,
			etag: null,
			lastModified: null,
			status: "pending",
			error: null,
			assets: [],
			position: i,
		};
		await deps.store.put("pages", page);
	}
	const result = await refreshLocalSite(deps, site.id);
	const latest = (await deps.store.get<LocalSiteRow>("sites", site.id)) ?? site;
	const pages = await pagesOf(deps, site.id);
	return {
		website: serializeLocalSite(latest, { pageCount: pages.length, pendingCount: pages.filter((p) => p.status === "pending").length }),
		result,
		via: "browser" as const,
		error: latest.lastError,
	};
}

export async function listLocalSitePages(deps: LocalWebDeps, siteId: string) {
	await siteOrThrow(deps, siteId);
	return (await pagesOf(deps, siteId)).map(serializeLocalPage);
}

export async function readLocalSitePage(deps: LocalWebDeps, siteId: string, pageId: string) {
	const page = await deps.store.get<LocalPageRow>("pages", pageId);
	if (!page || page.siteId !== siteId) throw new LocalSourceError("Page not found", 404);
	return { ...serializeLocalPage(page), bodyText: page.bodyText ?? "" };
}

export async function deleteLocalSite(deps: LocalWebDeps, id: string): Promise<void> {
	const site = await siteOrThrow(deps, id);
	for (const page of await pagesOf(deps, id)) await deps.store.del("pages", page.id);
	await deps.store.del("sites", id);
	await deps.afterDelete?.("site", site.pipelineId, id);
}

/** Everything a deleted pipeline leaves behind. */
export async function deleteLocalWebSourcesOf(deps: LocalWebDeps, pipelineId: string): Promise<void> {
	const quiet = { ...deps, afterDelete: undefined };
	for (const feed of await feedsOf(deps, pipelineId)) await deleteLocalFeed(quiet, feed.id);
	for (const site of await sitesOf(deps, pipelineId)) await deleteLocalSite(quiet, site.id);
}

/* ------------------------------------------------------------------ */
/*  Moving a pipeline (lib/pipeline/bundle/web-sources.ts)             */
/* ------------------------------------------------------------------ */

/** The pipeline's feeds with every item they kept, and its sites with their pages, as they travel. */
export async function localWebSourcesOf(deps: LocalWebDeps, pipelineId: string): Promise<WebSourcesTransfer> {
	const out: WebSourcesTransfer = { feeds: [], sites: [] };
	for (const feed of await feedsOf(deps, pipelineId)) {
		const items = (await itemsOf(deps, feed.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
		out.feeds.push({
			id: feed.id,
			url: feed.url,
			title: feed.title,
			timezone: feed.timezone,
			cadence: feed.cadence,
			timeSlots: feed.timeSlots,
			activeDays: feed.activeDays,
			monthDay: feed.monthDay,
			anchorAt: feed.anchorAt,
			historyLimit: feed.historyLimit,
			maxFeedMb: feed.maxFeedMb ?? null,
			pausedAt: feed.pausedAt,
			firstSyncAt: feed.firstSyncAt,
			lastSeenPublishedAt: feed.lastSeenPublishedAt,
			items: items.map((i) => ({
				id: i.id,
				guid: i.guid,
				title: i.title,
				itemUrl: i.itemUrl,
				publishedAt: i.publishedAt,
				enclosureUrl: i.enclosureUrl,
				enclosureType: i.enclosureType,
				mediaUrl: i.mediaUrl,
				bodyText: i.bodyText,
				status: i.status,
				skipReason: i.skipReason,
				createdAt: i.createdAt,
				...(i.localFileId ? { localFileId: i.localFileId } : {}),
			})),
		});
	}
	for (const site of await sitesOf(deps, pipelineId)) {
		const pages = (await pagesOf(deps, site.id)).sort((a, b) => a.position - b.position);
		out.sites.push({
			id: site.id,
			url: site.url,
			title: site.title,
			mode: site.mode,
			pages: pages.map((p) => ({
				id: p.id,
				url: p.url,
				title: p.title,
				bodyText: p.bodyText,
				status: p.status,
				error: p.error,
				assets: p.assets.map((a) => ({ kind: a.kind, url: a.url, contentType: a.contentType, ...(a.localFileId ? { localFileId: a.localFileId } : {}) })),
			})),
		});
	}
	return out;
}

/**
 * Save travelling feeds and sites on a pipeline in this browser, each under
 * a new id, every item and page kept. `localFiles` gives the This computer
 * file a saved media copy became here; one not in it is forgotten.
 */
export async function writeLocalWebSources(
	deps: LocalWebDeps,
	pipelineId: string,
	data: WebSourcesTransfer,
	localFiles: Map<string, string> = new Map(),
): Promise<{ feeds: Array<[string, string]>; items: Array<[string, string]>; sites: Array<[string, string]>; pages: Array<[string, string]> }> {
	const out = { feeds: [] as Array<[string, string]>, items: [] as Array<[string, string]>, sites: [] as Array<[string, string]>, pages: [] as Array<[string, string]> };
	const at = nowOf(deps).toISOString();
	const copied = (id: string | null | undefined) => (id ? (localFiles.get(id) ?? null) : null);
	for (const feed of data.feeds) {
		const id = idOf(deps, LOCAL_FEED_PREFIX);
		const row: LocalFeedRow = {
			id,
			pipelineId,
			url: feed.url,
			title: feed.title,
			timezone: feed.timezone,
			cadence: feed.cadence as RssCadence,
			timeSlots: feed.timeSlots,
			activeDays: feed.activeDays,
			monthDay: feed.monthDay,
			anchorAt: feed.anchorAt,
			historyLimit: feed.historyLimit,
			...(feed.maxFeedMb != null ? { maxFeedMb: feed.maxFeedMb } : {}),
			etag: null,
			lastModified: null,
			pausedAt: feed.pausedAt,
			firstSyncAt: feed.firstSyncAt ?? (feed.items.length ? at : null),
			lastSeenPublishedAt: feed.lastSeenPublishedAt,
			lastCheckedAt: null,
			nextDueAt: at,
			lastError: null,
			createdAt: at,
		};
		await deps.store.put("feeds", row);
		out.feeds.push([feed.id, id]);
		for (const item of feed.items) {
			const itemId = idOf(deps, LOCAL_ITEM_PREFIX);
			const localFileId = copied(item.localFileId);
			const itemRow: LocalFeedItemRow = {
				id: itemId,
				feedId: id,
				guid: item.guid,
				title: item.title,
				itemUrl: item.itemUrl,
				publishedAt: item.publishedAt,
				enclosureUrl: item.enclosureUrl,
				enclosureType: item.enclosureType,
				mediaUrl: item.mediaUrl,
				...(localFileId ? { localFileId } : {}),
				bodyText: item.bodyText,
				status: item.status,
				skipReason: item.skipReason,
				createdAt: item.createdAt ?? at,
			};
			await deps.store.put("items", itemRow);
			out.items.push([item.id, itemId]);
		}
	}
	for (const site of data.sites) {
		const id = idOf(deps, LOCAL_SITE_PREFIX);
		const row: LocalSiteRow = { id, pipelineId, url: site.url, title: site.title, mode: site.mode, lastCheckedAt: null, lastError: null, createdAt: at };
		await deps.store.put("sites", row);
		out.sites.push([site.id, id]);
		for (const [position, page] of site.pages.entries()) {
			const pageId = idOf(deps, LOCAL_PAGE_PREFIX);
			const pageRow: LocalPageRow = {
				id: pageId,
				siteId: id,
				url: page.url,
				title: page.title,
				bodyText: page.bodyText,
				etag: null,
				lastModified: null,
				status: page.status,
				error: page.error,
				assets: page.assets.map((a) => {
					const localFileId = copied(a.localFileId);
					return { kind: a.kind, url: a.url, contentType: a.contentType, ...(localFileId ? { localFileId } : {}) };
				}),
				position,
			};
			await deps.store.put("pages", pageRow);
			out.pages.push([page.id, pageId]);
		}
	}
	return out;
}
