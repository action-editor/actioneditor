/**
 * ghl-folder-index.ts — one HighLevel folder, from our own index when it can
 * be trusted and from HighLevel when it cannot.
 *
 * Opening a folder asked HighLevel every time: two calls a folder, again for
 * each further page of the same folder, and more to prove the folder was the
 * caller's. A listing now writes what it returned to `provider_file_index`
 * and, while that is trusted (lib/storage/provider-file-index.ts), the next request
 * for the folder reads it back.
 *
 * Reading is behind FILE_INDEX_READ=1, like the whole-tree walks. Listings
 * write the index with the flag off too.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	type GhlFolderListResult,
	type GhlListedItem,
	isFileInGhlTree,
	isFolderInGhlTree,
	listGhlFolderChildren,
} from "./media-list";
import { sharedGhlLocationId } from "@/lib/ghl/shared-location";
import {
	type FileIndexScope,
	fileIndexReadEnabled,
	fileIndexTrustMs,
	folderListingTrusted,
	ghlIndexScope,
	indexHolds,
	listingMayConfirm,
	readFolderListedAt,
	readIndexedChildren,
	readWalkMeta,
	writeFolderListing,
} from "@/lib/storage/provider-file-index";

/** A person's My Files: their folder tree in the shared location. */
export function sharedFolderScope(userId: string): FileIndexScope {
	return ghlIndexScope(userId, sharedGhlLocationId() ?? "");
}

/**
 * A HighLevel location of someone's own. One index for everyone connected to
 * it; the caller has already checked this person may open the location.
 */
export function locationFolderScope(locationId: string): FileIndexScope {
	return ghlIndexScope("", locationId);
}

export interface IndexedFolderList extends GhlFolderListResult {
	/** True when our own index answered and HighLevel was not asked. */
	fromIndex: boolean;
	/** When this answer was true of HighLevel (ms), or null when not known. */
	asOf: number | null;
	/**
	 * Set when HighLevel could not be asked and the index answered with what
	 * it last saw: why the listing failed.
	 */
	stale?: string;
}

type FolderListDeps = {
	list?: typeof listGhlFolderChildren;
	now?: () => number;
	env?: Record<string, string | undefined>;
};

/**
 * Every child of a folder ("" is the location's root). `fresh` always asks
 * HighLevel. A listing that fails outright is answered with the index's last
 * whole listing of that folder when there is one, marked `stale`.
 */
export async function listFolderThroughIndex(
	opts: {
		supabase: SupabaseClient;
		scope: FileIndexScope;
		token: string;
		folderId: string;
		fresh?: boolean;
	},
	deps: FolderListDeps = {},
): Promise<IndexedFolderList> {
	const now = deps.now ?? Date.now;
	const list = deps.list ?? listGhlFolderChildren;
	const { supabase, scope, folderId } = opts;
	const reading = fileIndexReadEnabled(deps.env);
	const { ok, meta } = await readWalkMeta(supabase, scope);
	const listedAt = ok ? ((await readFolderListedAt(supabase, scope, [folderId]))?.get(folderId) ?? null) : null;

	const fromIndex = async (stale?: string): Promise<IndexedFolderList | null> => {
		const items = (await readIndexedChildren(supabase, scope, folderId)) as GhlListedItem[] | null;
		if (!items) return null;
		return {
			items,
			total: items.length,
			fromIndex: true,
			asOf: listedAt,
			...(stale ? { stale } : {}),
		};
	};

	if (reading && !opts.fresh && folderListingTrusted(listedAt, meta, now(), fileIndexTrustMs(deps.env))) {
		const indexed = await fromIndex();
		if (indexed) return indexed;
	}

	const listStart = now();
	let listed: GhlFolderListResult;
	try {
		listed = await list({ token: opts.token, locationId: scope.locationId, parentId: folderId });
	} catch (err) {
		const indexed =
			reading && listedAt != null ? await fromIndex(err instanceof Error ? err.message : String(err)) : null;
		if (indexed) return indexed;
		throw err;
	}

	if (listed.error && listed.items.length === 0) {
		// A rate limit or an outage: what we last saw there beats an empty folder.
		const indexed = reading && listedAt != null ? await fromIndex(listed.error) : null;
		if (indexed) return indexed;
		return { ...listed, fromIndex: false, asOf: null };
	}

	if (ok) {
		// A capped listing is noted too: every page of a very large folder
		// would otherwise ask HighLevel for the whole folder again.
		await writeFolderListing(supabase, scope, {
			folderId,
			items: listed.items,
			listStart,
			confirm: !listed.error && listingMayConfirm(meta, listStart),
			capped: listed.capped === true,
		});
	}
	return { ...listed, fromIndex: false, asOf: listStart };
}

/**
 * True when `folderId` is the person's root or a folder under it. The index
 * can say yes without a call (its rows only come from listings of their own
 * tree); only HighLevel can say no, so a miss walks as before.
 */
export async function folderInTreeThroughIndex(
	opts: {
		supabase: SupabaseClient;
		scope: FileIndexScope;
		token: string;
		rootFolderId: string;
		folderId: string;
	},
	deps: { live?: typeof isFolderInGhlTree; env?: Record<string, string | undefined> } = {},
): Promise<boolean> {
	const folderId = opts.folderId.trim();
	if (!folderId || folderId === opts.rootFolderId.trim()) return true;
	if (fileIndexReadEnabled(deps.env) && (await indexHolds(opts.supabase, opts.scope, folderId, "folder"))) {
		return true;
	}
	return (deps.live ?? isFolderInGhlTree)({
		token: opts.token,
		locationId: opts.scope.locationId,
		rootFolderId: opts.rootFolderId,
		folderId,
	});
}

/** True when `fileId` is in the person's tree: the index first, then HighLevel. */
export async function fileInTreeThroughIndex(
	opts: {
		supabase: SupabaseClient;
		scope: FileIndexScope;
		token: string;
		rootFolderId: string;
		fileId: string;
		currentFolderId?: string | null;
	},
	deps: { live?: typeof isFileInGhlTree; env?: Record<string, string | undefined> } = {},
): Promise<boolean> {
	const fileId = opts.fileId.trim();
	if (!fileId) return false;
	if (fileIndexReadEnabled(deps.env) && (await indexHolds(opts.supabase, opts.scope, fileId, "file"))) {
		return true;
	}
	return (deps.live ?? isFileInGhlTree)({
		token: opts.token,
		locationId: opts.scope.locationId,
		rootFolderId: opts.rootFolderId,
		fileId,
		currentFolderId: opts.currentFolderId,
	});
}
