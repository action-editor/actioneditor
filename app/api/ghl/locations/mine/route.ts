import { usableLocations } from "@/lib/ghl/location-access";
import { isSharedGhlLocation } from "@/lib/ghl/shared-location";
import { resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/ghl/locations/mine
 *
 * Returns the GHL locations (sub-accounts) the signed-in account may use
 * (lib/ghl/location-access.ts), identified via the `ae_session` cookie. Used
 * by the content pipelines UI to populate the "HighLevel" dropdown.
 *
 * Response shape:
 *   { locations: [{ id, location_id, location_name, is_active, owned }] }
 *
 * `owned` is true when the location is the current user's own
 * (`ghl_locations.user_id`), when they connected it with this site's link, or
 * when they are the account of its GHL connection (`ghl_connections.user_id`:
 * the agency's own install covers its locations). False when they were only
 * signed in there, or belong to the agency without having installed it. The UI
 * uses this to split "My accounts" from "Shared with me", which is read only.
 */
export async function GET(request: Request) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) {
		return Response.json({ locations: [] });
	}

	let locations: Awaited<ReturnType<typeof usableLocations>>;
	try {
		locations = await usableLocations(getServiceSupabase(), userId, { state: "on" });
	} catch (err) {
		return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
	}

	// The shared location is browsed separately via "My Files", so exclude it.
	// Also filter out locations with template-placeholder names like {{location.id}}.
	const hasPlaceholder = (s: string) => s.includes("{{") && s.includes("}}");
	const validLocations = locations.filter((l) => {
		if (isSharedGhlLocation(l.location_id)) return false;
		if (hasPlaceholder(l.location_id || "")) return false;
		if (hasPlaceholder(l.location_name || "")) return false;
		return true;
	});
	const name = (l: (typeof locations)[number]) => l.location_name || l.location_id;

	return Response.json({
		locations: validLocations
			.sort((a, b) => name(a).localeCompare(name(b)))
			.map((l) => ({
				id: l.id,
				location_id: l.location_id,
				location_name: name(l),
				is_active: l.is_active,
				owned: l.owned,
			})),
	});
}
