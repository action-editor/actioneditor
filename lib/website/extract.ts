/**
 * Pull title, article text, and direct media URLs out of a static HTML page.
 * No DOM and no headless browser — the worker render path is a separate fallback.
 */

import { tagAttribute } from "../util/html-attribute";
import {
	JS_SHELL_TEXT_MIN,
	MAX_AUDIOS_PER_PAGE,
	MAX_IMAGES_PER_PAGE,
	MAX_PAGES_PER_SOURCE,
	MAX_VIDEOS_PER_PAGE,
	PAGE_TEXT_MAX_CHARS,
	type WebsiteAssetKind,
} from "./types";

export interface ExtractedPage {
	title: string;
	text: string;
	images: string[];
	videos: string[];
	audios: string[];
	links: string[];
}

const SKIP_URL = /favicon|sprite|pixel|spacer|tracking|1x1|badge|analytics/i;
const VIDEO_EXT = /\.(mp4|webm|mov|m4v)(\?|#|$)/i;
const AUDIO_EXT = /\.(mp3|m4a|wav|aac|ogg)(\?|#|$)/i;

function decodeEntities(raw: string): string {
	return raw
		.replace(/&#(\d+);/g, (_, n) => {
			const code = Number(n);
			return Number.isFinite(code) ? String.fromCodePoint(code) : "";
		})
		.replace(/&#x([0-9a-f]+);/gi, (_, n) => {
			const code = Number.parseInt(n, 16);
			return Number.isFinite(code) ? String.fromCodePoint(code) : "";
		})
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'");
}

function stripTags(html: string): string {
	return decodeEntities(html.replace(/<[^>]+>/g, " "));
}

export function absoluteHttpUrl(raw: string, base: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) {
		return null;
	}
	if (/^(javascript|mailto|tel):/i.test(trimmed)) return null;
	try {
		const url = new URL(trimmed, base);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		url.hash = "";
		return url.toString();
	} catch {
		return null;
	}
}

function hostKey(hostname: string): string {
	return hostname.toLowerCase().replace(/^www\./, "");
}

export function sameSite(a: string, b: string): boolean {
	try {
		return hostKey(new URL(a).hostname) === hostKey(new URL(b).hostname);
	} catch {
		return false;
	}
}

function metaContent(html: string, key: string): string | null {
	const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
	for (const tag of tags) {
		const prop = (
			tagAttribute(tag, "property") ||
			tagAttribute(tag, "name") ||
			""
		).toLowerCase();
		if (prop !== key) continue;
		const content = tagAttribute(tag, "content");
		if (content?.trim()) return content.trim();
	}
	return null;
}

function srcsetUrl(value: string, base: string): string | null {
	const parts = value
		.split(",")
		.map((p) => p.trim())
		.filter(Boolean);
	const last = parts[parts.length - 1] ?? "";
	const url = last.split(/\s+/)[0] ?? "";
	return absoluteHttpUrl(url, base);
}

function isSkippableAsset(url: string): boolean {
	if (SKIP_URL.test(url)) return true;
	if (/\.svg(\?|#|$)/i.test(url)) return true;
	return false;
}

function isTiny(tag: string): boolean {
	const w = Number(tagAttribute(tag, "width") ?? "");
	const h = Number(tagAttribute(tag, "height") ?? "");
	return (
		(Number.isFinite(w) && w > 0 && w <= 2) ||
		(Number.isFinite(h) && h > 0 && h <= 2)
	);
}

function pushUnique(list: string[], url: string | null, cap: number) {
	if (!url || list.length >= cap) return;
	if (list.includes(url)) return;
	list.push(url);
}

function kindForUrl(
	url: string,
	typeHint?: string | null,
): WebsiteAssetKind | null {
	const type = (typeHint ?? "").toLowerCase();
	if (type.startsWith("video/") || VIDEO_EXT.test(url)) return "video";
	if (type.startsWith("audio/") || AUDIO_EXT.test(url)) return "audio";
	if (type.startsWith("image/")) return "image";
	return null;
}

function stripNoise(html: string): string {
	return html
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
		.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
		.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
		.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
		.replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, " ")
		.replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, " ")
		.replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, " ")
		.replace(/<form\b[^>]*>[\s\S]*?<\/form>/gi, " ")
		.replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, " ");
}

function largestRegion(html: string, tag: string): string | null {
	const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi");
	let best: string | null = null;
	for (;;) {
		const m = re.exec(html);
		if (!m) break;
		const inner = m[1] ?? "";
		if (!best || inner.length > best.length) best = inner;
	}
	return best;
}

