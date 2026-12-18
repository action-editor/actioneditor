/**
 * Public Drive folders and Dropbox folders, plus links inside a public Google Doc.
 * "Anyone with the link" only. Private folders stay unreachable.
 *
 * What a provider's share page looks like is its storage plugin's knowledge
 * (integrations/<id>/scrape.ts, no-app mode). This file owns the reading: it
 * hands the plugins a page reader that checks every address, and asks the
 * registry (lib/storage/providers) which plugin knows a link. A Google Doc is
 * not storage, so its text export is read here.
 *
 * A link counts as a Drive folder, a Google Doc or a Dropbox folder only by its
 * parsed address: http(s) with no port, user name or password, on the
 * provider's own host (or its www. name), then the path. Whatever else the
 * link's text mentions counts for nothing, so
 * "http://169.254.169.254/?dropbox.com/sh/x" is not a Dropbox folder, and a link
 * that is none of these is never read here.
 *
 * Every page is read through requestPublicUrl (lib/rss/public-url.ts): its host
 * has to resolve to public addresses only, the request goes to the address that
 * was checked, and each redirect is checked the same way before it is followed.
 * A read gives up after 20 seconds and past 10 MB. An error says which page
 * failed and why, never its address: that is the user's, or a link in their
 * doc. Server only (node:dns, node:http).
 */

import { classifyMediaLink } from "@/lib/mcp/classify-media-link";
import {
	type PublicRequestDeps,
	PublicUrlRefused,
	type RefusedBecause,
	requestPublicUrl,
} from "@/lib/rss/public-url";
import { linkOnHost, type SharedFileLink, scrapeShareFolder } from "@/lib/storage/providers";
import { bytesUpTo, UrlReadError } from "@/lib/util/url-bytes";

// The provider link shapes and page parsers, for callers and tests that name them.
export { dropboxFolderUrl, parseDropboxFolder } from "@/integrations/dropbox/reader";
export {
	driveFolderId,
	parseDriveEmbeddedChildFolders,
	parseDriveEmbeddedFolder,
} from "@/integrations/google-drive/reader";
export type { SharedFileLink };

export function googleDocId(url: string): string | null {
	const u = linkOnHost(url, "docs.google.com");
	return u?.pathname.match(/\/document\/d\/([^/]+)/)?.[1] ?? null;
}

/** The hosts a doc's links are kept from. */
const DOC_LINK_HOSTS = ["drive.google.com", "dropbox.com", "docs.google.com"];

export function parseDocLinks(text: string): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/g)) {
		const url = match[0].replace(/[),.;]+$/, "");
		if (seen.has(url)) continue;
		// Kept by its parsed host: naming one of these in the path or query does not count.
		if (!DOC_LINK_HOSTS.some((host) => linkOnHost(url, host))) continue;
		seen.add(url);
		out.push(url);
	}
	return out;
}

/** How long reading one page may take, from the lookup to the last byte, redirects included. */
const PAGE_TIMEOUT_MS = 20_000;

/**
 * The most of one page read into memory. Generous on purpose: a Google Doc
 * holds at most about a million characters, and a Drive or Dropbox folder
 * page of thousands of files fits too. Past it the read is cancelled.
 */
const PAGE_MAX_BYTES = 10 * 1024 * 1024;

/** Redirects followed for one page, each checked before it is asked. */
const MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Sent with every page, as they were before the pages went through requestPublicUrl. */
const PAGE_HEADERS = { "User-Agent": "Mozilla/5.0", Accept: "text/html" };

/** Why a page's address was refused, after "Could not read the Dropbox folder: ". */
const REFUSED: Record<RefusedBecause, string> = {
	invalid: "it redirects to an address that is not a valid URL",
	"not-http": "it redirects to an address that is not http(s)",
	credentials: "it redirects to an address with a user name or password",
	private: "it leads to an address that is not a public internet address",
	unresolved: "a host name it leads to does not resolve",
};

const MB = 1024 * 1024;

/** Limits and stand-ins for a listing. The callers pass none. */
export interface ShareFolderOptions {
	/** Stand-ins for the resolver and the socket. Tests only. */
	net?: PublicRequestDeps;
	/** How long one page may take. 20 seconds by default. */
	timeoutMs?: number;
	/** The most of one page read. 10 MB by default. */
	maxBytes?: number;
}

/** A page that could not be read. The message names the page, never its address. */
class PageReadError extends Error {}

