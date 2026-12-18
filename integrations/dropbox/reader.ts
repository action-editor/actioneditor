/**
 * Dropbox shared links (/scl/fo/…, /scl/fi/…, and the older /sh/… and /s/…),
 * read through the Dropbox API with `shared_link` arguments
 * (files/list_folder, sharing/get_shared_link_metadata,
 * sharing/get_shared_link_file). Every call needs a token: the person's own
 * Dropbox connection, or one our app holds. The API answers browser pages, so
 * a guest's tab can use this once the guest signs in to Dropbox (PKCE, no
 * secret). Items inside a link have no path of their own, so an item's id is
 * its path under the link ("/clips/a.mp4").
 *
 * A download is a POST carrying the token, never a URL that can be handed on
 * (`portable: false`): the server streams it, or the tab or desktop app that
 * holds the token reads it.
 *
 * With no token, a public folder can still be listed from its share page
 * (./scrape.ts, no-app mode); the reader itself needs the token.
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
import { dropboxDirectFileUrl, scrapeDropboxFolder } from "./scrape";

export { dropboxDirectFileUrl, dropboxFolderUrl, parseDropboxFolder, scrapeDropboxFolder } from "./scrape";

const API = "https://api.dropboxapi.com/2";
const CONTENT = "https://content.dropboxapi.com/2";
const MAX_PAGES = 20;

export function parseDropboxShareLink(link: string): ShareLink | null {
	const u = plainHttpsUrl(link);
	if (!u) return null;
	const host = u.hostname.toLowerCase();
	if (host !== "dropbox.com" && host !== "www.dropbox.com") return null;
	if (!/^\/(?:scl\/f[io]|sh|s)\//.test(u.pathname)) return null;
	// dl / raw only change how the page answers; the API wants the link itself.
	u.searchParams.delete("dl");
	u.searchParams.delete("raw");
	u.hostname = "www.dropbox.com";
	u.hash = "";
	return { provider: "dropbox", url: u.href };
}

export interface DropboxShareOptions {
	token: string;
	password?: string | null;
	fetch?: FetchLike;
}

/** Dropbox-API-Arg must be ASCII: everything else goes as \uXXXX. */
function apiArg(value: unknown): string {
	return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

interface DropboxEntry {
	".tag"?: string;
	id?: string;
	name?: string;
	size?: number;
	client_modified?: string;
	server_modified?: string;
	link_permissions?: { allow_download?: boolean };
}

export function dropboxShareReader(link: Extract<ShareLink, { provider: "dropbox" }>, opts: DropboxShareOptions): ShareReader {
	const doFetch: FetchLike = opts.fetch ?? ((i, init) => fetch(i, init));
	const shared = { url: link.url, ...(opts.password ? { password: opts.password } : {}) };
	const auth = { Authorization: `Bearer ${opts.token}` };
	let rootPromise: Promise<ShareRoot> | null = null;

	async function rpc(path: string, body: unknown): Promise<Response> {
		return doFetch(`${API}${path}`, {
			method: "POST",
			headers: { ...auth, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
	}

	async function fail(res: Response, what: string): Promise<never> {
		const text = await res.text().catch(() => "");
		if (res.status === 409) {
			if (/password/i.test(text)) throw new ShareLinkError("password", "That Dropbox link needs its password.");
			if (/not_found|shared_link_not_found/i.test(text)) {
				throw new ShareLinkError("not_found", "Dropbox says that link or file does not exist.");
			}
			if (/access_denied|email_not_verified|team_only|no_permission/i.test(text)) {
				throw new ShareLinkError("needs_connection", "That Dropbox link is not open to anyone with the link. Connect your Dropbox account to read it.");
			}
			if (/download|disallowed/i.test(text)) {
				throw new ShareLinkError("downloads_off", "The owner of that Dropbox link turned off downloads.");
			}
		}
		if (res.status === 401) throw new ShareLinkError("not_configured", "The Dropbox connection here has expired or is not set up.");
		throw new ShareLinkError("provider", `Dropbox ${what} failed (${res.status})`);
	}

	function toItem(e: DropboxEntry, parent: string): ShareItem | null {
		const tag = e[".tag"];
		if ((tag !== "file" && tag !== "folder") || !e.name) return null;
		return {
			id: `${parent.replace(/\/$/, "")}/${e.name}`,
			type: tag,
			name: e.name,
			size: typeof e.size === "number" ? e.size : undefined,
			modifiedAt: e.server_modified ?? e.client_modified,
		};
	}

	function root(): Promise<ShareRoot> {
		rootPromise ??= (async () => {
			const res = await rpc("/sharing/get_shared_link_metadata", shared);
			if (!res.ok) await fail(res, "link lookup");
			const e = (await res.json()) as DropboxEntry;
			const tag = e[".tag"] === "folder" ? "folder" : "file";
			const name = e.name || "Dropbox";
			return {
				provider: "dropbox",
				// The link's own folder is "" (list_folder's root for a shared link).
				id: "",
				type: tag,
				name,
				title: name,
				size: typeof e.size === "number" ? e.size : undefined,
				modifiedAt: e.server_modified ?? e.client_modified,
				canDownload: e.link_permissions?.allow_download ?? true,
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
			const path = folderId && folderId !== "/" ? folderId : "";
			if (path && !path.startsWith("/")) throw new ShareLinkError("not_found", "Not a folder under that Dropbox link.");
			const out: ShareItem[] = [];
			let res = await rpc("/files/list_folder", { path, shared_link: shared });
			for (let page = 0; page < MAX_PAGES; page++) {
				if (!res.ok) {
					if (out.length > 0) break;
					await fail(res, "listing");
				}
				const data = (await res.json()) as { entries?: DropboxEntry[]; has_more?: boolean; cursor?: string };
				for (const e of data.entries ?? []) {
					const it = toItem(e, path);
					if (it) out.push({ ...it, canDownload: r.canDownload });
				}
				if (!data.has_more || !data.cursor) break;
				res = await rpc("/files/list_folder/continue", { cursor: data.cursor });
			}
			return out;
		},
		async read(item) {
			const r = await root();
			if (r.canDownload === false) {
				throw new ShareLinkError("downloads_off", `The owner of that Dropbox link turned off downloads, so "${item.name}" cannot be read.`);
			}
			// A link to one file is read with no path.
			const arg = r.type === "file" ? shared : { ...shared, path: item.id };
			return {
				url: `${CONTENT}/sharing/get_shared_link_file`,
				method: "POST",
				headers: { ...auth, "Dropbox-API-Arg": apiArg(arg) },
				portable: false,
			};
		},
	};
}

/** The Dropbox storage plugin, as the registry lists it (lib/storage/providers). */
export const dropboxStorage: StorageProvider = {
	id: "dropbox",
	provider: "dropbox",
	label: "Dropbox",
	parseLink: parseDropboxShareLink,
	levels: (creds) => ({ noApp: false, api: Boolean(creds.dropbox), account: Boolean(creds.dropbox) }),
	reader(link, creds) {
		if (link.provider !== "dropbox") throw new ShareLinkError("unsupported", "That is not a Dropbox link.");
		if (!creds.dropbox) {
			throw new ShareLinkError(
				"needs_connection",
				"Reading Dropbox links needs a Dropbox connection. Connect your Dropbox account.",
			);
		}
		return dropboxShareReader(link, { token: creds.dropbox.token, password: creds.password, fetch: creds.fetch });
	},
	scrapeFolder: scrapeDropboxFolder,
	directFileUrl: dropboxDirectFileUrl,
};
