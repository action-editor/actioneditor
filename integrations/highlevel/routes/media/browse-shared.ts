import type { AppRequest } from "@/src/web/http";
import { listPipelineLibraryFiles } from "@/lib/media/access";
import { fromRecorderLink, resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { type AccountMyFiles, MyFilesError, myFilesStoreFor } from "@/lib/storage/account";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/ghl/media/browse-shared
 *
 * Browse files in the CURRENT USER's folder within the shared GHL location
 * (GHL_SHARED_LOCATION_ID or the site setting). Automatically creates the user's root folder
 * if it doesn't exist.
 *
 * This is scoped: users can ONLY see their own folder, not other users'.
 * A recorder link picks a folder, so it is shown the folders and not the files.
 *
 * Query params:
 *   - parent_id — browse into a subfolder within the user's tree (optional).
 *     Rejected (empty list) when the folder is not under this user's root.
 *   - offset (default: 0)
 *   - limit (default: 100)
 *   - refresh=1 — ask HighLevel now, whatever our index says
 *
 * The listing is the My Files store's (lib/storage/account, `myFilesStoreFor`: the person's own storage when they chose it for uploads;
 * HighLevel's is integrations/highlevel/my-files.ts). On HighLevel a folder
 * is answered from our own index while its last listing can be
 * trusted (integrations/highlevel/folder-index.ts), so a second page, or a second look within
 * a few minutes, makes no HighLevel call. `from_index` says which answered.
 *
 * HighLevel requires `type` on GET /medias/files — omitting it returns 422
 * ("type must be a string"). Folders and files are fetched separately and
 * every page is walked so My Files is not capped at the first hundred.
 */
export async function GET(request: AppRequest) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const { searchParams } = request.nextUrl;
	const parentId = searchParams.get("parent_id") || "";
	const offset = Math.max(Number(searchParams.get("offset")) || 0, 0);
	const limit = Math.min(Math.max(Number(searchParams.get("limit")) || 100, 1), 500);
	const fresh = searchParams.get("refresh") === "1";
	// HighLevel ignores parentId once query is set and returns other users'
	// files in this shared location. Name search happens after a scoped walk
	// (listOwnSharedStorageFiles), never here.

	let listed: Awaited<ReturnType<AccountMyFiles["list"]>>;
	try {
		listed = await (await myFilesStoreFor(userId)).myFiles.list(userId, { folderId: parentId, fresh });
	} catch (err) {
		// The store answers a backend hiccup as an empty listing with `error`;
		// what is thrown is a refusal or a missing setup.
		if (err instanceof MyFilesError) return Response.json({ error: err.message }, { status: err.status });
		throw err;
	}
	const root = listed.rootFolderId ? { user_root_folder_id: listed.rootFolderId } : {};
	if (!listed.allowed) {
		return Response.json({ items: [], total: 0, offset, limit, ...root }, { status: 200 });
	}
	if (listed.error && listed.items.length === 0) {
		return Response.json({ items: [], total: 0, offset, limit, ...root, _error: listed.error }, { status: 200 });
	}

	const foldersOnly = fromRecorderLink(request);
	const all = foldersOnly ? listed.items.filter((item) => item.type === "folder") : [...listed.items];
	const total = foldersOnly ? all.length : listed.total;
	// Files this person's pipelines hold show at the root of My Files, whatever store keeps them.
	if (!parentId && !foldersOnly) {
		const seen = new Set(all.map((item) => item.id));
		try {
			for (const file of await listPipelineLibraryFiles(getServiceSupabase(), userId)) {
				if (!file.id || seen.has(file.id)) continue;
				seen.add(file.id);
				all.push({
					id: file.id,
					type: "file",
					name: file.name,
					url: file.url ?? "",
					size: 0,
					contentType: file.contentType ?? "",
					parentId: listed.rootFolderId,
				});
			}
		} catch (err) {
			console.warn("[browse-shared] Pipeline files skipped:", err);
		}
	}

	const items = all.slice(offset, offset + limit);
	return Response.json({
		items,
		total,
		offset,
		limit,
		has_more: offset + items.length < total,
		...root,
		from_index: listed.fromIndex,
		...(listed.asOf != null ? { as_of: new Date(listed.asOf).toISOString() } : {}),
		...(listed.stale ? { _stale: listed.stale } : {}),
		...(listed.error ? { _error: listed.error } : {}),
	});
}
