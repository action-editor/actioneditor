import { deleteHighLevelMedia } from "../../my-files";
import { markGhlStorageChanged } from "@/lib/storage/provider-file-index";
import { resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { forgetFileQuietly } from "@/lib/source/store/forget";
import { getServiceSupabase } from "@/lib/supabase/service";
import { MyFilesError, myFilesStoreFor } from "@/lib/storage/account";

const SHARED_STORAGE_SOURCE_ID = "__shared_storage__";

/**
 * POST /api/ghl/media/delete
 *
 * Delete a file or folder from a HighLevel location's Media Library.
 *
 * - When location_id === "__shared_storage__", the item is deleted from My
 *   Files by the store that holds it (lib/storage/account; on HighLevel, the
 *   shared location with its token). An id outside the caller's own tree is
 *   refused (403).
 * - Otherwise the user must have access to the location.
 *
 * GHL only deletes a folder when it is empty.
 *
 * Request: JSON { location_id, media_id, is_folder?, current_folder_id? }
 * Response: { ok: true }
 */
export async function POST(request: Request) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: { location_id?: string; media_id?: string; is_folder?: boolean; current_folder_id?: string | null };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}

	const locationId = body.location_id;
	const mediaId = (body.media_id || "").trim();
	if (!locationId) {
		return Response.json({ error: "location_id is required" }, { status: 400 });
	}
	if (!mediaId) {
		return Response.json({ error: "media_id is required" }, { status: 400 });
	}

	try {
		if (locationId === SHARED_STORAGE_SOURCE_ID) {
			// My Files: the store that holds it deletes (lib/storage/account).
			// The store refuses an item outside the caller's own tree.
			await (await myFilesStoreFor(userId)).myFiles.remove(userId, {
				id: mediaId,
				...(typeof body.is_folder === "boolean" ? { isFolder: body.is_folder } : {}),
				currentFolderId: body.current_folder_id ?? null,
			});
		} else {
			const supabase = getServiceSupabase();
			const { data: access } = await supabase
				.from("ghl_connection_users")
				.select("connection_id")
				.eq("user_id", userId);

			const connIds = (access ?? []).map((a) => a.connection_id);
			if (connIds.length === 0) {
				return Response.json({ error: "No GHL connections found" }, { status: 404 });
			}

			const { data: loc } = await supabase
				.from("ghl_locations")
				.select("id, location_id")
				.eq("location_id", locationId)
				.in("connection_id", connIds)
				.eq("is_active", true)
				.limit(1)
				.maybeSingle();

			if (!loc) {
				return Response.json({ error: "Location not found or not accessible" }, { status: 404 });
			}

			const { getValidLocationToken } = await import("@/lib/ghl");
			const token = await getValidLocationToken(loc.id);
			await deleteHighLevelMedia(token, loc.location_id, mediaId);
			// Our index of this person's files is behind until the next listing.
			await markGhlStorageChanged(supabase, userId, loc.location_id);
		}

		// The file is gone: so are its look, face and appearance records.
		await forgetFileQuietly(getServiceSupabase(), {
			fileId: mediaId,
			providers: ["SharedStorage", "HighLevel"],
		});

		return Response.json({ ok: true });
	} catch (err) {
		if (err instanceof MyFilesError) return Response.json({ error: err.message }, { status: err.status });
		console.error("[ghl-media-delete] Failed:", err);
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to delete" },
			{ status: 500 },
		);
	}
}
