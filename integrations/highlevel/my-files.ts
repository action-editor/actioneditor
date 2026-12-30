/**
 * My Files on HighLevel: the person's own folder in this install's shared
 * location. What was the
 * `__shared_storage__` branch of the /api/ghl/media/* routes, unchanged: the
 * folder index answers listings while it can be trusted, a move is a copy
 * then a delete (HighLevel has no working move), and every change marks our
 * index of the person's files behind.
 *
 * Server only.
 */

import { createGhlMediaFolder, ensureGhlUserFolder, ensureSharedGhlNamedFolder, getSharedGhlUploadTarget, listSharedUserFolderCopies, requireSharedGhlLocationId } from "./shared-storage";
import {
	fileInTreeThroughIndex,
	folderInTreeThroughIndex,
	listFolderThroughIndex,
	sharedFolderScope,
} from "./folder-index";
import { relocateGhlMedia } from "./media-relocate";
import { deleteGhlMediaWithToken } from "./media-upload";
import { sharedStorageDestination } from "@/lib/source/file-move";
import { MyFilesError } from "@/lib/storage/account/errors";
import type { AccountMyFiles, MyFilesListing } from "@/lib/storage/account/types";
import { markGhlFileDeleted } from "@/lib/storage/object-ledger";
import { markGhlStorageChanged } from "@/lib/storage/provider-file-index";
import { getServiceSupabase } from "@/lib/supabase/service";

