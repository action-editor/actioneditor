/**
 * Same-site page lists for a website source. Public http(s) only.
 */

import { assertPublicHttpUrl, RssFetchError } from "@/lib/rss/public-url";
import { MAX_PAGES_PER_SOURCE, type WebsiteMode } from "./types";
import { canonicalPageUrl, siteHostKey as hostKey } from "./page-url";

export class WebsiteSourceError extends Error {
	readonly status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.name = "WebsiteSourceError";
		this.status = status;
	}
}

export { canonicalPageUrl };

export function resolveWebsitePageUrls(
	rootRaw: string,
	extras: string[],
	mode: WebsiteMode,
): string[] {
	let root: URL;
	try {
		root = assertPublicHttpUrl(rootRaw.trim());
	} catch (e) {
		if (e instanceof RssFetchError)
			throw new WebsiteSourceError(e.message, e.status);
		throw e;
	}
	const rootKey = hostKey(root.hostname);
	const urls: string[] = [];
	const seen = new Set<string>();
	const push = (value: string) => {
		if (urls.length >= MAX_PAGES_PER_SOURCE) return;
		if (seen.has(value)) return;
		seen.add(value);
		urls.push(value);
	};
	push(canonicalPageUrl(root.toString()));
	if (mode === "page") return urls;

	for (const extra of extras) {
		const trimmed = extra.trim();
		if (!trimmed) continue;
		let page: URL;
		try {
			page = assertPublicHttpUrl(canonicalPageUrl(trimmed, root.toString()));
		} catch (e) {
			if (e instanceof RssFetchError)
				throw new WebsiteSourceError(e.message, e.status);
			throw e;
		}
		if (hostKey(page.hostname) !== rootKey) {
			throw new WebsiteSourceError(
				"Pages must stay on the same site as the root URL",
				422,
			);
		}
		push(canonicalPageUrl(page.toString()));
	}
	return urls;
}
