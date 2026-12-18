/**
 * Shared RSS document ingest: parse → upsert items → drain pending (store
 * text, auto-select). Our server copies no media: the tab or desktop app that
 * read the feed is handed the files still on the site (`media`), copies each
 * into the owner's storage and says where it went (saveCopiedFeedMedia).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	assignFirstSyncStatuses,
	classifyRssItem,
	shouldImportAsNew,
} from "./classify-item";
import { rssSelectedFile, selectRssFiles } from "./kit";
import { MEDIA_COPY_NOTE } from "./server-read";
import {
	looksLikeFeed,
	looksLikeHtml,
	parseFeedXml,
} from "./parse-feed";
import {
	bumpCheckCounters,
	canScheduledCheck,
	nextDueAt,
	scheduleFromFeedRow,
} from "./schedule";
import {
	type RssFeedRow,
	type RssFetchVia,
	type RssItemStatus,
	MEDIA_IMPORTS_PER_TICK,
} from "./types";

export interface IngestDocumentResult {
	ok: boolean;
	notModified?: boolean;
	title: string | null;
	discovered: number;
	pending: number;
	imported: number;
	skipped: number;
	failed: number;
	error?: string;
	/** Media still on the site, for the computer that read the feed to copy into storage. */
	media?: FeedMediaToCopy[];
}

/** One item's media file that is not in storage yet. */
export interface FeedMediaToCopy {
	itemId: string;
	url: string;
	name: string;
	/** "video", "audio" or "image" when the feed said, else "". */
	mediaType: string;
}

type ItemRow = {
	id: string;
	guid: string;
	status: RssItemStatus;
	title: string | null;
	item_url: string | null;
	enclosure_url: string | null;
	enclosure_type: string | null;
	body_text: string | null;
	published_at: string | null;
	hosted_url: string | null;
	media_item_id: string | null;
};

