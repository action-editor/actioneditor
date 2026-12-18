/**
 * The walk of a person's My Files tree in this install's shared HighLevel
 * location: HighLevel's own (lib/ghl/), so only HighLevel's files list its
 * media. Core's per-file
 * access check and search (lib/media/access.ts) use it, from client-reachable
 * code too, so it reaches nothing Node-only.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { listGhlFolderChildren } from "./media-list";
import { requireSharedGhlLocationId } from "@/lib/ghl/shared-location";

/**
 * How deep a user's My Files tree is walked to establish which folders are
 * theirs. Deeper folders are excluded rather than risk an unbounded fan-out of
 * provider calls.
 */
const MAX_SHARED_FOLDER_DEPTH = 4;

/**
 * Every file in the caller's own subtree of the shared My Files location.
 *
 * My Files is not a per-user account: all users live in one HighLevel location,
 * separated only by a per-user root folder. HighLevel's search cannot be used to
 * scope that, on two counts measured against the live location:
 *
 *   - it ignores `parentId` once `query` is set, so a search scoped to one user's
 *     folder returned 18 of 20 files from outside it, most in other users';
 *   - and because those location-wide matches crowd out the caller's own, a user
 *     with 17 files in their folder got none of them back.
 *
 * Listing by `parentId` *is* honoured, so walk the tree and filter locally.
 * Scoping stops depending on the provider getting it right.
 */
/** What one walk of a person's My Files tree found, and whether it saw all of it. */
export interface OwnSharedStorageWalk {
	files: Record<string, unknown>[];
	folders: Record<string, unknown>[];
	/** The folders this walk listed whole, the root among them. */
	listed?: string[];
	/** False when a folder could not be listed: files may be missing. */
	complete: boolean;
	reason?: string;
	/**
	 * Set when not complete. "failed": a listing failed (a rate limit, an
	 * unreachable folder, no shared location), so trying again may help.
	 * "cut": only limits stopped it (folders too deep, a folder too large for
	 * one listing), so the same files are missing every time.
	 */
	incomplete?: "failed" | "cut";
}

export type SharedWalkDeps = {
	listChildren?: typeof listGhlFolderChildren;
	findFolder?: (token: string, userId: string) => Promise<string | null>;
	token?: (locationRowId: string) => Promise<string>;
};

/**
 * Walk the caller's My Files tree through HighLevel. A folder that fails to
 * list, or answers with an error beside some items, makes the walk incomplete:
 * it used to count as an empty folder, so a rate limit silently dropped files.
 */
export async function walkOwnSharedStorage(
	supabase: SupabaseClient,
	userId: string,
	deps: SharedWalkDeps = {},
): Promise<OwnSharedStorageWalk> {
	const none = (complete: boolean, reason?: string): OwnSharedStorageWalk => ({
		files: [],
		folders: [],
		complete,
		...(reason ? { reason, incomplete: "failed" as const } : {}),
	});
	const { data: loc } = await supabase
		.from("ghl_locations")
		.select("id")
		.eq("location_id", requireSharedGhlLocationId())
		.eq("is_active", true)
		.limit(1)
		.maybeSingle();
	if (!loc) return none(false, "the shared storage location is not connected");

	const token = deps.token
		? await deps.token(loc.id as string)
		: await (await import("@/lib/ghl")).getValidLocationToken(loc.id as string);
	const findFolder = deps.findFolder ?? (await import("./shared-user-folder")).findGhlUserFolder;
	const listChildren = deps.listChildren ?? listGhlFolderChildren;

	// Reads only: a search or an access check never creates a folder.
	let rootFolderId: string | null;
	try {
		rootFolderId = await findFolder(token, userId);
	} catch (err) {
		return none(false, `the folder lookup failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!rootFolderId) {
		// No folder is a complete answer only for a person who never had one.
		// The root listing stops at a page limit, newest first, so an older
		// folder can be missing from it while it still exists: with a folder on
		// record, "not found" proves nothing and the walk must not mark the
		// person's files gone (the background reconcile walks exactly such
		// people). A failed read of the record counts as a folder on record.
		const { data: known, error: knownError } = await supabase
			.from("users")
			.select("ghl_shared_folder_id")
			.eq("id", userId)
			.maybeSingle();
		if (knownError || known?.ghl_shared_folder_id) return none(false, "the person's folder was not in the listing");
		return none(true);
	}

	const files: Record<string, unknown>[] = [];
	const folders: Record<string, unknown>[] = [];
	const listedWhole: string[] = [];
	const visited = new Set<string>([rootFolderId]);
	let frontier = [rootFolderId];
	let reason: string | undefined;
	/** A listing failed, as opposed to stopping at a limit. */
	let failed = false;

	for (
		let depth = 0;
		depth < MAX_SHARED_FOLDER_DEPTH && frontier.length;
		depth++
	) {
		const pages = await Promise.all(
			frontier.map((parentId) =>
				listChildren({
					token,
					locationId: requireSharedGhlLocationId(),
					parentId,
				})
					.then((listed) => ({
						parentId,
						items: listed.items,
						error: listed.error ?? (listed.capped ? "a folder holds more files than one listing returns" : undefined),
						failed: Boolean(listed.error),
					}))
					.catch((err) => ({
						parentId,
						items: [] as Awaited<ReturnType<typeof listGhlFolderChildren>>["items"],
						error: err instanceof Error ? err.message : String(err),
						failed: true,
					})),
			),
		);

		const next: string[] = [];
		for (const { parentId, items, error, failed: listingFailed } of pages) {
			if (error && !reason) reason = `a folder could not be listed: ${error}`;
			if (listingFailed) failed = true;
			if (!error) listedWhole.push(parentId);
			for (const listedItem of items) {
				// The folder that listed it is its parent. HighLevel leaves
				// parentId off some real children, and our index answers "what
				// is in this folder" from this field.
				const item = { ...listedItem, parentId };
				if (item.type === "file") {
					files.push(item);
				} else if (!visited.has(item.id)) {
					visited.add(item.id);
					folders.push(item);
					next.push(item.id);
				}
			}
		}
		frontier = next;
	}
	if (frontier.length > 0 && !reason) {
		reason = `folders more than ${MAX_SHARED_FOLDER_DEPTH} levels deep were not listed`;
	}

	return {
		files,
		folders,
		listed: listedWhole,
		complete: !reason,
		...(reason ? { reason, incomplete: failed ? ("failed" as const) : ("cut" as const) } : {}),
	};
}
