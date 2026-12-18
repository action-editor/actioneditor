/**
 * Google Drive folders and files shared "Anyone with the link", read through
 * the Drive API v3 with an API key (no sign-in). The Drive API answers browser
 * pages too, so a guest's tab can use this module with a key restricted to our
 * site; the server sends that site as Referer so one restricted key serves both.
 *
 * A file whose owner stopped viewers downloading (copyRequiresWriterPermission)
 * reports canDownload false and is never read.
 *
 * Items shared only with the person need their Google sign-in through Google
 * Picker (stage 2, D2). This module takes an OAuth access token instead of the
 * key for that case.
 *
 * With neither a key nor a token, the plugin reads public links from Google's
 * own pages (./scrape.ts, no-app mode, best-effort).
 *
 * Browser-safe: plain fetch, no env reads (integrations/AGENTS.md, reader.ts).
 */

import {
	type FetchLike,
	plainHttpsUrl,
	type ShareItem,
	type ShareLink,
	ShareLinkError,
	type ShareReader,
	type ShareRoot,
	type StorageProvider,
} from "@/lib/storage/providers/types";
import { driveDirectFileUrl, driveScrapeReader, scrapeDriveFolder } from "./scrape";

export {
	driveDirectFileUrl,
	driveFolderId,
	driveScrapeReader,
	parseDriveEmbeddedChildFolders,
	parseDriveEmbeddedEntries,
	parseDriveEmbeddedFolder,
	scrapeDriveFolder,
} from "./scrape";

const API = "https://www.googleapis.com/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const FIELDS = "id,name,mimeType,size,modifiedTime,resourceKey,capabilities(canDownload)";
const MAX_PAGES = 20;

/** drive.google.com/drive/folders/<id>, …/drive/u/0/folders/<id>, /file/d/<id>, /open?id=<id>. */
export function parseDriveShareLink(link: string): ShareLink | null {
	const u = plainHttpsUrl(link);
	if (!u) return null;
	const host = u.hostname.toLowerCase();
	if (host !== "drive.google.com" && host !== "www.drive.google.com") return null;
	const resourceKey = u.searchParams.get("resourcekey") || u.searchParams.get("resourceKey");
	const folder = u.pathname.match(/^\/drive(?:\/u\/\d+)?\/folders\/([A-Za-z0-9_-]{10,})/)?.[1];
	if (folder) return { provider: "google_drive", url: u.href, kind: "folder", id: folder, resourceKey };
	const file =
		u.pathname.match(/^\/file(?:\/u\/\d+)?\/d\/([A-Za-z0-9_-]{10,})/)?.[1] ??
		(u.pathname === "/open" || u.pathname === "/uc" ? u.searchParams.get("id") : null);
	if (file && /^[A-Za-z0-9_-]{10,}$/.test(file)) {
		return { provider: "google_drive", url: u.href, kind: "file", id: file, resourceKey };
	}
	return null;
}

export interface DriveShareOptions {
	/** An API key, or a Google OAuth access token for the person (Bearer). */
	apiKey?: string | null;
	accessToken?: string | null;
	/** Sent as Referer when the key is restricted to a site and this is not a browser. */
	referer?: string | null;
	fetch?: FetchLike;
}

interface DriveFile {
	id?: string;
	name?: string;
	mimeType?: string;
	size?: string;
	modifiedTime?: string;
	resourceKey?: string;
	capabilities?: { canDownload?: boolean };
}

