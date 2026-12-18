/**
 * A pipeline's RSS feeds and websites as they travel with it: each feed with
 * every item it kept (old ones too, which the feed itself may no longer list),
 * each website with its pages' text. Pure: the browser fills it from
 * IndexedDB (services/pipeline-transfer.ts), the server from its tables
 * (web-import.ts), and a zip carries it as `web-sources.json`.
 *
 * Ticked items keep their ticks: a selection names its feed or site in
 * `sourceId` (`rss:<feed id>`, `web:<site id>`) and its item or page as the
 * head of `fileId` (`<item id>`, `<item id>:text`, `<page id>:text`,
 * `<page id>:media:<hash>`), so both are swapped for the new ids.
 */

import { selectedFileCompositeKey } from "@/lib/pipeline/selected-files";

export const WEB_SOURCES_JSON = "web-sources.json";

export interface TransferFeedItem {
	id: string;
	guid: string;
	title: string | null;
	itemUrl: string | null;
	publishedAt: string | null;
	enclosureUrl: string | null;
	enclosureType: string | null;
	mediaUrl: string | null;
	bodyText: string | null;
	status: "pending" | "ingested" | "skipped_history" | "skipped" | "failed";
	skipReason: string | null;
	createdAt: string | null;
	/** The This computer file the desktop app saved its media as. */
	localFileId?: string | null;
}

export interface TransferFeed {
	id: string;
	url: string;
	title: string | null;
	timezone: string;
	cadence: string;
	timeSlots: string[];
	activeDays: number[];
	monthDay: number | null;
	anchorAt: string | null;
	historyLimit: number;
	maxFeedMb?: number | null;
	pausedAt: string | null;
	firstSyncAt: string | null;
	lastSeenPublishedAt: string | null;
	items: TransferFeedItem[];
}

export interface TransferPageAsset {
	kind: "image" | "video" | "audio";
	url: string;
	contentType: string | null;
	localFileId?: string | null;
}

export interface TransferPage {
	id: string;
	url: string;
	title: string | null;
	bodyText: string | null;
	status: "pending" | "ingested" | "failed";
	error: string | null;
	assets: TransferPageAsset[];
}

export interface TransferSite {
	id: string;
	url: string;
	title: string | null;
	mode: "page" | "pages" | "discover";
	pages: TransferPage[];
}

export interface WebSourcesTransfer {
	feeds: TransferFeed[];
	sites: TransferSite[];
}

/** Old id → new id, for each kind. A missing entry means it did not come across. */
export interface WebIdMaps {
	feeds: Map<string, string>;
	items: Map<string, string>;
	sites: Map<string, string>;
	pages: Map<string, string>;
}

export const emptyWebSources = (): WebSourcesTransfer => ({ feeds: [], sites: [] });

export const hasWebSources = (w: WebSourcesTransfer | null | undefined): w is WebSourcesTransfer =>
	!!w && (w.feeds.length > 0 || w.sites.length > 0);

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const ITEM_STATUSES = new Set(["pending", "ingested", "skipped_history", "skipped", "failed"]);
const PAGE_STATUSES = new Set(["pending", "ingested", "failed"]);
const MODES = new Set(["page", "pages", "discover"]);
const KINDS = new Set(["image", "video", "audio"]);

