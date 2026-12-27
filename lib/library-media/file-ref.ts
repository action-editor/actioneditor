/**
 * What the source tools call a My Files item's file.
 *
 * The library lists a file by its item's id. Transcripts, indexes, clip ideas
 * and a pipeline's selection name a file by provider and file id instead, and
 * which pair that is depends on where the file is kept:
 *
 *   - in HighLevel: the media id, under "SharedStorage" (this site's shared
 *     location) or "HighLevel" (a location of the person's own);
 *   - added from a connected provider's folder: that provider's own file id;
 *   - a link kept as it is, or a copy in the person's own folder (Google Drive,
 *     Dropbox, a Hugging Face bucket): the item's id, under "url";
 *   - a file of a pasted folder link: the item's id, under "Share".
 *
 * The last two are the person's to read because the item is theirs
 * (LIBRARY_ITEM_SOURCES in lib/media/named-files.ts).
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeSelectedFileSource, SHARED_STORAGE_SOURCE_ID, sharedGhlLocationIdHere } from "@/lib/pipeline/selected-files";
import { SHARE_SELECTED_PROVIDER, shareSelectedSourceId } from "@/lib/share/links";
import { ledgerLocationsByUrl } from "@/lib/storage/object-ledger";

/** The columns of library_items a file's name is made from. */
export interface LibraryFileRow {
	id: string;
	source?: string | null;
	source_id?: string | null;
	url?: string | null;
	source_meta?: Record<string, unknown> | null;
}

/** A file as source_transcribe, source_index_vision and source_select_for_pipeline take it. */
export interface LibraryFileRef {
	provider: string;
	sourceId: string;
	fileId: string;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The location in HighLevel's filesafe address (`…/filesafe.space/{location}/media/…`). Its newer address names none. */
const locationInAddress = (url: string): string | null => /filesafe\.space\/([^/]+)\/media\//.exec(url)?.[1] ?? null;

/**
 * The file of an item that is its only name: the item's own id, under "url" or
 * "Share". Null for any other item. The one name that is proof of whose file
 * it is, since the database makes the id: `source_id` and `source_meta` hold
 * whatever the item was saved with.
 */
export function itemNamedFileRef(row: LibraryFileRow): LibraryFileRef | null {
	if (row.source === "url") return { provider: "url", sourceId: "url", fileId: row.id };
	if (row.source !== "share") return null;
	const link = textOf(row.source_meta?.shareLinkId);
	return { provider: SHARE_SELECTED_PROVIDER, sourceId: link ? shareSelectedSourceId(link) : "", fileId: row.id };
}

/**
 * Each item's file, by item id: what to call it, not a permission. An item is
 * left out when nothing says which HighLevel location its file is in: a wrong
 * name would be refused, or start a second transcript of the same file.
 */
export async function libraryFileRefs(supabase: SupabaseClient, rows: readonly LibraryFileRow[]): Promise<Map<string, LibraryFileRef>> {
	const out = new Map<string, LibraryFileRef>();
	const inHighLevel: Array<{ id: string; mediaId: string; url: string }> = [];
	for (const row of rows) {
		const meta = row.source_meta ?? {};
		const url = textOf(row.url);
		const providerFileId = textOf(meta.providerFileId);
		const provider = textOf(meta.provider);
		if (provider && providerFileId) {
			const n = normalizeSelectedFileSource(provider, textOf(meta.providerSourceId) || provider, url);
			out.set(row.id, { provider: n.provider, sourceId: n.sourceId, fileId: providerFileId });
			continue;
		}
		const byItem = itemNamedFileRef(row);
		if (byItem) {
			out.set(row.id, byItem);
			continue;
		}
		const mediaId = textOf(row.source_id);
		if (row.source === "ghl" && mediaId && url) inHighLevel.push({ id: row.id, mediaId, url });
	}
	// The upload's own record says where a file is when its address does not.
	const recorded = await ledgerLocationsByUrl(
		inHighLevel.filter((f) => !locationInAddress(f.url)).map((f) => f.url),
		supabase,
	);
	for (const { id, mediaId, url } of inHighLevel) {
		const location = locationInAddress(url) ?? recorded.get(url);
		if (!location) continue;
		const shared = location === sharedGhlLocationIdHere();
		out.set(id, { provider: shared ? "SharedStorage" : "HighLevel", sourceId: shared ? SHARED_STORAGE_SOURCE_ID : location, fileId: mediaId });
	}
	return out;
}