export async function ingestFeedDocument(
	supabase: SupabaseClient,
	opts: {
		feed: RssFeedRow;
		xml: string;
		via: RssFetchVia;
		etag?: string | null;
		lastModified?: string | null;
		notModified?: boolean;
		countTowardDaily?: boolean;
		now?: Date;
	},
): Promise<IngestDocumentResult> {
	const now = opts.now ?? new Date();
	const feed = opts.feed;
	const schedule = scheduleFromFeedRow(feed);
	const counters = bumpCheckCounters(feed, now, {
		countTowardDaily: opts.countTowardDaily ?? false,
	});
	const nextDue = nextDueAt({ ...schedule, pausedAt: null }, now);

	if (opts.notModified) {
		await supabase
			.from("pipeline_rss_feeds")
			.update({
				last_checked_at: now.toISOString(),
				last_fetch_via: opts.via,
				last_error: null,
				catch_up_requested_at: null,
				polling_at: null,
				etag: opts.etag ?? feed.etag,
				last_modified: opts.lastModified ?? feed.last_modified,
				next_due_at: nextDue?.toISOString() ?? feed.next_due_at,
				checks_on_date: counters.checks_on_date,
				checks_on_date_count: counters.checks_on_date_count,
				updated_at: now.toISOString(),
			})
			.eq("id", feed.id);
		return {
			ok: true,
			notModified: true,
			title: feed.title,
			discovered: 0,
			pending: 0,
			imported: 0,
			skipped: 0,
			failed: 0,
			media: await mediaLeftToCopy(supabase, feed),
		};
	}

	if (!looksLikeFeed(opts.xml) && looksLikeHtml(opts.xml)) {
		throw new Error("That URL is an HTML page, not an RSS or Atom feed");
	}
	const parsed = parseFeedXml(opts.xml);
	const isFirstSync = !feed.first_sync_at;
	const { data: existing } = await supabase
		.from("pipeline_rss_items")
		.select("guid, status")
		.eq("feed_id", feed.id);
	const byGuid = new Map(
		(existing ?? []).map((r) => [r.guid as string, r.status as string]),
	);

	const withStatus = isFirstSync
		? assignFirstSyncStatuses(parsed.items, feed.history_limit)
		: parsed.items.map((item) => ({
				...item,
				firstStatus: undefined as undefined,
			}));

	let newestPub: string | null = feed.last_seen_published_at;
	const upserts: Record<string, unknown>[] = [];
	for (const item of withStatus) {
		if (item.publishedAt) {
			if (!newestPub || Date.parse(item.publishedAt) > Date.parse(newestPub)) {
				newestPub = item.publishedAt;
			}
		}
		const prior = byGuid.get(item.guid);
		if (isFirstSync) {
			if (prior) continue;
		} else if (
			!shouldImportAsNew({
				alreadyStored: !!prior,
				previousStatus: prior,
				publishedAt: item.publishedAt,
				lastSeenPublishedAt: feed.last_seen_published_at,
				isFirstSync: false,
			})
		) {
			continue;
		}
		const status: RssItemStatus = isFirstSync
			? (item.firstStatus ?? "pending")
			: "pending";
		upserts.push({
			feed_id: feed.id,
			guid: item.guid,
			title: item.title,
			item_url: item.link || null,
			published_at: item.publishedAt,
			enclosure_url: item.enclosureUrl,
			enclosure_type: item.enclosureType,
			body_text: item.bodyText || null,
			status,
			updated_at: now.toISOString(),
		});
	}

	if (upserts.length > 0) {
		const { error } = await supabase.from("pipeline_rss_items").upsert(upserts, {
			onConflict: "feed_id,guid",
			ignoreDuplicates: true,
		});
		if (error) throw new Error(error.message);
	}

	await supabase
		.from("pipeline_rss_feeds")
		.update({
			title: feed.title || parsed.title,
			last_checked_at: now.toISOString(),
			last_fetch_via: opts.via,
			last_error: null,
			catch_up_requested_at: null,
			first_sync_at: feed.first_sync_at ?? now.toISOString(),
			last_seen_published_at: newestPub,
			etag: opts.etag ?? feed.etag,
			last_modified: opts.lastModified ?? feed.last_modified,
			next_due_at: nextDue?.toISOString() ?? feed.next_due_at,
			checks_on_date: counters.checks_on_date,
			checks_on_date_count: counters.checks_on_date_count,
			polling_at: null,
			updated_at: now.toISOString(),
		})
		.eq("id", feed.id);

	const drained = await drainPendingItems(supabase, {
		feed: { ...feed, first_sync_at: feed.first_sync_at ?? now.toISOString() },
	});

	return {
		ok: true,
		title: feed.title || parsed.title,
		discovered: upserts.length,
		pending: drained.stillPending,
		imported: drained.imported,
		skipped: drained.skipped,
		failed: drained.failed,
		media: await mediaLeftToCopy(supabase, feed),
	};
}

const ITEM_COLUMNS =
	"id, guid, status, title, item_url, enclosure_url, enclosure_type, body_text, published_at, hosted_url, media_item_id";

function classifyRow(row: ItemRow) {
	return classifyRssItem({
		guid: row.guid,
		title: row.title || "Untitled",
		link: row.item_url || "",
		publishedAt: row.published_at,
		enclosureUrl: row.enclosure_url,
		enclosureType: row.enclosure_type,
		bodyText: row.body_text || "",
	});
}

/**
 * The newest kept items whose media is still on the site, a few a check
 * (MEDIA_IMPORTS_PER_TICK). One whose copy failed is offered again at the
 * next check, so a file a tab could not read is copied once the desktop app
 * is the one checking.
 */
export async function mediaLeftToCopy(
	supabase: SupabaseClient,
	feed: RssFeedRow,
	limit = MEDIA_IMPORTS_PER_TICK,
): Promise<FeedMediaToCopy[]> {
	const { data } = await supabase
		.from("pipeline_rss_items")
		.select(ITEM_COLUMNS)
		.eq("feed_id", feed.id)
		.eq("status", "ingested")
		.is("hosted_url", null)
		.not("enclosure_url", "is", null)
		.order("published_at", { ascending: false, nullsFirst: false })
		.limit(limit * 3);
	const out: FeedMediaToCopy[] = [];
	for (const row of (data ?? []) as ItemRow[]) {
		if (out.length >= limit) break;
		const classified = classifyRow(row);
		if (classified.kind === "skip" || !classified.mediaUrl) continue;
		out.push({
			itemId: row.id,
			url: classified.mediaUrl,
			name: row.title || "",
			mediaType: guessKind(row.enclosure_type) ?? "",
		});
	}
	return out;
}