/** The JSON a zip or a staged upload holds, checked field by field. Anything unreadable is dropped. */
export function readWebSources(raw: unknown): WebSourcesTransfer {
	const out = emptyWebSources();
	if (!raw || typeof raw !== "object") return out;
	const r = raw as { feeds?: unknown; sites?: unknown };
	for (const f of Array.isArray(r.feeds) ? r.feeds : []) {
		if (!f || typeof f !== "object") continue;
		const feed = f as Record<string, unknown>;
		const id = str(feed.id);
		const url = str(feed.url);
		if (!id || !url) continue;
		const items: TransferFeedItem[] = [];
		for (const i of Array.isArray(feed.items) ? feed.items : []) {
			if (!i || typeof i !== "object") continue;
			const item = i as Record<string, unknown>;
			const itemId = str(item.id);
			const guid = str(item.guid);
			if (!itemId || !guid) continue;
			items.push({
				id: itemId,
				guid,
				title: str(item.title),
				itemUrl: str(item.itemUrl),
				publishedAt: str(item.publishedAt),
				enclosureUrl: str(item.enclosureUrl),
				enclosureType: str(item.enclosureType),
				mediaUrl: str(item.mediaUrl),
				bodyText: str(item.bodyText),
				status: (ITEM_STATUSES.has(String(item.status)) ? item.status : "pending") as TransferFeedItem["status"],
				skipReason: str(item.skipReason),
				createdAt: str(item.createdAt),
				...(str(item.localFileId) ? { localFileId: str(item.localFileId) } : {}),
			});
		}
		out.feeds.push({
			id,
			url,
			title: str(feed.title),
			timezone: str(feed.timezone) ?? "UTC",
			cadence: str(feed.cadence) ?? "daily",
			timeSlots: Array.isArray(feed.timeSlots) ? feed.timeSlots.filter((s): s is string => typeof s === "string") : [],
			activeDays: Array.isArray(feed.activeDays) ? feed.activeDays.filter((d): d is number => typeof d === "number") : [],
			monthDay: typeof feed.monthDay === "number" ? feed.monthDay : null,
			anchorAt: str(feed.anchorAt),
			historyLimit: typeof feed.historyLimit === "number" ? feed.historyLimit : 10,
			maxFeedMb: typeof feed.maxFeedMb === "number" ? feed.maxFeedMb : null,
			pausedAt: str(feed.pausedAt),
			firstSyncAt: str(feed.firstSyncAt),
			lastSeenPublishedAt: str(feed.lastSeenPublishedAt),
			items,
		});
	}
	for (const s of Array.isArray(r.sites) ? r.sites : []) {
		if (!s || typeof s !== "object") continue;
		const site = s as Record<string, unknown>;
		const id = str(site.id);
		const url = str(site.url);
		if (!id || !url) continue;
		const pages: TransferPage[] = [];
		for (const p of Array.isArray(site.pages) ? site.pages : []) {
			if (!p || typeof p !== "object") continue;
			const page = p as Record<string, unknown>;
			const pageId = str(page.id);
			const pageUrl = str(page.url);
			if (!pageId || !pageUrl) continue;
			const assets: TransferPageAsset[] = [];
			for (const a of Array.isArray(page.assets) ? page.assets : []) {
				if (!a || typeof a !== "object") continue;
				const asset = a as Record<string, unknown>;
				const assetUrl = str(asset.url);
				if (!assetUrl || !KINDS.has(String(asset.kind))) continue;
				assets.push({
					kind: asset.kind as TransferPageAsset["kind"],
					url: assetUrl,
					contentType: str(asset.contentType),
					...(str(asset.localFileId) ? { localFileId: str(asset.localFileId) } : {}),
				});
			}
			pages.push({
				id: pageId,
				url: pageUrl,
				title: str(page.title),
				bodyText: str(page.bodyText),
				status: (PAGE_STATUSES.has(String(page.status)) ? page.status : "pending") as TransferPage["status"],
				error: str(page.error),
				assets,
			});
		}
		out.sites.push({
			id,
			url,
			title: str(site.title),
			mode: (MODES.has(String(site.mode)) ? site.mode : "pages") as TransferSite["mode"],
			pages,
		});
	}
	return out;
}

/** `rss:<id>` / `web:<id>` → which kind and which id; null for any other source. */
export function webSourceOf(sourceId: unknown): { kind: "feed" | "site"; id: string } | null {
	const s = typeof sourceId === "string" ? sourceId : "";
	if (s.startsWith("rss:") && s.length > 4) return { kind: "feed", id: s.slice(4) };
	if (s.startsWith("web:") && s.length > 4) return { kind: "site", id: s.slice(4) };
	return null;
}

/**
 * The ticked feed items and pages, moved onto the new ids: the map
 * remapPipelineSettings takes. A tick whose feed, site, item or page did not
 * come across maps to null and is dropped.
 */
export function webSelectionMap(
	settings: Record<string, unknown>,
	maps: WebIdMaps,
): Map<string, { key: string; value: Record<string, unknown> } | null> {
	const out = new Map<string, { key: string; value: Record<string, unknown> } | null>();
	const selected = settings.selectedFiles;
	if (!selected || typeof selected !== "object") return out;
	for (const [key, raw] of Object.entries(selected as Record<string, unknown>)) {
		if (!raw || typeof raw !== "object") continue;
		const value = raw as Record<string, unknown>;
		const where = webSourceOf(value.sourceId);
		if (!where) continue;
		const newSource = where.kind === "feed" ? maps.feeds.get(where.id) : maps.sites.get(where.id);
		const fileId = String(value.fileId ?? "");
		const cut = fileId.indexOf(":");
		const head = cut < 0 ? fileId : fileId.slice(0, cut);
		const rest = cut < 0 ? "" : fileId.slice(cut);
		const newHead = where.kind === "feed" ? maps.items.get(head) : maps.pages.get(head);
		if (!newSource || !newHead) {
			out.set(key, null);
			continue;
		}
		const sourceId = `${where.kind === "feed" ? "rss" : "web"}:${newSource}`;
		const newFileId = `${newHead}${rest}`;
		// The media's address (the site's own, or a hosted copy) stays valid.
		out.set(key, { key: selectedFileCompositeKey(sourceId, newFileId), value: { ...value, sourceId, fileId: newFileId } });
	}
	return out;
}

/** Feeds and sites' own item/page ids, for the selection map, when new rows are made with known ids. */
export function webIdMapsFrom(pairs: {
	feeds?: Array<[string, string]>;
	items?: Array<[string, string]>;
	sites?: Array<[string, string]>;
	pages?: Array<[string, string]>;
}): WebIdMaps {
	return {
		feeds: new Map(pairs.feeds ?? []),
		items: new Map(pairs.items ?? []),
		sites: new Map(pairs.sites ?? []),
		pages: new Map(pairs.pages ?? []),
	};
}