export function driveShareReader(link: Extract<ShareLink, { provider: "google_drive" }>, opts: DriveShareOptions): ShareReader {
	if (!opts.apiKey && !opts.accessToken) {
		throw new ShareLinkError("not_configured", "Reading Google Drive links is not set up here (no Drive API key).");
	}
	const doFetch: FetchLike = opts.fetch ?? ((i, init) => fetch(i, init));
	// Resource keys of every folder and file seen, so later calls can send them back.
	const keys = new Map<string, string>();
	if (link.resourceKey) keys.set(link.id, link.resourceKey);
	let rootPromise: Promise<ShareRoot> | null = null;

	function headersFor(ids: string[]): Record<string, string> {
		const h: Record<string, string> = {};
		if (opts.accessToken) h.Authorization = `Bearer ${opts.accessToken}`;
		if (opts.referer) h.Referer = opts.referer;
		const rk = ids.filter((id) => keys.has(id)).map((id) => `${id}/${keys.get(id)}`);
		if (rk.length) h["X-Goog-Drive-Resource-Keys"] = rk.join(",");
		return h;
	}
	function withKey(url: string): string {
		return opts.accessToken || !opts.apiKey ? url : `${url}${url.includes("?") ? "&" : "?"}key=${encodeURIComponent(opts.apiKey)}`;
	}

	async function fail(res: Response, what: string): Promise<never> {
		const text = await res.text().catch(() => "");
		if (res.status === 404) {
			throw new ShareLinkError(
				"not_found",
				opts.accessToken
					? "Google Drive says that item does not exist or your Google account cannot open it."
					: "Google Drive says that item does not exist or is not shared as 'Anyone with the link'. Share it that way, or connect your Google account.",
			);
		}
		if (res.status === 403 && /cannotDownload|downloadQuota|copyRequiresWriterPermission/i.test(text)) {
			throw new ShareLinkError("downloads_off", "The owner of that Drive file turned off downloading for viewers.");
		}
		// A key that may not call Drive from here (a browser key used by a server,
		// the API off): Google says "Permission denied on the service." with
		// ACCESS_DENIED, or names the key. A private file answers 404, not this.
		if (
			res.status === 403 &&
			/API key|keyInvalid|refer+er|API_KEY|Permission denied on the service|ACCESS_DENIED|SERVICE_DISABLED|accessNotConfigured/i.test(text)
		) {
			const said = text.match(/"message":\s*"([^"]{1,200})"/)?.[1];
			throw new ShareLinkError(
				"not_configured",
				`The Google Drive API key here is not allowed to make this request${said ? ` (Google: ${said})` : ""}.`,
			);
		}
		if (res.status === 401 || res.status === 403) {
			// A connected Drive cannot help: its drive.file scope sees only what this app made (./connect.ts).
			throw new ShareLinkError(
				"needs_connection",
				"That Drive item is not shared with \"Anyone with the link\". Ask its owner to share it that way, or download the files and upload them.",
			);
		}
		throw new ShareLinkError("provider", `Google Drive ${what} failed (${res.status})`);
	}

	function toItem(f: DriveFile): ShareItem | null {
		if (!f.id) return null;
		if (f.resourceKey) keys.set(f.id, f.resourceKey);
		const isFolder = f.mimeType === FOLDER_MIME;
		// Docs, Sheets and the like have no bytes to download.
		if (!isFolder && f.mimeType?.startsWith("application/vnd.google-apps.")) return null;
		return {
			id: f.id,
			type: isFolder ? "folder" : "file",
			name: f.name || "Untitled",
			size: f.size ? Number(f.size) : undefined,
			mimeType: isFolder ? undefined : f.mimeType,
			modifiedAt: f.modifiedTime,
			canDownload: f.capabilities?.canDownload ?? true,
			...(f.resourceKey ? { resourceKey: f.resourceKey } : {}),
		};
	}

	function root(): Promise<ShareRoot> {
		rootPromise ??= (async () => {
			const res = await doFetch(withKey(`${API}/${encodeURIComponent(link.id)}?fields=${FIELDS}&supportsAllDrives=true`), {
				headers: headersFor([link.id]),
			});
			if (!res.ok) await fail(res, "link lookup");
			const item = toItem((await res.json()) as DriveFile);
			if (!item) throw new ShareLinkError("unsupported", "That Drive item is a Google Doc, Sheet or Slide, not a media file or folder.");
			return { ...item, provider: "google_drive", title: item.name };
		})();
		return rootPromise;
	}

	return {
		link,
		root,
		async list(folderId) {
			const r = await root();
			if (r.type !== "folder") return [r];
			const id = folderId || r.id;
			const out: ShareItem[] = [];
			let pageToken = "";
			for (let page = 0; page < MAX_PAGES; page++) {
				const q = encodeURIComponent(`'${id.replace(/'/g, "")}' in parents and trashed = false`);
				const url = withKey(
					`${API}?q=${q}&fields=nextPageToken,files(${FIELDS})&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`,
				);
				const res = await doFetch(url, { headers: headersFor([id]) });
				if (!res.ok) {
					if (out.length > 0) break;
					await fail(res, "listing");
				}
				const data = (await res.json()) as { files?: DriveFile[]; nextPageToken?: string };
				for (const f of data.files ?? []) {
					const it = toItem(f);
					if (it) out.push(it);
				}
				if (!data.nextPageToken) break;
				pageToken = data.nextPageToken;
			}
			return out;
		},
		async read(item) {
			if (item.canDownload === false) {
				throw new ShareLinkError("downloads_off", `The owner of "${item.name}" turned off downloading for viewers.`);
			}
			if (!opts.accessToken) {
				// A file open to anyone with the link downloads from Google's own
				// address with no key: nothing secret in it, so it can be handed to
				// a box. confirm=t skips the "too large to scan" page. A page on
				// our site cannot load it (CORP same-site, seen 2026-11-27).
				const rk = item.resourceKey ?? keys.get(item.id);
				return {
					url: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(item.id)}&export=download&confirm=t${rk ? `&resourcekey=${encodeURIComponent(rk)}` : ""}`,
					portable: true,
					crossSiteBlocked: true,
				};
			}
			if (item.resourceKey) keys.set(item.id, item.resourceKey);
			return {
				url: `${API}/${encodeURIComponent(item.id)}?alt=media&supportsAllDrives=true`,
				headers: headersFor([item.id]),
				// A Bearer token has to stay with the code that holds it.
				portable: false,
			};
		},
	};
}

/** The Google Drive storage plugin, as the registry lists it (lib/storage/providers). */
export const googleDriveStorage: StorageProvider = {
	id: "google-drive",
	provider: "google_drive",
	label: "Google Drive",
	parseLink: parseDriveShareLink,
	levels: (creds) => ({
		noApp: true,
		api: Boolean(creds.googleDrive?.apiKey || creds.googleDrive?.accessToken),
		account: Boolean(creds.googleDrive?.accessToken),
	}),
	reader(link, creds) {
		if (link.provider !== "google_drive") throw new ShareLinkError("unsupported", "That is not a Google Drive link.");
		// No key and no sign-in: public links are still read, from Google's pages.
		if (!creds.googleDrive?.apiKey && !creds.googleDrive?.accessToken) return driveScrapeReader(link, { fetch: creds.fetch });
		return driveShareReader(link, { ...creds.googleDrive, fetch: creds.fetch });
	},
	scrapeFolder: scrapeDriveFolder,
	directFileUrl: driveDirectFileUrl,
};
