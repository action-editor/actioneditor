/**
 * A pipeline's feeds and websites into and out of an account
 * (web-sources.ts is the shape). Into: each feed is made on the pipeline
 * with its schedule, then every item it kept is written as it was, old ones
 * included, so nothing is fetched while moving and the next poll adds only
 * what is new; each website is made with its pages' text. Out: the same
 * shape read from the tables, for a download.
 *
 * A feed or site whose address is not a public one is refused: the server
 * would read it on its next poll.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { createRssFeed } from "@/lib/rss/feeds";
import { assertPublicHttpUrl } from "@/lib/rss/public-url";
import { createWebsiteSource } from "@/lib/website/sources";
import type { TransferFeed, TransferSite, WebSourcesTransfer } from "./web-sources";

export interface WebImportResult {
	feeds: Array<[string, string]>;
	items: Array<[string, string]>;
	sites: Array<[string, string]>;
	pages: Array<[string, string]>;
	/** A feed or site that did not come across, with why. */
	failed: Array<{ kind: "feed" | "site"; url: string; error: string }>;
}

const ROWS_PER_WRITE = 300;
const MOVED_NOTE = "Moved from a browser: the media stays at its address on the site.";

async function importFeed(supabase: SupabaseClient, ownerId: string, pipelineId: string, feed: TransferFeed, out: WebImportResult) {
	const row = await createRssFeed(supabase, {
		pipelineId,
		userId: ownerId,
		url: feed.url,
		title: feed.title,
		body: {
			cadence: feed.cadence,
			timeSlots: feed.timeSlots,
			timezone: feed.timezone,
			activeDays: feed.activeDays,
			monthDay: feed.monthDay,
			anchorAt: feed.anchorAt,
			historyLimit: feed.historyLimit,
			...(feed.maxFeedMb != null ? { maxFeedMb: feed.maxFeedMb } : {}),
		},
	});
	out.feeds.push([feed.id, row.id]);
	// It has been read before: the next poll adds only what is newer.
	const synced = feed.firstSyncAt ?? (feed.items.length ? new Date().toISOString() : null);
	const { error: patchError } = await supabase
		.from("pipeline_rss_feeds")
		.update({
			first_sync_at: synced,
			last_seen_published_at: feed.lastSeenPublishedAt,
			paused_at: feed.pausedAt,
			catch_up_requested_at: synced ? null : new Date().toISOString(),
		})
		.eq("id", row.id);
	if (patchError) throw new Error(patchError.message);
	const now = new Date().toISOString();
	for (let i = 0; i < feed.items.length; i += ROWS_PER_WRITE) {
		const chunk = feed.items.slice(i, i + ROWS_PER_WRITE);
		const { data, error } = await supabase
			.from("pipeline_rss_items")
			.upsert(
				chunk.map((item) => ({
					feed_id: row.id,
					guid: item.guid,
					title: item.title,
					item_url: item.itemUrl,
					published_at: item.publishedAt,
					enclosure_url: item.enclosureUrl,
					enclosure_type: item.enclosureType,
					body_text: item.bodyText,
					status: item.status,
					// An item kept with media has no copy here: it says so, as a Free account's does.
					skip_reason: item.skipReason ?? (item.status === "ingested" && item.mediaUrl ? MOVED_NOTE : null),
					...(item.createdAt ? { created_at: item.createdAt } : {}),
					updated_at: now,
				})),
				{ onConflict: "feed_id,guid" },
			)
			.select("id, guid");
		if (error) throw new Error(error.message);
		const byGuid = new Map((data ?? []).map((r) => [r.guid as string, r.id as string]));
		for (const item of chunk) {
			const id = byGuid.get(item.guid);
			if (id) out.items.push([item.id, id]);
		}
	}
}

async function importSite(supabase: SupabaseClient, ownerId: string, pipelineId: string, site: TransferSite, out: WebImportResult) {
	const row = await createWebsiteSource(supabase, { pipelineId, userId: ownerId, url: site.url, title: site.title, mode: site.mode, pageUrls: [] });
	out.sites.push([site.id, row.id]);
	const now = new Date().toISOString();
	for (let i = 0; i < site.pages.length; i += ROWS_PER_WRITE) {
		const chunk = site.pages.slice(i, i + ROWS_PER_WRITE);
		const { data, error } = await supabase
			.from("pipeline_website_pages")
			.upsert(
				chunk.map((page) => ({
					source_id: row.id,
					url: page.url,
					title: page.title,
					body_text: page.bodyText,
					status: page.status,
					error: page.error,
					assets: page.assets.map((a) => ({ kind: a.kind, originalUrl: a.url, hostedUrl: null, contentType: a.contentType, mediaItemId: null })),
					updated_at: now,
				})),
				{ onConflict: "source_id,url" },
			)
			.select("id, url");
		if (error) throw new Error(error.message);
		const byUrl = new Map((data ?? []).map((r) => [r.url as string, r.id as string]));
		for (const page of chunk) {
			const id = byUrl.get(page.url);
			if (id) out.pages.push([page.id, id]);
		}
	}
}

