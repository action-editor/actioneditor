/**
 * No-app mode for Google Drive: a folder or file shared "Anyone with the
 * link", read from Google's own pages with no API key.
 * The folder listing is
 * drive.google.com/embeddedfolderview, the page Google serves for embedding a
 * public folder.
 *
 * Best-effort: it sees what the page shows (no sizes, and a very large folder
 * may come back short) and breaks when Google changes the page. A Drive API
 * key makes Drive reliable and is free (the plugin's README). A browser tab
 * cannot read these pages (CORS); the server and the desktop app can.
 *
 * Browser-safe: no Node, no env reads.
 */

import {
	type FetchLike,
	linkOnHost,
	type PageReader,
	type SharedFileLink,
	type ShareItem,
	type ShareLink,
	ShareLinkError,
	type ShareReader,
	type ShareRoot,
	scrapedMediaName,
} from "@/lib/storage/providers/types";

export function driveFolderId(url: string): string | null {
	const u = linkOnHost(url, "drive.google.com");
	return u?.pathname.match(/\/folders\/([^/]+)/)?.[1] ?? null;
}

function decodeHtmlName(raw: string): string {
	return raw
		.replace(/&amp;/g, "&")
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
		.trim();
}

function driveEntryName(html: string, at: number): string {
	const window = html.slice(at, at + 2500);
	const title = window.match(/flip-entry-title">([^<]+)/)?.[1];
	return title ? decodeHtmlName(title) : "";
}

export function parseDriveEmbeddedFolder(html: string): SharedFileLink[] {
	const out: SharedFileLink[] = [];
	const seen = new Set<string>();
	for (const match of html.matchAll(/\/file\/d\/([^"/]+)/g)) {
		const id = match[1];
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const name = driveEntryName(html, match.index ?? 0) || `${id}.mp4`;
		out.push({
			name,
			url: `https://drive.google.com/file/d/${id}/view`,
		});
	}
	return out;
}

/** Child folders inside a Drive embedded folder listing. */
export function parseDriveEmbeddedChildFolders(html: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const match of html.matchAll(/\/drive\/folders\/([^"?/#]+)/g)) {
		const id = match[1];
		if (!id || seen.has(id)) continue;
		seen.add(id);
		out.push(id);
	}
	return out;
}

/** The embedded listing page of one folder. */
function embeddedFolderUrl(folderId: string, resourceKey?: string | null): string {
	return `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}${resourceKey ? `&resourcekey=${encodeURIComponent(resourceKey)}` : ""}`;
}

const DRIVE_DEPTH = 8;

function keepMedia(file: SharedFileLink): boolean {
	if (file.name.startsWith("._")) return false;
	return scrapedMediaName(file.name);
}

/**
 * Media files in a public Drive folder and the folders under it (8 deep at
 * most); null when the URL is not a Drive folder link.
 */
export function scrapeDriveFolder(
	url: string,
	opts: { readPage: PageReader; what?: string },
): Promise<SharedFileLink[]> | null {
	const folderId = driveFolderId(url);
	if (!folderId) return null;
	const what = opts.what ?? "the Google Drive folder";
	return (async () => {
		const out: SharedFileLink[] = [];
		const seenFolders = new Set<string>();
		const queue: { id: string; depth: number }[] = [{ id: folderId, depth: 0 }];
		while (queue.length > 0) {
			const next = queue.shift();
			if (!next || seenFolders.has(next.id) || next.depth > DRIVE_DEPTH) continue;
			seenFolders.add(next.id);
			const html = await opts.readPage(embeddedFolderUrl(next.id), next.depth === 0 ? what : `a folder inside ${what}`);
			for (const file of parseDriveEmbeddedFolder(html).filter(keepMedia)) {
				out.push(file);
			}
			if (next.depth === DRIVE_DEPTH) continue;
			for (const child of parseDriveEmbeddedChildFolders(html)) {
				if (child !== next.id && !seenFolders.has(child)) {
					queue.push({ id: child, depth: next.depth + 1 });
				}
			}
		}
		return out;
	})();
}

/** Google Drive file id, from any of the three share-link shapes. */
function driveFileId(u: URL): string | null {
	const byPath = u.pathname.match(/\/file\/d\/([^/]+)/);
	if (byPath) return byPath[1];
	const byQuery = u.searchParams.get("id");
	if (byQuery) return byQuery;
	return null;
}

/**
 * A share link to one Drive file, in its direct-download form; null for
 * another host or a link with no file id. The file must be shared as
 * "Anyone with the link".
 */
export function driveDirectFileUrl(u: URL): string | null {
	const host = u.hostname.toLowerCase().replace(/^www\./, "");
	if (host !== "drive.google.com" && host !== "drive.usercontent.google.com") return null;
	const id = driveFileId(u);
	return id ? `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}` : null;
}

/** One entry of an embedded folder listing, with its name and, when the page shows it, its type. */
export interface DriveEmbeddedEntry {
	id: string;
	type: "folder" | "file";
	name: string;
	mimeType?: string;
}

/**
 * Every entry of an embedded folder listing: files and child folders, in page
 * order. Google Docs, Sheets and the like (docs.google.com links) have no
 * bytes to download and are left out.
 */
export function parseDriveEmbeddedEntries(html: string): DriveEmbeddedEntry[] {
	const out: DriveEmbeddedEntry[] = [];
	const seen = new Set<string>();
	for (const block of html.split(/class="flip-entry"/).slice(1)) {
		const href = block.match(/href="https:\/\/drive\.google\.com\/(file\/d|drive\/folders)\/([A-Za-z0-9_-]+)/);
		if (!href) continue;
		const id = href[2];
		if (seen.has(id)) continue;
		seen.add(id);
		const title = block.match(/flip-entry-title">([^<]+)/)?.[1];
		const type = href[1] === "file/d" ? "file" : "folder";
		// The list icon's address ends in the item's MIME type (…/16/type/video/mp4).
		const mime = type === "file" ? block.match(/\/type\/([a-z0-9.+-]+\/[a-z0-9.+-]+)"/i)?.[1] : undefined;
		out.push({ id, type, name: title ? decodeHtmlName(title) : id, ...(mime ? { mimeType: mime } : {}) });
	}
	return out;
}

const SIGN_IN = /accounts\.google\.com\/(?:v3\/)?signin|ServiceLogin/i;

/**
 * A reader over Google's public pages, for a link read with no API key. The
 * same shape as the API reader (./reader.ts), with `bestEffort` set on its
 * root, no sizes, and no way to tell that an owner turned off downloads
 * before the download itself is refused.
 */
export function driveScrapeReader(
	link: Extract<ShareLink, { provider: "google_drive" }>,
	opts: { fetch?: FetchLike } = {},
): ShareReader {
	const doFetch: FetchLike = opts.fetch ?? ((i, init) => fetch(i, init));
	const pages = new Map<string, Promise<string>>();
	let rootPromise: Promise<ShareRoot> | null = null;

	const notOpen = () =>
		new ShareLinkError(
			"not_found",
			"Google Drive did not show that item: it does not exist, or it is not shared as 'Anyone with the link'.",
		);

	function page(url: string): Promise<string> {
		let p = pages.get(url);
		if (!p) {
			p = (async () => {
				const res = await doFetch(url, { headers: { Accept: "text/html" } });
				if (res.status === 404 || res.status === 401 || res.status === 403) throw notOpen();
				if (!res.ok) throw new ShareLinkError("provider", `Google Drive's page failed (${res.status})`);
				// A private item answers with Google's sign-in page, after a redirect.
				if (/^https:\/\/accounts\.google\.com\//.test(res.url || "")) throw notOpen();
				const html = await res.text();
				if (SIGN_IN.test(html.slice(0, 4000)) && !html.includes("flip-entry")) throw notOpen();
				return html;
			})();
			pages.set(url, p);
		}
		return p;
	}

	function title(html: string): string | null {
		const t = html.match(/<title>([^<]*)<\/title>/i)?.[1];
		return t ? decodeHtmlName(t).replace(/\s+-\s+Google Drive$/, "") || null : null;
	}

	function root(): Promise<ShareRoot> {
		rootPromise ??= (async () => {
			if (link.kind === "folder") {
				const html = await page(embeddedFolderUrl(link.id, link.resourceKey));
				const name = title(html) || "Google Drive folder";
				return { id: link.id, type: "folder", name, title: name, provider: "google_drive", bestEffort: true };
			}
			// One file: its name is the title of its viewer page.
			const html = await page(
				`https://drive.google.com/file/d/${encodeURIComponent(link.id)}/view${link.resourceKey ? `?resourcekey=${encodeURIComponent(link.resourceKey)}` : ""}`,
			);
			const name = title(html) || link.id;
			return {
				id: link.id,
				type: "file",
				name,
				title: name,
				provider: "google_drive",
				bestEffort: true,
				...(link.resourceKey ? { resourceKey: link.resourceKey } : {}),
			};
		})();
		return rootPromise;
	}

	return {
		link,
		root,
		async list(folderId) {
			const r = await root();
			if (r.type !== "folder") return [r];
			const html = await page(embeddedFolderUrl(folderId || r.id, folderId ? null : link.resourceKey));
			return parseDriveEmbeddedEntries(html).map(
				(e): ShareItem => ({ id: e.id, type: e.type, name: e.name, ...(e.mimeType ? { mimeType: e.mimeType } : {}) }),
			);
		},
		async read(item) {
			// The same public download address the API reader hands out for a file
			// open to anyone: nothing secret in it. confirm=t skips the "too large to
			// scan" page. A page on another site cannot load it (CORP same-site).
			const rk = item.resourceKey ?? (item.id === link.id ? link.resourceKey : null);
			return {
				url: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(item.id)}&export=download&confirm=t${rk ? `&resourcekey=${encodeURIComponent(rk)}` : ""}`,
				portable: true,
				crossSiteBlocked: true,
			};
		},
	};
}
