import { markGhlStorageChanged } from "@/lib/storage/provider-file-index";
import { resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { getServiceSupabase } from "@/lib/supabase/service";
import { createGhlMediaFolder } from "../../shared-storage";
import { MyFilesError, myFilesStoreFor } from "@/lib/storage/account";

const SHARED_STORAGE_SOURCE_ID = "__shared_storage__";

/**
 * POST /api/ghl/media/create-folder
 *
 * Create a folder in a HighLevel location's Media Library.
 *
 * - When location_id === "__shared_storage__", the folder is created in My
 *   Files, by the store that holds it (lib/storage/account; on HighLevel,
 *   inside the user's folder in the shared location, parent defaulting to it;
 *   a parent outside the caller's own tree is refused, 403).
 * - Otherwise the user must have access to the location.
 *
 * Request: JSON { location_id, parent_id?, name }
 * Response: { folder_id, name }
 */
export async function POST(request: Request) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: { location_id?: string; parent_id?: string; name?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}

	const locationId = body.location_id;
	const name = (body.name || "").trim();
	if (!locationId) {
		return Response.json({ error: "location_id is required" }, { status: 400 });
	}
	if (!name) {
		return Response.json({ error: "name is required" }, { status: 400 });
	}

	try {
		// ── Shared storage ("My Files"): the My Files store's folder ─────
		if (locationId === SHARED_STORAGE_SOURCE_ID) {
			const { folderId } = await (await myFilesStoreFor(userId)).myFiles.createFolder(userId, { parentId: body.parent_id, name });
			return Response.json({ folder_id: folderId, name });
		}

		// ── User-accessible GHL location ─────────────────────────────────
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
			return Response.json(
				{ error: "Location not found or not accessible" },
				{ status: 404 },
			);
		}

		const { getValidLocationToken } = await import("@/lib/ghl");
		const token = await getValidLocationToken(loc.id);
		const folderId = await createGhlMediaFolder(
			token,
			locationId,
			name,
			body.parent_id || null,
		);
		await markGhlStorageChanged(supabase, userId, locationId);
		return Response.json({ folder_id: folderId, name });
	} catch (err) {
		if (err instanceof MyFilesError) return Response.json({ error: err.message }, { status: err.status });
		console.error("[ghl-media-create-folder] Failed:", err);
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to create folder" },
			{ status: 500 },
		);
	}
}
