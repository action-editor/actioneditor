/**
 * Browser-safe feed detection / HTML autodiscovery (no Node crypto).
 */

import { tagAttribute } from "../util/html-attribute";

export function discoverFeedHref(html: string, baseUrl: string): string | null {
	const re =
		/<link\b[^>]*rel\s*=\s*["'][^"']*alternate[^"']*["'][^>]*>/gi;
	let m: RegExpExecArray | null;
	while ((m = re.exec(html))) {
		const tag = m[0];
		const type = (tagAttribute(tag, "type") ?? "").toLowerCase();
		if (
			type.includes("rss") ||
			type.includes("atom") ||
			type === "application/xml" ||
			type === "text/xml"
		) {
			const href = tagAttribute(tag, "href");
			if (!href) continue;
			try {
				return new URL(href, baseUrl).toString();
			} catch {
				continue;
			}
		}
	}
	const re2 = /<link\b[^>]*type\s*=\s*["']([^"']+)["'][^>]*>/gi;
	while ((m = re2.exec(html))) {
		const type = m[1].toLowerCase();
		if (!type.includes("rss") && !type.includes("atom")) continue;
		const tag = m[0];
		if (!/rel\s*=\s*["'][^"']*alternate/i.test(tag)) continue;
		const href = tagAttribute(tag, "href");
		if (!href) continue;
		try {
			return new URL(href, baseUrl).toString();
		} catch {
			continue;
		}
	}
	return null;
}

export function looksLikeHtml(body: string, contentType?: string | null): boolean {
	const ct = (contentType ?? "").toLowerCase();
	if (ct.includes("html")) return true;
	if (ct.includes("rss") || ct.includes("atom") || ct.includes("xml")) {
		return false;
	}
	return /<html[\s>]|<head[\s>]|<body[\s>]/i.test(body.slice(0, 2000));
}

export function looksLikeFeed(body: string): boolean {
	const head = body.slice(0, 4000);
	return (
		/<rss\b/i.test(head) ||
		/<feed\b[^>]*xmlns\s*=\s*["']https?:\/\/www\.w3\.org\/2005\/Atom/i.test(
			head,
		) ||
		/<feed\b/i.test(head) ||
		/<channel\b/i.test(head)
	);
}
