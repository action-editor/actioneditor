/**
 * Decide what a parsed RSS item can become: ingestible media, text-only,
 * both, or skip (YouTube page, empty, etc.).
 */

import { classifyMediaLink } from "@/lib/mcp/classify-media-link";
import type { ParsedRssItem } from "./types";

export type RssItemKind = "media" | "text" | "both" | "skip";

export interface RssItemClassification {
	kind: RssItemKind;
	mediaUrl: string | null;
	skipReason: string | null;
	hasText: boolean;
}

function candidateUrls(item: ParsedRssItem): string[] {
	const out: string[] = [];
	if (item.enclosureUrl) out.push(item.enclosureUrl);
	if (item.link && item.link !== item.enclosureUrl) out.push(item.link);
	return out;
}

export function classifyRssItem(item: ParsedRssItem): RssItemClassification {
	const hasText = item.bodyText.trim().length > 0 || item.title.trim().length > 0;
	let mediaUrl: string | null = null;
	let skipReason: string | null = null;

	for (const url of candidateUrls(item)) {
		const cls = classifyMediaLink(url);
		if (cls.ingestible) {
			mediaUrl = cls.fetchUrl;
			break;
		}
		if (cls.kind === "extractor-required") {
			skipReason = cls.reason;
		} else if (!skipReason) {
			skipReason = cls.reason;
		}
	}

	if (mediaUrl && hasText) {
		return { kind: "both", mediaUrl, skipReason: null, hasText };
	}
	if (mediaUrl) {
		return { kind: "media", mediaUrl, skipReason: null, hasText };
	}
	if (hasText) {
		return { kind: "text", mediaUrl: null, skipReason: null, hasText };
	}
	return {
		kind: "skip",
		mediaUrl: null,
		skipReason: skipReason ?? "No media file or article text",
		hasText: false,
	};
}

/** First-sync: newest N pending, the rest skipped_history. */
export function assignFirstSyncStatuses<T extends { publishedAt: string | null }>(
	items: T[],
	historyLimit: number,
): Array<T & { firstStatus: "pending" | "skipped_history" }> {
	const indexed = items.map((item, i) => ({ item, i }));
	indexed.sort((a, b) => {
		const ta = a.item.publishedAt ? Date.parse(a.item.publishedAt) : 0;
		const tb = b.item.publishedAt ? Date.parse(b.item.publishedAt) : 0;
		if (tb !== ta) return tb - ta;
		return a.i - b.i;
	});
	const pending = new Set<T>();
	const cap = Math.max(0, Math.min(100, Math.floor(historyLimit)));
	for (const row of indexed.slice(0, cap)) pending.add(row.item);
	return items.map((item) => ({
		item,
		firstStatus: pending.has(item) ? ("pending" as const) : ("skipped_history" as const),
	})).map(({ item, firstStatus }) => ({ ...item, firstStatus }));
}

export function shouldImportAsNew(opts: {
	alreadyStored: boolean;
	previousStatus?: string | null;
	publishedAt: string | null;
	lastSeenPublishedAt: string | null;
	isFirstSync: boolean;
}): boolean {
	if (opts.isFirstSync) return false;
	if (opts.previousStatus === "skipped_history") return false;
	if (opts.alreadyStored) return false;
	if (opts.publishedAt && opts.lastSeenPublishedAt) {
		return Date.parse(opts.publishedAt) > Date.parse(opts.lastSeenPublishedAt);
	}
	return true;
}
