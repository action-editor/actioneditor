/**
 * Listing a HighLevel folder and moving a file in one, for core's server-side
 * browse (lib/mcp/provider-list.ts: MCP folder tools on a person's own
 * location or on My Files in the shared one). HighLevel's own: only this
 * plugin calls HighLevel's media API. Core keeps what is not HighLevel's: whose folder it is, and the
 * item shape it answers with.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { listFolderThroughIndex } from "./folder-index";
import { type GhlFolderListResult, listGhlFolderChildren } from "./media-list";
import { relocateGhlMedia } from "./media-relocate";
import type { FileIndexScope } from "@/lib/storage/provider-file-index";

export type HighLevelListing = Pick<GhlFolderListResult, "items" | "error">;

/**
 * One folder's children: through our own index when `index` is given (it asks
 * HighLevel only when the index cannot be trusted), else straight from
 * HighLevel. Every page is read.
 */
export async function listHighLevelFolder(
	token: string,
	locationId: string,
	parentId: string,
	index?: { supabase: SupabaseClient; scope: FileIndexScope; fresh?: boolean },
): Promise<HighLevelListing> {
	return index
		? listFolderThroughIndex({ supabase: index.supabase, scope: index.scope, token, folderId: parentId, fresh: index.fresh })
		: listGhlFolderChildren({ token, locationId, parentId });
}

/**
 * Move one file between folders of a location, keeping its name. HighLevel
 * cannot move a file, so it is copied, confirmed and the old one deleted
 * (integrations/highlevel/media-relocate.ts): the file gets a new id. `movedIds`: every id
 * the file had (a large file is several parts).
 */
export async function moveHighLevelFile(opts: {
	supabase: SupabaseClient;
	userId: string;
	token: string;
	locationId: string;
	fromFolderId: string;
	toFolderId: string;
	mediaId: string;
	name: string;
	provider: "SharedStorage" | "HighLevel";
}): Promise<{ mediaId: string; movedIds: string[] }> {
	const moved = await relocateGhlMedia({
		supabase: opts.supabase,
		userId: opts.userId,
		target: { token: opts.token, locationId: opts.locationId, fromFolderId: opts.fromFolderId, toFolderId: opts.toFolderId },
		mediaId: opts.mediaId,
		name: opts.name,
		provider: opts.provider,
	});
	return { mediaId: moved.mediaId, movedIds: moved.parts.map((p) => p.oldId) };
}
