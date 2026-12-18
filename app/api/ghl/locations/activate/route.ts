import type { AppRequest } from "@/src/web/http";
import { getLocationTokenFromAgency } from "@/lib/ghl";
import { getServiceSupabase } from "@/lib/supabase/service";
import { importAfterLink } from "@/lib/ghl/own-accounts";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";

/**
 * POST /api/ghl/locations/activate
 *
 * Body: { locationId, connectionId }
 *
 * Mints a location-scoped token from the Company-level token and stores it.
 * Called from the app-side location picker when the user clicks "Activate"
 * on a sub-account. The account comes from the session cookie only (a `userId`
 * in the body is ignored: anyone can type one), and must be linked to the
 * connection whose token is used.
 */
export async function POST(request: AppRequest) {
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: { locationId?: string; connectionId?: string };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const { locationId, connectionId } = body;
	if (!locationId || !connectionId) {
		return Response.json(
			{ error: "locationId and connectionId are required" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();

	const { data: access } = await supabase
		.from("ghl_connection_users")
		.select("id")
		.eq("connection_id", connectionId)
		.eq("user_id", userId)
		.maybeSingle();

	if (!access) {
		return Response.json(
			{ error: "No access to this connection" },
			{ status: 403 },
		);
	}

	const { data: conn } = await supabase
		.from("ghl_connections")
		.select("id, company_id, access_token")
		.eq("id", connectionId)
		.single();

	if (!conn) {
		return Response.json(
			{ error: "Connection not found" },
			{ status: 404 },
		);
	}

	try {
		const locToken = await getLocationTokenFromAgency(
			conn.access_token,
			conn.company_id,
			locationId,
		);

		const expiresAt = new Date(
			Date.now() + locToken.expires_in * 1000,
		).toISOString();

		await supabase.from("ghl_locations").upsert(
			{
				connection_id: conn.id,
				user_id: userId,
				location_id: locationId,
				location_name:
					locToken.locationId === locationId ? undefined : undefined,
				access_token: locToken.access_token,
				refresh_token: locToken.refresh_token,
				token_expires_at: expiresAt,
				is_active: true,
				updated_at: new Date().toISOString(),
			},
			{ onConflict: "location_id" },
		);

		await importAfterLink(supabase, userId, [locationId]);
		return Response.json({ activated: true, locationId });
	} catch (err) {
		console.error(
			"[ghl-locations-activate] failed for",
			locationId,
			err,
		);
		return Response.json(
			{
				error: "Failed to activate location",
				detail: err instanceof Error ? err.message : "Unknown error",
			},
			{ status: 502 },
		);
	}
}