export const highLevelMyFiles: AccountMyFiles = {
	// A named folder under the person's folder in the shared location; an empty name is that folder itself.
	namedFolder: (userId, name) => ensureSharedGhlNamedFolder(userId, name),

	async list(userId, opts) {
		const parentId = opts.folderId || "";
		const fresh = opts.fresh === true;
		const supabase = getServiceSupabase();

		const { data: loc } = await supabase
			.from("ghl_locations")
			.select("id")
			.eq("location_id", requireSharedGhlLocationId())
			.eq("is_active", true)
			.limit(1)
			.maybeSingle();
		if (!loc) throw new MyFilesError(500, "Shared location not configured");

		const { getValidLocationToken } = await import("@/lib/ghl");
		const token = await getValidLocationToken(loc.id);

		let userRootFolderId: string;
		try {
			userRootFolderId = await ensureGhlUserFolder(token, userId);
		} catch (err) {
			// Transient HighLevel hiccup while resolving the user's folder: an empty
			// browser, not a hard error. The next browse retries.
			console.error("[my-files] Failed to ensure user folder:", err);
			return { items: [], total: 0, rootFolderId: "", allowed: true, error: "Failed to initialize your storage folder" };
		}

		// HighLevel sometimes keeps a second folder named "{user id} (0)" beside
		// the real one. Files uploaded there are still this person's.
		const copyFolderIds = await listSharedUserFolderCopies(token, userId, userRootFolderId);
		const scope = sharedFolderScope(userId);

		// A parent id is used only when it sits under this user's root. Guessing
		// another user's folder id used to list their tree.
		let browseFolderId = userRootFolderId;
		const browsingExplicitSubfolder = Boolean(parentId);
		if (parentId && parentId !== userRootFolderId) {
			let allowed = false;
			for (const rootFolderId of [userRootFolderId, ...copyFolderIds]) {
				if (parentId === rootFolderId) {
					allowed = true;
					break;
				}
				allowed = await folderInTreeThroughIndex({ supabase, scope, token, rootFolderId, folderId: parentId });
				if (allowed) break;
			}
			if (!allowed) return { items: [], total: 0, rootFolderId: userRootFolderId, allowed: false };
			browseFolderId = parentId;
		}

		const listFolder = (folderId: string, askNow = fresh) =>
			listFolderThroughIndex({ supabase, scope, token, folderId, fresh: askNow });

		try {
			let listed = await listFolder(browseFolderId);

			// Self-heal only when browsing the root: a 422 on the cached root
			// usually means the folder was deleted. Never reset an explicit
			// subfolder — that teleported into the root and made every subfolder
			// appear to contain itself.
			if (!browsingExplicitSubfolder && listed.error?.includes("422")) {
				console.warn("[my-files] HighLevel 422 on root — attempting self-heal:", listed.error, "folderId:", browseFolderId);
				try {
					const freshRoot = await ensureGhlUserFolder(token, userId, undefined, true);
					if (freshRoot && freshRoot !== browseFolderId) {
						userRootFolderId = freshRoot;
						browseFolderId = freshRoot;
						listed = await listFolder(browseFolderId, true);
					}
				} catch (healErr) {
					console.warn("[my-files] Self-heal failed:", healErr);
				}
			}
			if (listed.error) console.warn("[my-files] HighLevel API error:", listed.error, "folderId:", browseFolderId);

			// A copy, so what is added below never reaches the index's rows.
			const items = [...listed.items];
			const seen = new Set(items.map((item) => item.id));
			if (!browsingExplicitSubfolder) {
				for (const copyId of copyFolderIds) {
					try {
						for (const item of (await listFolder(copyId)).items) {
							if (!item.id || seen.has(item.id)) continue;
							seen.add(item.id);
							items.push(item);
						}
					} catch (err) {
						console.warn("[my-files] Duplicate folder skipped:", err);
					}
				}
			}
			const answer: MyFilesListing = {
				items,
				total: listed.total,
				rootFolderId: userRootFolderId,
				allowed: true,
				fromIndex: listed.fromIndex,
				asOf: listed.asOf,
			};
			if (listed.stale) answer.stale = listed.stale;
			if (listed.error) answer.error = listed.error;
			return answer;
		} catch (err) {
			// Any unexpected failure (network, HighLevel) shows an empty browser.
			console.error("[my-files] Error:", err);
			return {
				items: [],
				total: 0,
				rootFolderId: userRootFolderId,
				allowed: true,
				error: err instanceof Error ? err.message : "Browse failed",
			};
		}
	},

	async createFolder(userId, opts) {
		const target = await getSharedGhlUploadTarget(userId);
		// The parent defaults to the user's own root, so folders stay in their tree;
		// a parent given must be in it.
		const parentId = opts.parentId?.trim() || target.folder_id;
		if (!(await inOwnTree(userId, target, { folderId: parentId }))) {
			throw new MyFilesError(403, "That folder is not in your files");
		}
		const folderId = await createGhlMediaFolder(target.token, target.location_id, opts.name, parentId);
		await markGhlStorageChanged(getServiceSupabase(), userId, target.location_id);
		return { folderId };
	},

	async move(userId, opts) {
		const supabase = getServiceSupabase();
		const target = await getSharedGhlUploadTarget(userId);
		const token = target.token;
		// An empty folder id means this user's folder, not the shared location root.
		const toFolderId = sharedStorageDestination(target.folder_id, opts.toFolderId);
		const fromFolderId = sharedStorageDestination(target.folder_id, opts.fromFolderId);
		// The folder it is in as well: every part listed there is taken to be this person's (media-relocate.ts).
		for (const folderId of new Set([toFolderId, fromFolderId])) {
			if (folderId !== target.folder_id && !(await inOwnTree(userId, target, { folderId }))) {
				throw new MyFilesError(403, "That folder is not in your files");
			}
		}
		if (!(await inOwnTree(userId, target, { fileId: opts.id, currentFolderId: opts.fromFolderId }))) {
			throw new MyFilesError(403, "That file is not in your files");
		}

		if (toFolderId === fromFolderId) {
			return { id: opts.id, folderId: toFolderId, movedIds: [], renamed: {}, referencesUpdated: 0 };
		}
		const moved = await relocateGhlMedia({
			supabase,
			userId,
			target: { token, locationId: target.location_id, fromFolderId, toFolderId },
			mediaId: opts.id,
			name: opts.name,
			provider: "SharedStorage",
		});
		// The file has a new id and folder; our index is behind until a listing.
		await markGhlStorageChanged(supabase, userId, target.location_id);
		return {
			id: moved.mediaId,
			url: moved.url,
			folderId: toFolderId,
			movedIds: moved.parts.map((p) => p.oldId),
			renamed: Object.fromEntries(
				moved.parts.flatMap((p) => [
					[p.oldId, p.newId],
					[p.oldUrl, p.newUrl],
				]),
			),
			referencesUpdated: moved.referencesUpdated,
			leftovers: moved.leftovers,
		};
	},

	async remove(userId, opts) {
		const target = await getSharedGhlUploadTarget(userId);
		const id = opts.id.trim();
		if (id === target.folder_id) throw new MyFilesError(403, "Your My Files folder can't be deleted");
		// Only an item in the caller's own tree: the shared location holds every
		// account's files, and its token would delete any of them.
		const mine =
			opts.isFolder === true
				? await inOwnTree(userId, target, { folderId: id })
				: opts.isFolder === false
					? await inOwnTree(userId, target, { fileId: id, currentFolderId: opts.currentFolderId })
					: // An older tab does not say which it is.
						(await inOwnTree(userId, target, { fileId: id, currentFolderId: opts.currentFolderId })) ||
						(await inOwnTree(userId, target, { folderId: id }));
		if (!mine) throw new MyFilesError(403, "That item is not in your files");
		await deleteHighLevelMedia(target.token, target.location_id, opts.id);
		// The ledger row is what the cap counts (lib/storage/usage.ts): left live,
		// a deleted file kept counting and nothing here runs later to notice
		// (found live 2026-12-22). A folder's id matches no row. Never throws.
		await markGhlFileDeleted({ userId, locationId: target.location_id, mediaId: id, urls: [] }, "deleted in My Files");
		// Our index of this person's files is behind until the next listing.
		await markGhlStorageChanged(getServiceSupabase(), userId, target.location_id);
	},
};