/**
 * One page's text, read through requestPublicUrl with the headers above: each
 * address checked before it is asked, redirects followed here (at most 5, each
 * checked again), the whole read given up after `timeoutMs` and cancelled past
 * `maxBytes`. A body that is not read is cancelled, so no socket is left open.
 * `what` names the page in an error, such as "the Dropbox folder".
 */
async function readPage(url: string, what: string, opts: ShareFolderOptions): Promise<string> {
	const timeoutMs = opts.timeoutMs ?? PAGE_TIMEOUT_MS;
	const maxBytes = opts.maxBytes ?? PAGE_MAX_BYTES;
	const signal = AbortSignal.timeout(timeoutMs);
	const failed = (why: string, cause?: unknown) =>
		new PageReadError(`Could not read ${what}: ${why}.`, cause === undefined ? undefined : { cause });
	const tooLarge = () =>
		failed(`the page is larger than ${maxBytes >= MB ? `${maxBytes / MB} MB` : `${maxBytes} bytes`}`);
	try {
		let current = url;
		for (let hop = 0; ; hop++) {
			let res: Response;
			try {
				res = await requestPublicUrl(current, { headers: PAGE_HEADERS, signal }, opts.net);
			} catch (err) {
				if (err instanceof PublicUrlRefused) throw failed(REFUSED[err.because]);
				throw err;
			}
			const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get("location") : null;
			if (location) {
				// A body left unread would hold its socket open.
				await res.body?.cancel().catch(() => {});
				if (hop >= MAX_REDIRECTS) throw failed(`it redirected more than ${MAX_REDIRECTS} times`);
				try {
					current = new URL(location, current).href;
				} catch {
					throw failed(REFUSED.invalid);
				}
				continue;
			}
			if (!res.ok) {
				await res.body?.cancel().catch(() => {});
				throw new PageReadError(`Could not read ${what} (HTTP ${res.status}).`);
			}
			if (Number(res.headers.get("content-length")) > maxBytes) {
				await res.body?.cancel().catch(() => {});
				throw tooLarge();
			}
			let bytes: ArrayBuffer;
			try {
				bytes = res.body ? await bytesUpTo(res.body, maxBytes) : new ArrayBuffer(0);
			} catch (err) {
				// bytesUpTo cancels a body once it passes the cap and says so with a UrlReadError.
				if (err instanceof UrlReadError) throw tooLarge();
				throw err;
			}
			// UTF-8 whatever the page declares, as Response.text() read it.
			return new TextDecoder().decode(bytes);
		}
	} catch (err) {
		if (err instanceof PageReadError) throw err;
		if (signal.aborted) throw failed(`it took longer than ${timeoutMs / 1000} seconds`, err);
		throw failed("the connection failed", err);
	}
}

/**
 * Media in the Drive and Dropbox folders a public Google Doc links to, and the
 * media files it links to directly. Only a folder link on Drive's or Dropbox's
 * own host is opened, never another doc, so no doc leads back into itself.
 */
async function listGoogleDoc(docId: string, opts: ShareFolderOptions): Promise<SharedFileLink[]> {
	const text = await readPage(
		`https://docs.google.com/document/d/${encodeURIComponent(docId)}/export?format=txt`,
		"the Google Doc",
		opts,
	);
	if (/accounts\.google\.com|Sign in/i.test(text.slice(0, 400))) {
		throw new Error("That Google Doc is not shared as anyone with the link.");
	}
	const nested: SharedFileLink[] = [];
	for (const link of parseDocLinks(text)) {
		const folder = scrapeShareFolder(link, {
			readPage: (url, what) => readPage(url, what, opts),
			what: (label) => `a ${label} folder linked from the Google Doc`,
		});
		if (folder) {
			nested.push(...(await folder));
		} else {
			const c = classifyMediaLink(link);
			if (c.ingestible) {
				nested.push({ name: link.split("/").pop() ?? "file", url: link });
			}
		}
	}
	return nested;
}

/**
 * Media files inside a public Drive folder, Dropbox folder, or a public Google
 * Doc that links to those. Any other link gives no files and nothing is read.
 * A page that cannot be read throws an Error saying which page and why, without
 * its address.
 */
export async function listShareFolderMedia(
	url: string,
	opts: ShareFolderOptions = {},
): Promise<SharedFileLink[]> {
	const doc = googleDocId(url);
	if (doc) {
		return listGoogleDoc(doc, opts);
	}
	const folder = scrapeShareFolder(url, {
		readPage: (pageUrl, what) => readPage(pageUrl, what, opts),
		what: (label) => `the ${label} folder`,
	});
	return folder ?? [];
}
