import { isSharedGhlLocation } from "@/lib/ghl/shared-location";
import { resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/ghl/locations/mine
 *
 * Returns the GHL locations (sub-accounts) connected to the signed-in
 * account, identified via the `ae_session` cookie. Used by the content
 * pipelines UI to populate the "HighLevel" dropdown.
 *
 * Response shape:
 *   { locations: [{ id, location_id, location_name, is_active, owned }] }
 *
 * `owned` is true when the current user is the original connector of the
 * parent GHL connection (`ghl_connections.user_id`); false when the location
 * is only accessible because the connection was shared with them via
 * `ghl_connection_users`. The UI uses this to split "My accounts" from
 * "Shared with me".
 */
export async function GET(request: Request) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) {
		return Response.json({ locations: [] });
	}

	const supabase = getServiceSupabase();

	// Find all GHL connections this user belongs to
	const { data: access } = await supabase
		.from("ghl_connection_users")
		.select("connection_id")
		.eq("user_id", userId);

	const connIds = (access ?? []).map((a) => a.connection_id);
	if (connIds.length === 0) {
		return Response.json({ locations: [] });
	}

	// Determine which of those connections this user actually owns (was the
	// original connector). Ownership = ghl_connections.user_id === current user.
	const { data: ownerRows } = await supabase
		.from("ghl_connections")
		.select("id, user_id")
		.in("id", connIds);
	const ownedConnIds = new Set(
		(ownerRows ?? [])
			.filter((c) => c.user_id === userId)
			.map((c) => c.id),
	);

	// Get all active locations for those connections
	const { data: locations, error } = await supabase
		.from("ghl_locations")
		.select("id, location_id, location_name, is_active, connection_id")
		.in("connection_id", connIds)
		.eq("is_active", true)
		.order("location_name", { ascending: true });

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	// The shared location is browsed separately via "My Files", so exclude it.
	// Also filter out locations with template-placeholder names like {{location.id}}.
	const hasPlaceholder = (s: string) => s.includes("{{") && s.includes("}}");
	const validLocations = (locations ?? []).filter((l) => {
		if (isSharedGhlLocation(l.location_id)) return false;
		if (hasPlaceholder(l.location_id || "")) return false;
		if (hasPlaceholder(l.location_name || "")) return false;
		return true;
	});

	return Response.json({
		locations: validLocations.map((l) => ({
			id: l.id,
			location_id: l.location_id,
			location_name: l.location_name || l.location_id,
			is_active: l.is_active,
			owned: ownedConnIds.has(l.connection_id),
		})),
	});
}
