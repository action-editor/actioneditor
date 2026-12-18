/**
 * Pasted shared links for a guest: read by this tab or the desktop app, never
 * by a server of ours (the owner's rule, 2026-11-20; storage-connections plan,
 * "Guests"). The same storage plugins as an account (lib/storage/providers,
 * integrations/<id>/reader.ts), with the tab's own way of reading the web:
 *
 * - Listing: lib/rss/tab-fetch.ts, the desktop app first (no CORS), then the
 *   page's own fetch. Google Drive's API answers browser pages; an S3 bucket
 *   only when its CORS rules allow us, so a tab may be refused where the
 *   desktop app is not.
 * - Adding: a file goes to "This computer", as a guest feed's media does. In
 *   the desktop app the app downloads it into its library folder
 *   (web.saveMedia, under the link's name); in a tab the page downloads it, which
 *   works only where the host allows a browser to read it.
 * - Dropbox needs a Dropbox sign-in, which a guest does not have yet, so
 *   those links are refused with what to do.
 */

import { desktopBridge } from "@/lib/desktop/bridge";
import { fetchPublicInTab } from "@/lib/rss/tab-fetch";
import {
	type FetchLike,
	parseShareLink,
	SHARE_PROVIDER_LABEL,
	type ShareItem,
	ShareLinkError,
	type ShareReader,
	shareItemKind,
	type ShareMediaType,
	shareReader,
	unsupportedShareLink,
	walkShare,
} from "@/lib/storage/providers";
import { addLocalDesktopFile, addLocalFiles } from "./local-sources";

/** Listings and link lookups are small; anything bigger is not one. */
const LISTING_MAX_BYTES = 5 * 1024 * 1024;

/** The tab's way of reading an address, shaped as fetch for the readers. */
export const tabListingFetch: FetchLike = async (url, init) => {
	// A HEAD cannot go through the tab's reader; S3 then reads the link as a folder.
	if (init?.method && init.method !== "GET") return new Response(null, { status: 405 });
	const r = await fetchPublicInTab(url, { maxBytes: LISTING_MAX_BYTES });
	if (r.ok) return new Response(r.body ?? "", { status: r.status ?? 200, headers: r.contentType ? { "content-type": r.contentType } : {} });
	if (r.status) return new Response(r.body ?? "", { status: r.status });
	throw new ShareLinkError(
		"provider",
		"This host does not let a browser tab read it. Open the link in the Action Editor desktop app, or sign up free to read it from our servers.",
	);
};

export function guestShareReader(url: string): ShareReader {
	const link = parseShareLink(url);
	if (!link) throw unsupportedShareLink();
	if (link.provider === "dropbox") {
		throw new ShareLinkError("needs_connection", "Dropbox links need a Dropbox sign-in, which is coming soon. Until then, download the files and add them here.");
	}
	const apiKey = process.env.PUBLIC_GOOGLE_DRIVE_API_KEY?.trim() || null;
	return shareReader(link, { googleDrive: apiKey ? { apiKey } : null, fetch: tabListingFetch });
}

export interface GuestManifest {
	providerLabel: string;
	title: string;
	files: Array<ShareItem & { folderPath: string; mediaType: ShareMediaType }>;
	totalBytes: number;
	skipped: Array<{ name: string; reason: string }>;
	truncated: boolean;
	/** Read from the provider's public pages, not its API: the list may be incomplete. */
	bestEffort?: boolean;
}

export async function checkGuestShareLink(url: string, opts: { recursive?: boolean; maxFiles?: number } = {}): Promise<GuestManifest> {
	const reader = guestShareReader(url);
	const root = await reader.root();
	const walk = await walkShare(reader, { recursive: opts.recursive, maxFiles: opts.maxFiles ?? 200, maxFolders: 50 });
	const files: GuestManifest["files"] = [];
	const skipped: GuestManifest["skipped"] = [];
	for (const f of walk.files) {
		const kind = shareItemKind(f);
		if ("skip" in kind) skipped.push({ name: f.name, reason: kind.skip });
		else if (f.canDownload === false) skipped.push({ name: f.name, reason: "the owner turned off downloads" });
		else files.push({ ...f, mediaType: kind.mediaType });
	}
	return {
		providerLabel: SHARE_PROVIDER_LABEL[reader.link.provider],
		title: root.title,
		files,
		totalBytes: files.reduce((n, f) => n + (f.size ?? 0), 0),
		skipped,
		truncated: walk.truncated,
		...(root.bestEffort ? { bestEffort: true } : {}),
	};
}

export interface GuestAddResult {
	added: number;
	failed: Array<{ name: string; reason: string }>;
	via: "desktop" | "tab";
}

/**
 * Put a checked link's files on This computer, one at a time, saying which
 * failed and why.
 */
export async function addGuestShareFiles(
	url: string,
	manifest: GuestManifest,
	onProgress?: (done: number, total: number) => void,
): Promise<GuestAddResult> {
	const reader = guestShareReader(url);
	const save = desktopBridge()?.web?.saveMedia;
	const folder = `Shared links/${manifest.title}`.slice(0, 120);
	const failed: GuestAddResult["failed"] = [];
	let added = 0;
	for (const [i, f] of manifest.files.entries()) {
		onProgress?.(i, manifest.files.length);
		try {
			const read = await reader.read(f);
			// The desktop app saves media only; a document is kept by this tab, like a picked file.
			if (save && f.mediaType !== "document") {
				const saved = await save(read.url, { name: f.name, folder });
				if (!saved.ok) throw new Error(saved.error);
				const row = await addLocalDesktopFile({ linkId: saved.link.id, name: saved.link.name, size: saved.link.size, type: saved.link.type, folder });
				if (!row) throw new Error("The file was saved, but this browser could not list it");
			} else {
				let res: Response;
				try {
					res = await fetch(read.url, { credentials: "omit" });
				} catch {
					throw new Error("this host does not let a browser tab download it; use the desktop app");
				}
				if (!res.ok) throw new Error(`the host answered ${res.status}`);
				const blob = await res.blob();
				const file = new File([blob], f.name, { type: blob.type || f.mimeType || "" });
				const { added: kept, skipped } = await addLocalFiles([file]);
				if (!kept.length) throw new Error(skipped[0] ?? "this browser did not keep it");
			}
			added++;
		} catch (e) {
			failed.push({ name: f.name, reason: e instanceof Error ? e.message : String(e) });
		}
	}
	onProgress?.(manifest.files.length, manifest.files.length);
	return { added, failed, via: save ? "desktop" : "tab" };
}
