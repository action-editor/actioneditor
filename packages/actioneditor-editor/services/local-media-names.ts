/**
 * The names of the media a project saved on this device holds by `local://`
 * src (a guest's project, or a local_ template).
 *
 * A saved edit names a file only by its src, so an open built every such item
 * with its blob id for a name (lib/template/converter.ts, getOrCreateMediaItem):
 * the library tile showed the id, a photo export made from it was kept on This
 * computer as "<blob id>.png", and the same-name-and-size match that finds the
 * file on This computer an item is (findLocalSourceForMedia, the keep rule in
 * services/guest-library-keep.ts) found nothing. A save now lists each item's
 * name and kind beside the edit (`media` on its row, services/local-projects.ts),
 * and an open names the items from that list.
 *
 * A project saved before the list: an item is named after the file on This
 * computer that is its blob or was made from it, else the name the blob was
 * stored with (an import stores the File itself), else it keeps its blob id as
 * before. Only items still named by their blob id are renamed; a cloud
 * template has no `local://` srcs, so nothing here touches one.
 *
 * Browser-safe; nothing here talks to a server.
 */

import { localMediaIdOf } from "@/lib/editor/session";
import { type LocalLibraryEntry, readLocalTemplate } from "./local-projects";
import { loadMediaRecord } from "./media-storage";

export type MediaKind = LocalLibraryEntry["type"];

/** The fields of a library item naming reads and writes. */
export interface NameableItem {
	name: string;
	type: string;
	originalUrl?: string;
}

/** What an item is called again, and its kind when that is known. */
export interface MediaName {
	name: string;
	type?: MediaKind;
}

const KINDS = new Set<string>(["video", "audio", "image"]);

/** A file's kind from its MIME type, else its extension. Null for anything that is not media. */
export function mediaKindOf(mime: string | null | undefined, name?: string | null): MediaKind | null {
	const type = (mime ?? "").toLowerCase();
	if (type.startsWith("video/")) return "video";
	if (type.startsWith("audio/")) return "audio";
	if (type.startsWith("image/")) return "image";
	const ext = (name ?? "").split(".").pop()?.toLowerCase() ?? "";
	if (/^(mp4|m4v|mov|webm|mkv|avi)$/.test(ext)) return "video";
	if (/^(mp3|m4a|wav|aac|flac|ogg|opus)$/.test(ext)) return "audio";
	if (/^(png|jpe?g|gif|webp|bmp|svg|avif)$/.test(ext)) return "image";
	return null;
}

/**
 * The items named again by `lookup` (by blob id). Only an item whose name is
 * still its blob id, the name an open gives one, changes; its kind changes
 * only between the three media kinds.
 */
export function namedLocalMedia<T extends NameableItem>(
	items: readonly T[],
	lookup: (blobId: string) => MediaName | null | undefined,
): T[] {
	return items.map((item) => {
		const blobId = localMediaIdOf(item.originalUrl);
		if (!blobId || item.name !== blobId) return item;
		const found = lookup(blobId);
		const name = found?.name?.trim();
		if (!found || !name || name === blobId) return item;
		const type = found.type && KINDS.has(found.type) && KINDS.has(item.type) ? found.type : item.type;
		return { ...item, name, type };
	});
}

/** A stored blob's own name: an import keeps the File it read, name and all. */
function storedName(blob: Blob | null | undefined): string {
	const name = typeof File !== "undefined" && blob instanceof File ? blob.name.trim() : "";
	return name && name !== "blob" ? name : "";
}

/**
 * Opening `templateId`: its items held by `local://` src get back the names
 * the save listed, else the fallbacks above. Never throws: an item nothing
 * names keeps the name it has.
 */
export async function nameLocalMedia<T extends NameableItem>(items: readonly T[], templateId: string): Promise<T[]> {
	const unnamed = new Set<string>();
	for (const item of items) {
		const blobId = localMediaIdOf(item.originalUrl);
		if (blobId && item.name === blobId) unnamed.add(blobId);
	}
	if (!unnamed.size) return [...items];
	try {
		const row = await readLocalTemplate(templateId).catch(() => null);
		const names = new Map<string, MediaName>();
		for (const entry of [...(row?.media ?? []), ...(row?.library ?? [])]) {
			if (unnamed.has(entry.blobId) && !names.has(entry.blobId)) names.set(entry.blobId, entry);
		}
		const left = [...unnamed].filter((id) => !names.has(id));
		if (left.length) {
			// Read only when the list leaves an item unnamed; the store's import stays light.
			const { listLocalSourceLinks } = await import("./local-sources");
			const files = (await listLocalSourceLinks().catch(() => null)) ?? [];
			for (const blobId of left) {
				const file =
					files.find((f) => f.mediaBlobId === blobId) ?? files.find((f) => f.mediaIds.includes(blobId));
				if (file?.name) {
					names.set(blobId, { name: file.name, ...kindOf(file.type, file.name) });
					continue;
				}
				const record = await loadMediaRecord(blobId).catch(() => null);
				const name = storedName(record?.blob);
				if (name) names.set(blobId, { name, ...kindOf(record?.blob?.type, name) });
			}
		}
		return namedLocalMedia(items, (blobId) => names.get(blobId));
	} catch (err) {
		console.warn("[local-media-names] media kept their ids for names:", err);
		return [...items];
	}
}

function kindOf(mime: string | null | undefined, name: string): { type?: MediaKind } {
	const type = mediaKindOf(mime, name);
	return type ? { type } : {};
}

/** Extensions a photo project's name may end in when it was opened from a file. */
const PICTURE_OR_VIDEO_EXT = /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif|tiff?|svg|mp4|m4v|mov|webm|mkv)$/i;

/**
 * The file a photo export is put in the library as. A photo opened from
 * "beach.png" exports "beach edit.png" (it was "beach.png.png", and
 * "<blob id>.png" for a picture an open had named by its blob); a photo
 * project with a plain name exports "<name>.png".
 */
export function photoExportName(name: string | null | undefined): string {
	const base = (name ?? "").trim() || "photo";
	const stem = base.replace(PICTURE_OR_VIDEO_EXT, "").trim();
	return stem && stem !== base ? `${stem} edit.png` : `${base}.png`;
}
