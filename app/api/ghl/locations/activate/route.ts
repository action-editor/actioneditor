import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { connectAgencyLocations } from "@/lib/ghl/installed-locations";
import { isPlaceholderGhlToken } from "@/lib/ghl/location-activation";
import { importAfterLink } from "@/lib/ghl/own-accounts";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { AGENCY_PICKER_REFUSAL, agencyAccount, mayPickAgencyLocations } from "@/lib/ghl/subaccount-links";

const taken = () =>
	Response.json(
		{ error: "This sub-account is already connected, and it belongs to another Action Editor account. Nothing was changed. Sign in with that account to use it." },
		{ status: 409 },
	);

/**
 * POST /api/ghl/locations/activate
 *
 * Body: { locationId, connectionId }
 *
 * Mints a location-scoped token from the Company-level token and stores it.
 * Called from the app-side location picker when the user clicks "Activate"
 * on a sub-account. The account comes from the session cookie only (a `userId`
 * in the body is ignored: anyone can type one), and must be linked to the
 * connection whose token is used and allowed to pick from it
 * (`mayPickAgencyLocations`). A sub-account another account already uses is
 * refused.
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
		.select("id, user_id, company_id, user_type, access_token")
		.eq("id", connectionId)
		.single();

	if (!conn) {
		return Response.json(
			{ error: "Connection not found" },
			{ status: 404 },
		);
	}
	if (!(await mayPickAgencyLocations(userId, conn))) {
		return Response.json({ error: AGENCY_PICKER_REFUSAL }, { status: 403 });
	}

	const { data: row, error: rowError } = await supabase
		.from("ghl_locations")
		.select("user_id, is_active, access_token")
		.eq("location_id", locationId)
		.maybeSingle();
	if (rowError) {
		return Response.json(
			{ error: "Failed to activate location", detail: rowError.message },
			{ status: 500 },
		);
	}
	// One without an account of its own runs as the agency's.
	const account = row?.user_id ?? agencyAccount(conn);
	if (row?.is_active && !isPlaceholderGhlToken(row.access_token) && account && account !== userId) return taken();

	const [result] = await connectAgencyLocations(supabase, { ...conn, user_id: userId }, [{ id: locationId }], { keep: "others" });
	// Another account connected it after it was read above.
	if (result.taken) return taken();
	if (!result.ok) {
		console.error("[ghl-locations-activate] failed for", locationId, result.error);
		return Response.json(
			{ error: "Failed to activate location", detail: result.error },
			{ status: 502 },
		);
	}

	await importAfterLink(supabase, userId, [locationId]);
	return Response.json({ activated: true, locationId });
}