/**
 * Whether `folderId` is a folder this person may upload into in the shared
 * location: their own folder, or one under it. The upload relay asks before it
 * sends a file there with the location's token (routes/media/upload.ts).
 */
export async function isOwnSharedFolder(userId: string, folderId: string): Promise<boolean> {
	const target = await getSharedGhlUploadTarget(userId);
	return folderId === target.folder_id || inOwnTree(userId, target, { folderId });
}

/**
 * Whether a file is in this person's own folder in the shared location. Asked
 * before a delete there of a file that a browser or an AI app named (a reported
 * upload, a job's result, an entry on a pipeline): the location's token deletes
 * anybody's.
 */
export async function isOwnSharedFile(userId: string, fileId: string): Promise<boolean> {
	return inOwnTree(userId, await getSharedGhlUploadTarget(userId), { fileId });
}

/**
 * Whether a folder or file is in this person's tree in the shared location:
 * under their folder, or under a duplicate of it ("{user id} (0)") HighLevel
 * sometimes makes. The index first, then HighLevel (integrations/highlevel/folder-index.ts).
 */
async function inOwnTree(
	userId: string,
	target: { token: string; folder_id: string },
	item: { folderId: string } | { fileId: string; currentFolderId?: string | null },
): Promise<boolean> {
	const supabase = getServiceSupabase();
	const scope = sharedFolderScope(userId);
	const roots = [target.folder_id, ...(await listSharedUserFolderCopies(target.token, userId, target.folder_id))];
	for (const rootFolderId of roots) {
		const ok =
			"folderId" in item
				? await folderInTreeThroughIndex({ supabase, scope, token: target.token, rootFolderId, folderId: item.folderId })
				: await fileInTreeThroughIndex({
						supabase,
						scope,
						token: target.token,
						rootFolderId,
						fileId: item.fileId,
						currentFolderId: item.currentFolderId,
					});
		if (ok) return true;
	}
	return false;
}

/**
 * Delete one HighLevel media item, with HighLevel's refusals in words: it
 * commonly refuses a folder that is not empty. Also the connected-location
 * branch of /api/ghl/media/delete.
 */
export async function deleteHighLevelMedia(token: string, locationId: string, mediaId: string): Promise<void> {
	try {
		await deleteGhlMediaWithToken({ token, locationId, mediaId });
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error("[ghl-media-delete] GHL API error:", message);
		const status = /\((4\d\d|5\d\d)\)/.exec(message)?.[1];
		const friendly =
			status === "422" || status === "400"
				? "Couldn't delete. If this is a folder, make sure it's empty first."
				: `Delete failed: ${status ?? "unknown"}`;
		throw new MyFilesError(Number(status) || 500, friendly);
	}
}