/** Write the feeds and sites onto the pipeline. The caller has checked the person may edit it. */
export async function importWebSources(
	supabase: SupabaseClient,
	ownerId: string,
	pipelineId: string,
	data: WebSourcesTransfer,
): Promise<WebImportResult> {
	const out: WebImportResult = { feeds: [], items: [], sites: [], pages: [], failed: [] };
	for (const feed of data.feeds) {
		try {
			assertPublicHttpUrl(feed.url);
			await importFeed(supabase, ownerId, pipelineId, feed, out);
		} catch (e) {
			out.failed.push({ kind: "feed", url: feed.url, error: e instanceof Error ? e.message : String(e) });
		}
	}
	for (const site of data.sites) {
		try {
			assertPublicHttpUrl(site.url);
			await importSite(supabase, ownerId, pipelineId, site, out);
		} catch (e) {
			out.failed.push({ kind: "site", url: site.url, error: e instanceof Error ? e.message : String(e) });
		}
	}
	return out;
}

type Row = Record<string, unknown>;
const s = (v: unknown) => (typeof v === "string" && v ? v : null);
const PAGE = 1000;

async function allRows(supabase: SupabaseClient, table: string, column: string, id: string, order: string): Promise<Row[]> {
	const rows: Row[] = [];
	for (let from = 0; ; from += PAGE) {
		const { data, error } = await supabase.from(table).select("*").eq(column, id).order(order, { ascending: true }).range(from, from + PAGE - 1);
		if (error) throw new Error(error.message);
		rows.push(...((data ?? []) as Row[]));
		if (!data || data.length < PAGE) return rows;
	}
}

/** The pipeline's feeds (with every item) and sites (with every page), for a download. */
export async function exportWebSources(supabase: SupabaseClient, pipelineId: string): Promise<WebSourcesTransfer> {
	const out: WebSourcesTransfer = { feeds: [], sites: [] };
	for (const f of await allRows(supabase, "pipeline_rss_feeds", "pipeline_id", pipelineId, "created_at")) {
		const items = await allRows(supabase, "pipeline_rss_items", "feed_id", String(f.id), "created_at");
		out.feeds.push({
			id: String(f.id),
			url: String(f.url),
			title: s(f.title),
			timezone: s(f.timezone) ?? "UTC",
			cadence: s(f.cadence) ?? "daily",
			timeSlots: Array.isArray(f.time_slots) ? (f.time_slots as string[]) : [],
			activeDays: Array.isArray(f.active_days) ? (f.active_days as number[]) : [],
			monthDay: typeof f.month_day === "number" ? f.month_day : null,
			anchorAt: s(f.anchor_at),
			historyLimit: typeof f.history_limit === "number" ? f.history_limit : 10,
			maxFeedMb: typeof f.max_feed_mb === "number" ? f.max_feed_mb : null,
			pausedAt: s(f.paused_at),
			firstSyncAt: s(f.first_sync_at),
			lastSeenPublishedAt: s(f.last_seen_published_at),
			items: items.map((i) => ({
				id: String(i.id),
				guid: String(i.guid),
				title: s(i.title),
				itemUrl: s(i.item_url),
				publishedAt: s(i.published_at),
				enclosureUrl: s(i.enclosure_url),
				enclosureType: s(i.enclosure_type),
				mediaUrl: s(i.hosted_url) ?? s(i.enclosure_url),
				bodyText: s(i.body_text),
				status: (s(i.status) ?? "pending") as TransferFeed["items"][number]["status"],
				skipReason: s(i.skip_reason),
				createdAt: s(i.created_at),
			})),
		});
	}
	for (const w of await allRows(supabase, "pipeline_website_sources", "pipeline_id", pipelineId, "created_at")) {
		const pages = await allRows(supabase, "pipeline_website_pages", "source_id", String(w.id), "created_at");
		out.sites.push({
			id: String(w.id),
			url: String(w.url),
			title: s(w.title),
			mode: (s(w.mode) ?? "pages") as TransferSite["mode"],
			pages: pages.map((p) => ({
				id: String(p.id),
				url: String(p.url),
				title: s(p.title),
				bodyText: s(p.body_text),
				status: (s(p.status) ?? "pending") as TransferSite["pages"][number]["status"],
				error: s(p.error),
				assets: (Array.isArray(p.assets) ? (p.assets as Row[]) : []).flatMap((a) => {
					const url = s(a.hostedUrl) ?? s(a.originalUrl);
					const kind = s(a.kind);
					return url && (kind === "image" || kind === "video" || kind === "audio") ? [{ kind, url, contentType: s(a.contentType) }] : [];
				}),
			})),
		});
	}
	return out;
}
