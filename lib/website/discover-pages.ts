/**
 * Preview the pages under a root URL: the page itself, same-site links, and
 * sitemap locs. The pages are read by the reader given (the owner's own
 * machine, ./own-machine.ts): our server reads no site. The editor finds
 * pages in the tab first (discoverPagesInTab).
 */

import { extractPage, sameSite, sitemapLocs } from "./extract";
import { MAX_PAGES_PER_SOURCE } from "./types";
import { canonicalPageUrl } from "./urls";
import type { PageReader } from "./own-machine";

export interface DiscoveredWebsitePage {
	url: string;
	title: string;
}

export async function discoverWebsitePages(
	rootUrl: string,
	read: PageReader,
): Promise<{
	title: string;
	pages: DiscoveredWebsitePage[];
	scriptRendered: boolean;
}> {
	const html = await read(rootUrl);
	if (!html) throw new Error("Your own machine could not read this website");
	const extracted = extractPage(html, rootUrl);
	// The machine opens the page in a browser, so a script-built page is read as built.
	const scriptRendered = false;
	const fetched = { finalUrl: rootUrl };
	const root = canonicalPageUrl(fetched.finalUrl || rootUrl);
	const pages: DiscoveredWebsitePage[] = [
		{ url: root, title: extracted.title || root },
	];
	const seen = new Set([root]);
	const push = (url: string, title: string) => {
		if (pages.length >= MAX_PAGES_PER_SOURCE) return;
		let canon: string;
		try {
			canon = canonicalPageUrl(url);
		} catch {
			return;
		}
		if (seen.has(canon) || !sameSite(canon, root)) return;
		seen.add(canon);
		pages.push({ url: canon, title: title || canon });
	};
	for (const link of extracted.links) push(link, "");

	try {
		const origin = new URL(root).origin;
		const sitemap = await read(`${origin}/sitemap.xml`);
		if (sitemap) {
			for (const loc of sitemapLocs(sitemap, root)) push(loc, "");
		}
	} catch {
		// A missing sitemap is normal.
	}

	return { title: extracted.title || root, pages, scriptRendered };
}
