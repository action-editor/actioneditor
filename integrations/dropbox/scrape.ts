/**
 * No-app mode for Dropbox: a public shared folder read from its share page,
 * with no Dropbox app or token. Best-effort: it sees what the page holds and breaks when Dropbox
 * changes the page. The caller supplies the page reader; a browser tab cannot
 * read these pages (CORS), the server and the desktop app can.
 *
 * Browser-safe: no Node, no env reads.
 */

import {
	linkOnHost,
	type PageReader,
	type SharedFileLink,
	scrapedMediaName,
} from "@/lib/storage/providers/types";

/**
 * The page to read for a Dropbox shared folder link (/scl/fo/…, or the older
 * /sh/…), or null for anything else. Always over https: Dropbox answers http
 * with a redirect there, and this way the link's key is not sent in the clear.
 */
export function dropboxFolderUrl(url: string): string | null {
	const u = linkOnHost(url, "dropbox.com");
	if (!u || !/^\/(?:scl\/fo|sh)\//.test(u.pathname)) return null;
	u.protocol = "https:";
	return u.href;
}

export function parseDropboxFolder(html: string): SharedFileLink[] {
	const out: SharedFileLink[] = [];
	const seen = new Set<string>();
	const text = html.replace(/\\u0026/g, "&").replace(/\\\//g, "/");
	for (const match of text.matchAll(/https:\/\/(?:www\.)?dropbox\.com\/scl\/fi\/[^\s"'<>\\]+/g)) {
		const raw = match[0].replace(/&amp;/g, "&");
		if (seen.has(raw)) continue;
		seen.add(raw);
		let name = "clip.mp4";
		try {
			const last = decodeURIComponent(new URL(raw).pathname.split("/").filter(Boolean).pop() ?? "");
			if (last) name = last;
		} catch {
			// keep default
		}
		out.push({ name, url: raw });
	}
	return out;
}

/** Media files on a public Dropbox folder's share page; null when the URL is not a Dropbox folder link. */
export function scrapeDropboxFolder(
	url: string,
	opts: { readPage: PageReader; what?: string },
): Promise<SharedFileLink[]> | null {
	const pageUrl = dropboxFolderUrl(url);
	if (!pageUrl) return null;
	return opts
		.readPage(pageUrl, opts.what ?? "the Dropbox folder")
		.then((html) => parseDropboxFolder(html).filter((f) => scrapedMediaName(f.name)));
}

/**
 * A share link to one Dropbox file, in its direct-download form (dl=1); null
 * for a folder link or another host.
 */
export function dropboxDirectFileUrl(u: URL): string | null {
	const host = u.hostname.toLowerCase().replace(/^www\./, "");
	if (host !== "dropbox.com" || /^\/(scl\/fo|sh)\//.test(u.pathname)) return null;
	const direct = new URL(u.toString());
	direct.searchParams.set("dl", "1");
	return direct.toString();
}
