import { resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { getServiceSupabase } from "@/lib/supabase/service";
import { ghlUploadRelayUrl } from "../../upload-relay";

/**
 * POST /api/ghl/media/upload-target
 *
 * Where the browser sends a file for a HighLevel location the current user
 * has access to: our upload relay, with a signed ticket for that location
 * (../../upload-relay.ts). The location's token is never answered; the relay
 * looks it up when the bytes arrive and streams them on.
 *
 * Request: JSON { location_id }
 * Response: { upload_url, location_id }
 */
export async function POST(request: Request) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: { location_id?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}

	const locationId = body.location_id;
	if (!locationId) {
		return Response.json({ error: "location_id is required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Verify the user has access to this location (same check as the browse route)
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

	try {
		// No folder of its own: the upload names one of this location's (`parent_id`).
		return Response.json({
			upload_url: ghlUploadRelayUrl({ userId, locationId, folderId: null, maxBytes: null }),
			location_id: locationId,
		});
	} catch (err) {
		console.error("[ghl-media-upload-target] Failed:", err);
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to get upload target" },
			{ status: 500 },
		);
	}
}