function articleText(html: string): string {
	const cleaned = stripNoise(html);
	const region =
		largestRegion(cleaned, "article") ||
		largestRegion(cleaned, "main") ||
		largestRegion(cleaned, "body") ||
		cleaned;
	const withBreaks = region
		.replace(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => {
			const words = stripTags(String(inner)).replace(/\s+/g, " ").trim();
			if (!words) return "\n";
			return `\n${"#".repeat(Number(level))} ${words}\n`;
		})
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/p>/gi, "\n")
		.replace(/<\/(div|li|tr|h[1-6])>/gi, "\n");
	const text = stripTags(withBreaks)
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.replace(/[ \t]{2,}/g, " ")
		.trim();
	return text.slice(0, PAGE_TEXT_MAX_CHARS);
}

export function extractPage(html: string, pageUrl: string): ExtractedPage {
	const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "";
	const title = (
		metaContent(html, "og:title") ||
		stripTags(titleTag).replace(/\s+/g, " ").trim() ||
		pageUrl
	).slice(0, 300);

	const images: string[] = [];
	const videos: string[] = [];
	const audios: string[] = [];
	const links: string[] = [];

	const ogImage = absoluteHttpUrl(metaContent(html, "og:image") ?? "", pageUrl);
	if (ogImage && !isSkippableAsset(ogImage))
		pushUnique(images, ogImage, MAX_IMAGES_PER_PAGE);
	const twitterImage = absoluteHttpUrl(
		metaContent(html, "twitter:image") ?? "",
		pageUrl,
	);
	if (twitterImage && !isSkippableAsset(twitterImage)) {
		pushUnique(images, twitterImage, MAX_IMAGES_PER_PAGE);
	}

	const tags = html.match(/<(?:img|video|audio|source|a)\b[^>]*>/gi) ?? [];
	for (const tag of tags) {
		const name = /^<([a-z0-9]+)/i.exec(tag)?.[1]?.toLowerCase() ?? "";
		if (name === "img") {
			if (isTiny(tag)) continue;
			const src =
				absoluteHttpUrl(tagAttribute(tag, "src") ?? "", pageUrl) ||
				srcsetUrl(tagAttribute(tag, "srcset") ?? "", pageUrl);
			if (!src || isSkippableAsset(src)) continue;
			pushUnique(images, src, MAX_IMAGES_PER_PAGE);
			continue;
		}
		if (name === "a") {
			const href = absoluteHttpUrl(tagAttribute(tag, "href") ?? "", pageUrl);
			if (!href) continue;
			const kind = kindForUrl(href);
			if (kind === "video") pushUnique(videos, href, MAX_VIDEOS_PER_PAGE);
			else if (kind === "audio") pushUnique(audios, href, MAX_AUDIOS_PER_PAGE);
			else if (sameSite(href, pageUrl) && !kind) {
				pushUnique(links, href, MAX_PAGES_PER_SOURCE);
			}
			continue;
		}
		const src = absoluteHttpUrl(tagAttribute(tag, "src") ?? "", pageUrl);
		if (!src || isSkippableAsset(src)) continue;
		const kind = kindForUrl(src, tagAttribute(tag, "type"));
		if (name === "video" || kind === "video")
			pushUnique(videos, src, MAX_VIDEOS_PER_PAGE);
		else if (name === "audio" || kind === "audio")
			pushUnique(audios, src, MAX_AUDIOS_PER_PAGE);
	}

	return {
		title,
		text: articleText(html),
		images,
		videos,
		audios,
		links,
	};
}

export function isJsShell(
	page: Pick<ExtractedPage, "text" | "images" | "videos" | "audios">,
): boolean {
	const text = page.text.replace(/\s+/g, " ").trim();
	return (
		text.length < JS_SHELL_TEXT_MIN &&
		page.images.length === 0 &&
		page.videos.length === 0 &&
		page.audios.length === 0
	);
}

/** `<loc>` URLs from a sitemap, same site as the root, capped. */
export function sitemapLocs(xml: string, rootUrl: string): string[] {
	const out: string[] = [];
	const re = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
	for (;;) {
		const m = re.exec(xml);
		if (!m) break;
		const abs = absoluteHttpUrl(decodeEntities(m[1] ?? ""), rootUrl);
		if (!abs || !sameSite(abs, rootUrl)) continue;
		pushUnique(out, abs, MAX_PAGES_PER_SOURCE);
	}
	return out;
}
