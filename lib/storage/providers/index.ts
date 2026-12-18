/**
 * The storage provider registry: the storage plugins this install has
 * (integrations/<id>/reader.ts), and the calls core makes through them. Callers
 * parse a link, get its reader or ask for a folder's public listing here, and
 * never name a provider.
 *
 * Browser-safe, like the readers: a guest's tab and the desktop app import it.
 * It imports each plugin's reader.ts only (integrations/AGENTS.md).
 */

import { dropboxStorage } from "@/integrations/dropbox/reader";
import { googleDriveStorage } from "@/integrations/google-drive/reader";
import { huggingFaceStorage } from "@/integrations/huggingface/reader";
import { s3Storage } from "@/integrations/s3/reader";
import {
	type PageReader,
	type ShareCredentials,
	type SharedFileLink,
	type ShareItem,
	type ShareLink,
	ShareLinkError,
	SHARE_PROVIDER_LABEL,
	type ShareProvider,
	type ShareReader,
	type StorageProvider,
} from "./types";

export * from "./types";

/**
 * Every storage plugin that reads links, in the order a pasted link is offered
 * to them. This is the browser's half of the registry: lib/storage/registry.ts
 * lists each plugin's whole definition for the server, and a browser bundle
 * cannot import that (it holds the writers and the sign-ins), so a plugin with
 * a reader is listed here too. test/storage-registry.test.ts fails when the two
 * lists differ.
 *
 * Not on the seam yet: this second list of the readers, keep in step with
 * `definitions()` in lib/storage/registry.ts (same plugins, same order).
 */
export const ALL_STORAGE_PROVIDERS: readonly StorageProvider[] = [googleDriveStorage, dropboxStorage, s3Storage, huggingFaceStorage];

// A listed plugin's label is known wherever labels are looked up by stored value.
for (const p of ALL_STORAGE_PROVIDERS) SHARE_PROVIDER_LABEL[p.provider] ??= p.label;

/**
 * Whether a plugin (by its folder id, "google-drive") is present here.
 * STORAGE_PROVIDERS (a comma list of plugin ids such as "google-drive,s3", or
 * "none") narrows them; unset means all. A plugin left out is gone entirely,
 * no-app mode included. A browser bundle reads PUBLIC_STORAGE_PROVIDERS, so
 * set both to narrow a guest's tab too.
 */
export function storagePluginPresent(
	id: string,
	list: string | undefined = process.env.STORAGE_PROVIDERS ?? process.env.PUBLIC_STORAGE_PROVIDERS,
): boolean {
	const raw = list?.trim();
	if (!raw) return true;
	if (raw.toLowerCase() === "none") return false;
	return raw.split(",").some((s) => s.trim().toLowerCase() === id);
}

/** The plugins that are present here (storagePluginPresent). */
export function storageProviders(
	list: string | undefined = process.env.STORAGE_PROVIDERS ?? process.env.PUBLIC_STORAGE_PROVIDERS,
): readonly StorageProvider[] {
	if (!list?.trim()) return ALL_STORAGE_PROVIDERS;
	return ALL_STORAGE_PROVIDERS.filter((p) => storagePluginPresent(p.id, list));
}

/** The plugin behind a stored provider value ("google_drive"), when it is present. */
export function storageProvider(provider: ShareProvider): StorageProvider | null {
	return storageProviders().find((p) => p.provider === provider) ?? null;
}

/** The provider and parsed root of a pasted folder or file link; null when no plugin here reads it. */
export function parseShareLink(link: string): ShareLink | null {
	for (const p of storageProviders()) {
		const parsed = p.parseLink(link);
		if (parsed) return parsed;
	}
	return null;
}

/** The names of the providers whose links are read here, for a message: "Google Drive, Dropbox, S3 or Hugging Face". */
export function storageProviderNames(): string {
	const names = storageProviders().map((p) => p.label);
	if (names.length <= 1) return names[0] ?? "";
	return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/** What to say about a link no plugin here reads. */
export function unsupportedShareLink(): ShareLinkError {
	const names = storageProviderNames();
	return new ShareLinkError(
		"unsupported",
		names
			? `That is not a ${names} shared link. Paste the folder's share link.`
			: "Shared folder links are switched off here.",
	);
}

/** The reader for a parsed link. Throws ShareLinkError when its plugin is absent or lacks a credential. */
export function shareReader(link: ShareLink, creds: ShareCredentials): ShareReader {
	const p = storageProvider(link.provider);
	if (!p) throw unsupportedShareLink();
	return p.reader(link, creds);
}

/**
 * No-app mode: the media files of a public folder link, read from its share
 * pages by whichever plugin knows the link. Null when none does (nothing is
 * read). `what` builds the name an error uses for the folder from the
 * provider's label, such as (label) => `the ${label} folder`.
 */
export function scrapeShareFolder(
	url: string,
	opts: { readPage: PageReader; what: (label: string) => string },
): Promise<SharedFileLink[]> | null {
	for (const p of storageProviders()) {
		const found = p.scrapeFolder?.(url, { readPage: opts.readPage, what: opts.what(p.label) });
		if (found) return found;
	}
	return null;
}

/**
 * A share link to one public file, rewritten by its plugin to the address that
 * answers with the bytes, with the plugin's id; null when no plugin here knows it.
 */
export function directShareFileUrl(u: URL): { id: string; url: string } | null {
	for (const p of storageProviders()) {
		const url = p.directFileUrl?.(u);
		if (url) return { id: p.id, url };
	}
	return null;
}

export interface ShareWalk {
	files: Array<ShareItem & { folderPath: string }>;
	foldersVisited: number;
	truncated: boolean;
}

/**
 * Every file under the link's folder, breadth first, with the folder path
 * each sits in ("" for the top). Bounded: a pasted link can be any size.
 */
export async function walkShare(
	reader: ShareReader,
	limits: { recursive?: boolean; maxFiles?: number; maxFolders?: number } = {},
): Promise<ShareWalk> {
	const maxFiles = limits.maxFiles ?? 500;
	const maxFolders = limits.maxFolders ?? 50;
	const root = await reader.root();
	if (root.type === "file") return { files: [{ ...root, folderPath: "" }], foldersVisited: 0, truncated: false };
	const queue: Array<{ id: string | undefined; path: string }> = [{ id: undefined, path: "" }];
	const seen = new Set<string>();
	const files: ShareWalk["files"] = [];
	let foldersVisited = 0;
	while (queue.length) {
		const next = queue.shift() as { id: string | undefined; path: string };
		const key = next.id ?? "\u0000root";
		if (seen.has(key)) continue;
		seen.add(key);
		if (foldersVisited >= maxFolders || files.length >= maxFiles) return { files, foldersVisited, truncated: true };
		foldersVisited++;
		for (const item of await reader.list(next.id)) {
			if (item.type === "folder") {
				if (limits.recursive) queue.push({ id: item.id, path: next.path ? `${next.path}/${item.name}` : item.name });
				continue;
			}
			if (files.length >= maxFiles) return { files, foldersVisited, truncated: true };
			files.push({ ...item, folderPath: next.path });
		}
	}
	return { files, foldersVisited, truncated: false };
}
