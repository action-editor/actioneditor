/**
 * RSS 2.0 + Atom parser and HTML → text strip. No XML library —
 * tags we care about are extracted with bounded regexes. No Node either: the
 * server and a guest's tab (lib/local-web-sources/core.ts) parse with this.
 */

import { tagAttribute } from "../util/html-attribute";
import { sha256Hex } from "../util/sha256-hex";
import {
	type ParsedRssFeed,
	type ParsedRssItem,
	ITEM_TEXT_MAX_CHARS,
} from "./types";
import { discoverFeedHref, looksLikeFeed, looksLikeHtml } from "./discover";

export { discoverFeedHref, looksLikeFeed, looksLikeHtml } from "./discover";

export class RssParseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RssParseError";
	}
}

function decodeEntities(raw: string): string {
	return raw
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&apos;/g, "'")
		.replace(/&#x([0-9a-f]+);/gi, (_, h) =>
			String.fromCodePoint(Number.parseInt(h, 16)),
		)
		.replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
}

export function stripHtml(raw: string, maxChars = ITEM_TEXT_MAX_CHARS): string {
	const noCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
	// Decode first so entity-escaped markup (`&lt;p&gt;…`) becomes real tags
	// we can strip. Decode again so leftover `&amp;` in the text survives.
	const decoded = decodeEntities(noCdata);
	const noTags = decoded
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<[^>]+>/g, " ");
	const text = decodeEntities(noTags)
		.replace(/\s+/g, " ")
		.trim();
	return text.length > maxChars ? text.slice(0, maxChars) : text;
}

function tagInner(block: string, names: string[]): string {
	for (const name of names) {
		const re = new RegExp(
			`<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`,
			"i",
		);
		const m = re.exec(block);
		if (m) return stripCdata(m[1]).trim();
	}
	return "";
}

function stripCdata(raw: string): string {
	return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

function firstHttpUrl(...candidates: Array<string | null | undefined>): string {
	for (const c of candidates) {
		const v = (c ?? "").trim();
		if (/^https?:\/\//i.test(v)) return v;
	}
	return "";
}

export function itemGuid(parts: {
	guid?: string;
	link?: string;
	publishedAt?: string | null;
	title?: string;
}): string {
	const explicit = (parts.guid ?? "").trim();
	if (explicit) return explicit.slice(0, 1024);
	const basis = [
		parts.link ?? "",
		parts.publishedAt ?? "",
		parts.title ?? "",
	].join("|");
	return `sha256:${sha256Hex(basis)}`;
}

function parseDate(raw: string): string | null {
	const t = raw.trim();
	if (!t) return null;
	const d = new Date(t);
	if (Number.isNaN(d.getTime())) return null;
	return d.toISOString();
}

function enclosureFrom(block: string): { url: string | null; type: string | null } {
	const encTag = /<enclosure\b[^>]*>/i.exec(block)?.[0];
	if (encTag) {
		return {
			url: firstHttpUrl(tagAttribute(encTag, "url")) || null,
			type: tagAttribute(encTag, "type"),
		};
	}
	const media =
		/<(?:media:content|media:group\b[\s\S]*?media:content)\b[^>]*>/i.exec(
			block,
		)?.[0];
	if (media) {
		return {
			url: firstHttpUrl(tagAttribute(media, "url")) || null,
			type: tagAttribute(media, "type"),
		};
	}
	return { url: null, type: null };
}

function parseRss2Items(xml: string): ParsedRssItem[] {
	const items: ParsedRssItem[] = [];
	const re = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
	let m: RegExpExecArray | null;
	while ((m = re.exec(xml))) {
		const block = m[1];
		const title = stripHtml(tagInner(block, ["title"])) || "Untitled";
		const link = firstHttpUrl(
			stripHtml(tagInner(block, ["link"])),
			tagAttribute(/<link\b[^>]*\/?>/i.exec(block)?.[0] ?? "", "href"),
		);
		const publishedAt = parseDate(
			tagInner(block, ["pubDate", "date", "dc:date"]),
		);
		const guidRaw = stripHtml(tagInner(block, ["guid", "id"]));
		const enc = enclosureFrom(block);
		const body = stripHtml(
			tagInner(block, ["content:encoded", "content", "description", "summary"]),
		);
		items.push({
			guid: itemGuid({
				guid: guidRaw,
				link,
				publishedAt,
				title,
			}),
			title,
			link,
			publishedAt,
			enclosureUrl: enc.url,
			enclosureType: enc.type,
			bodyText: body,
		});
	}
	return items;
}

function parseAtomItems(xml: string): ParsedRssItem[] {
	const items: ParsedRssItem[] = [];
	const re = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
	let m: RegExpExecArray | null;
	while ((m = re.exec(xml))) {
		const block = m[1];
		const title = stripHtml(tagInner(block, ["title"])) || "Untitled";
		const linkTags = block.match(/<link\b[^>]*\/?>/gi) ?? [];
		let link = "";
		for (const tag of linkTags) {
			const rel = (tagAttribute(tag, "rel") ?? "alternate").toLowerCase();
			const href = tagAttribute(tag, "href");
			if ((rel === "alternate" || rel === "") && href) {
				link = firstHttpUrl(href);
				if (link) break;
			}
		}
		if (!link) {
			link = firstHttpUrl(
				...linkTags.map((t) => tagAttribute(t, "href")),
				stripHtml(tagInner(block, ["link"])),
			);
		}
		const publishedAt = parseDate(
			tagInner(block, ["published", "updated", "issued"]),
		);
		const guidRaw = stripHtml(tagInner(block, ["id"]));
		const enc = enclosureFrom(block);
		if (!enc.url) {
			for (const tag of linkTags) {
				const rel = (tagAttribute(tag, "rel") ?? "").toLowerCase();
				const type = (tagAttribute(tag, "type") ?? "").toLowerCase();
				if (
					rel === "enclosure" ||
					type.startsWith("audio/") ||
					type.startsWith("video/")
				) {
					enc.url = firstHttpUrl(tagAttribute(tag, "href"));
					enc.type = tagAttribute(tag, "type");
					break;
				}
			}
		}
		const body = stripHtml(
			tagInner(block, ["content", "summary"]),
		);
		items.push({
			guid: itemGuid({ guid: guidRaw, link, publishedAt, title }),
			title,
			link,
			publishedAt,
			enclosureUrl: enc.url,
			enclosureType: enc.type,
			bodyText: body,
		});
	}
	return items;
}

export function parseFeedXml(xml: string): ParsedRssFeed {
	if (!looksLikeFeed(xml)) {
		throw new RssParseError("That URL is not an RSS or Atom feed");
	}
	const channelTitle =
		stripHtml(tagInner(xml, ["title"])) || "RSS feed";
	const items = /<entry\b/i.test(xml)
		? parseAtomItems(xml)
		: parseRss2Items(xml);
	if (items.length === 0 && /<entry\b/i.test(xml) === false) {
		const atom = parseAtomItems(xml);
		if (atom.length) return { title: channelTitle, items: atom };
	}
	return { title: channelTitle, items };
}
