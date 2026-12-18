/**
 * A downloads block's files (lib/pages/blocks/downloads.ts): what each is
 * called once downloaded and where its link goes. Shared by the block's view
 * (components/pages/downloads.tsx) and the server route that hands over files
 * kept on other sites (/api/pages/files), so both give a file one name. Pure.
 */

import { items, str } from "./fields";
import type { PageBlock } from "./types";

export interface DownloadFile {
	/** Shown under the picture; the file's own name when the owner gave none. */
	name: string;
	/** The picture shown, or "" for a file with none. */
	src: string;
	alt: string;
	/** What is downloaded: the owner's "file to download instead", else the picture. */
	address: string;
	/** Unique within the block. Has no ending when the address shows none (see `withType`). */
	filename: string;
}

const ENDING = /\.([a-z0-9]{1,8})$/i;

/** The endings of the types a press kit holds, for an address that shows none. */
const TYPE_ENDINGS: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/avif": "avif",
	"image/svg+xml": "svg",
	"application/pdf": "pdf",
	"application/zip": "zip",
	"video/mp4": "mp4",
	"video/webm": "webm",
};

/** A name any system can save: no slashes, reserved or control characters, not hidden, not endless. */
export function safeFilename(name: string): string {
	return (
		name
			// biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point
			.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
			.replace(/\s+/g, " ")
			.replace(/^[.\s]+|[.\s]+$/g, "")
			.slice(0, 120)
			.trim()
	);
}

/** The last part of an address's path, decoded: "/a/Logo%20dark.png?x=1" → "Logo dark.png". */
function lastPart(address: string): string {
	let path = "";
	try {
		path = new URL(address, "https://this.site").pathname;
	} catch {
		return "";
	}
	const last = path.slice(path.lastIndexOf("/") + 1);
	try {
		return safeFilename(decodeURIComponent(last));
	} catch {
		return safeFilename(last);
	}
}

export function downloadFiles(props: Record<string, unknown>): DownloadFile[] {
	const taken = new Set<string>();
	const out: DownloadFile[] = [];
	for (const item of items(props, "items")) {
		const src = str(item, "src");
		const address = str(item, "file") || src;
		if (!address) continue;
		const own = lastPart(address);
		const ending = ENDING.exec(own)?.[1]?.toLowerCase() ?? "";
		const named = safeFilename(str(item, "name"));
		// "Logo.png" typed as the name keeps one ending, not two.
		const typed = named && ending && named.toLowerCase().endsWith(`.${ending}`) ? named.slice(0, -ending.length - 1) : named;
		const base = typed || own.replace(ENDING, "") || `file-${out.length + 1}`;
		const called = (n: number) => `${n > 1 ? `${base} (${n})` : base}${ending ? `.${ending}` : ""}`;
		let n = 1;
		while (taken.has(called(n).toLowerCase())) n++;
		taken.add(called(n).toLowerCase());
		out.push({ name: str(item, "name") || own || base, src, alt: str(item, "alt"), address, filename: called(n) });
	}
	return out;
}

/** The filename, with the ending of the type the file was served as when the address showed none. */
export function withType(filename: string, type: string | null | undefined): string {
	const known = TYPE_ENDINGS[(type ?? "").split(";")[0].trim().toLowerCase()];
	if (!known || ENDING.test(filename)) return filename;
	return `${filename}.${known}`;
}

/** A file on another site: a browser ignores `download` on those, and may not be allowed to read them. */
export function onAnotherSite(address: string): boolean {
	return !address.startsWith("/");
}

/** Where a file's link goes: the file itself on this site, else this server's copy-through for the page showing it. */
export function downloadHref(pagePath: string, address: string): string {
	return onAnotherSite(address) ? `/api/pages/files?${new URLSearchParams({ page: pagePath, file: address })}` : address;
}

/** The file at `address` in one of the page's shown downloads blocks, or null: the route serves nothing else. */
export function findDownload(blocks: readonly PageBlock[], address: string): DownloadFile | null {
	for (const block of blocks) {
		if (block.type !== "downloads" || block.hidden) continue;
		const found = downloadFiles(block.props).find((f) => f.address === address);
		if (found) return found;
	}
	return null;
}