/**
 * The computer that read the feed copied one item's media into the owner's
 * storage: keep where it went and put the file on the pipeline.
 */
export async function saveCopiedFeedMedia(
	supabase: SupabaseClient,
	opts: { feed: RssFeedRow; itemId: string; hostedUrl: string; contentType?: string | null },
): Promise<boolean> {
	const { data } = await supabase
		.from("pipeline_rss_items")
		.select(ITEM_COLUMNS)
		.eq("feed_id", opts.feed.id)
		.eq("id", opts.itemId)
		.maybeSingle();
	const row = data as ItemRow | null;
	if (!row || row.status !== "ingested") return false;
	await updateItem(supabase, row.id, { hosted_url: opts.hostedUrl, skip_reason: null });
	await selectRssFiles(supabase, {
		pipelineId: opts.feed.pipeline_id,
		files: [
			rssSelectedFile({
				feedId: opts.feed.id,
				itemId: row.id,
				name: row.title || "RSS media",
				url: opts.hostedUrl,
				contentType: opts.contentType || row.enclosure_type || "video/mp4",
			}),
		],
	});
	return true;
}

export async function drainPendingItems(
	supabase: SupabaseClient,
	opts: { feed: RssFeedRow },
): Promise<{
	imported: number;
	skipped: number;
	failed: number;
	stillPending: number;
}> {
	const { data: pending } = await supabase
		.from("pipeline_rss_items")
		.select(ITEM_COLUMNS)
		.eq("feed_id", opts.feed.id)
		.eq("status", "pending")
		.order("published_at", { ascending: false, nullsFirst: false })
		.limit(80);

	const rows = (pending ?? []) as ItemRow[];
	let imported = 0;
	let skipped = 0;
	const selected: ReturnType<typeof rssSelectedFile>[] = [];

	for (const row of rows) {
		const classified = classifyRow(row);

		if (classified.kind === "skip") {
			await updateItem(supabase, row.id, {
				status: "skipped",
				skip_reason: classified.skipReason,
			});
			skipped++;
			continue;
		}

		// The item is kept with its text. Its media stays on the site until
		// the owner's own computer copies it (mediaLeftToCopy).
		const hostedUrl = row.hosted_url;
		await updateItem(supabase, row.id, {
			status: "ingested",
			hosted_url: hostedUrl,
			media_item_id: row.media_item_id,
			skip_reason: classified.mediaUrl && !hostedUrl ? MEDIA_COPY_NOTE : null,
		});
		imported++;

		if (hostedUrl) {
			selected.push(
				rssSelectedFile({
					feedId: opts.feed.id,
					itemId: row.id,
					name: row.title || "RSS media",
					url: hostedUrl,
					contentType: row.enclosure_type || "video/mp4",
				}),
			);
		}
		if (classified.hasText) {
			selected.push(
				rssSelectedFile({
					feedId: opts.feed.id,
					itemId: `${row.id}:text`,
					name: row.title || "RSS article",
					contentType: "text/plain",
				}),
			);
		}
	}

	await selectRssFiles(supabase, {
		pipelineId: opts.feed.pipeline_id,
		files: selected,
	});

	const { count } = await supabase
		.from("pipeline_rss_items")
		.select("id", { count: "exact", head: true })
		.eq("feed_id", opts.feed.id)
		.eq("status", "pending");

	return {
		imported,
		skipped,
		failed: 0,
		stillPending: count ?? 0,
	};
}

async function updateItem(
	supabase: SupabaseClient,
	id: string,
	patch: Record<string, unknown>,
) {
	await supabase
		.from("pipeline_rss_items")
		.update({ ...patch, updated_at: new Date().toISOString() })
		.eq("id", id);
}

function guessKind(encType?: string | null): "audio" | "video" | "image" | undefined {
	const t = (encType ?? "").toLowerCase();
	if (t.startsWith("audio/")) return "audio";
	if (t.startsWith("video/")) return "video";
	if (t.startsWith("image/")) return "image";
	return undefined;
}

export function assertCanCheck(
	feed: RssFeedRow,
	now: Date,
	opts: { catchUp?: boolean } = {},
) {
	return canScheduledCheck(feed, now, opts);
}
