import { relocateGhlMedia } from "../../media-relocate";
import { markGhlStorageChanged } from "@/lib/storage/provider-file-index";
import { resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { getServiceSupabase } from "@/lib/supabase/service";
import { MyFilesError, myFilesStoreFor } from "@/lib/storage/account";

const SHARED_STORAGE_SOURCE_ID = "__shared_storage__";


/**
 * POST /api/ghl/media/move
 *
 * Move one HighLevel media file into another folder. HighLevel has no working
 * move, so this copies the file (every part of a split upload) into the folder,
 * confirms it is listed there, points every saved reference at the copy, and
 * only then deletes the original (integrations/highlevel/media-relocate.ts). The file gets a
 * new id and URL; the response carries them.
 *
 * - location_id === "__shared_storage__": My Files, moved by the store that
 *   holds it (lib/storage/account; HighLevel's is
 *   integrations/highlevel/my-files.ts). Both the file and the destination
 *   must sit inside the caller's own folder. An empty parent_id means that
 *   user's folder, not the shared location root.
 * - Otherwise the user must have access to the location. An empty parent_id
 *   means that location's root.
 *
 * Request: JSON { location_id, media_id, name, parent_id?, current_folder_id? }
 * An address sent with it is not used: the file's own is the one HighLevel lists.
 * Response: { ok: true, mediaId, url, folderId, movedIds, referencesUpdated, leftovers }
 */
export async function POST(request: Request) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: {
		location_id?: string;
		media_id?: string;
		name?: string;
		parent_id?: string | null;
		current_folder_id?: string | null;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}

	const locationId = body.location_id;
	const mediaId = (body.media_id || "").trim();
	const name = (body.name || "").trim();
	if (!locationId) {
		return Response.json({ error: "location_id is required" }, { status: 400 });
	}
	if (!mediaId) {
		return Response.json({ error: "media_id is required" }, { status: 400 });
	}
	if (!name) {
		return Response.json(
			{ error: "name is required so the move does not rename the file" },
			{ status: 400 },
		);
	}

	try {
		if (locationId === SHARED_STORAGE_SOURCE_ID) {
			// My Files: the store that holds it moves (lib/storage/account), each
			// end checked to be in the caller's own folder.
			const moved = await (await myFilesStoreFor(userId)).myFiles.move(userId, {
				id: mediaId,
				name,
				toFolderId: body.parent_id,
				fromFolderId: body.current_folder_id,
			});
			return Response.json({
				ok: true,
				mediaId: moved.id,
				...(moved.url !== undefined ? { url: moved.url } : {}),
				folderId: moved.folderId,
				movedIds: moved.movedIds,
				renamed: moved.renamed,
				referencesUpdated: moved.referencesUpdated,
				leftovers: moved.leftovers,
			});
		}

		let token: string;
		let altId: string;
		let parentId: string | null;
		let fromFolderId: string;
		{
			const supabase = getServiceSupabase();
			const { data: access } = await supabase
				.from("ghl_connection_users")
				.select("connection_id")
				.eq("user_id", userId);

			const connIds = (access ?? []).map((a) => a.connection_id);
			if (connIds.length === 0) {
				return Response.json(
					{ error: "No GHL connections found" },
					{ status: 404 },
				);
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
				return Response.json(
					{ error: "Location not found or not accessible" },
					{ status: 404 },
				);
			}

			const { getValidLocationToken } = await import("@/lib/ghl");
			token = await getValidLocationToken(loc.id);
			altId = loc.location_id;
			const requested = (body.parent_id || "").trim();
			parentId = requested && requested !== "0" ? requested : null;
			const current = (body.current_folder_id || "").trim();
			fromFolderId = current && current !== "0" ? current : "";
		}

		if ((parentId ?? "") === fromFolderId) {
			return Response.json({ ok: true, mediaId, folderId: parentId, movedIds: [] });
		}

		const moved = await relocateGhlMedia({
			supabase: getServiceSupabase(),
			userId,
			target: {
				token,
				locationId: altId,
				fromFolderId,
				toFolderId: parentId ?? "",
			},
			mediaId,
			name,
			provider: "HighLevel",
		});
		// The file has a new id and folder; our index is behind until a listing.
		await markGhlStorageChanged(getServiceSupabase(), userId, altId);
		return Response.json({
			ok: true,
			mediaId: moved.mediaId,
			url: moved.url,
			folderId: parentId,
			movedIds: moved.parts.map((p) => p.oldId),
			/** Old id or URL → new, for a caller holding them in memory. */
			renamed: Object.fromEntries(
				moved.parts.flatMap((p) => [
					[p.oldId, p.newId],
					[p.oldUrl, p.newUrl],
				]),
			),
			referencesUpdated: moved.referencesUpdated,
			leftovers: moved.leftovers,
		});
	} catch (err) {
		if (err instanceof MyFilesError) return Response.json({ error: err.message }, { status: err.status });
		const message = err instanceof Error ? err.message : "Failed to move";
		console.error("[ghl-media-move] Failed:", message);
		const status = /\((4\d\d|5\d\d)\)/.exec(message)?.[1];
		return Response.json({ error: message }, { status: Number(status) || 500 });
	}
}
