import type { AppRequest } from "@/src/web/http";
import { HIGHLEVEL_SSO_HEADER, highLevelSubaccount } from "@/lib/ghl/active-user";
import { peopleOfLocations, rowsWhere } from "@/lib/ghl/location-access";
import { SESSION_COOKIE, readSessionCookie } from "@/lib/ghl/sso";
import { belongsToAgency, linkedToSubaccount, subaccountConnectionIds, subaccountUserIds } from "@/lib/ghl/subaccount-links";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/ghl/connected-users?companyId=...&locationId=...
 *
 * Who is connected at a HighLevel location, or with only a company at that agency: the names
 * and emails the settings page's account list shows. An id is not a secret, and this list used
 * to go to anyone who sent one. The caller must be one of:
 *
 *  - an account signed in here that may use the location (lib/ghl/location-access.ts). It sees
 *    the location's people and the agency's, and not the agency's other clients. In the
 *    agency's own view, an account that belongs to the agency sees everybody who is connected
 *    to the agency or to one of its locations;
 *  - a viewer inside that place, proven by HighLevel's encrypted payload (the `x-ghl-sso`
 *    header). The list is then only the accounts that viewer may pick: those that have been
 *    signed in inside that same location (or that agency's own view), not every account of the
 *    agency (lib/ghl/subaccount-links.ts). The payload is weak proof, so it shows no more than
 *    it opens.
 *
 * With a payload, the place is the one HighLevel names, not the address's. Anyone else gets
 * 403, also for a location we hold nothing of. When HighLevel does not answer the page's
 * handshake and nobody is signed in, the picker has nothing to show and the person signs in
 * instead.
 *
 * `pickable` says that a viewer in that place may switch to the account without signing in.
 * The `userId` query param (or the session) only marks which returned account is the viewer
 * (`isSelf`); it authorizes nothing.
 */
export async function GET(request: AppRequest) {
	let companyId = request.nextUrl.searchParams.get("companyId");
	let locationId = request.nextUrl.searchParams.get("locationId");
	const sessionUserId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	const viewerId = request.nextUrl.searchParams.get("userId") || sessionUserId;

	if (!companyId && !locationId) {
		return Response.json(
			{ error: "companyId or locationId is required" },
			{ status: 400 },
		);
	}

	const vouched = highLevelSubaccount(request.headers.get(HIGHLEVEL_SSO_HEADER), request.headers);
	if (vouched) {
		companyId = vouched.companyId;
		locationId = vouched.locationId;
	} else if (!sessionUserId) {
		return Response.json({ error: "proof_required" }, { status: 403 });
	}

	const supabase = getServiceSupabase();
	const connectionIds = await subaccountConnectionIds(companyId, locationId, vouched ? "highlevel" : "address");
	const pickable = new Set(await subaccountUserIds(companyId, locationId).catch(() => [] as string[]));
	let listed: { has(userId: string): boolean } | null = vouched ? pickable : null;
	if (sessionUserId && locationId) {
		const people = (await peopleOfLocations(supabase, [locationId])).get(locationId);
		if (people?.has(sessionUserId)) listed = people;
	} else if (sessionUserId && companyId && (await isOfAgency(sessionUserId, companyId))) {
		listed = { has: () => true };
		connectionIds.push(...(await ownConnectionsOfLocations(connectionIds)));
	}
	if (!listed) {
		return Response.json({ error: "proof_required" }, { status: 403 });
	}

	const links = await rowsWhere<{ user_id: string; created_at: string }>(supabase, "ghl_connection_users", "user_id, created_at", "connection_id", connectionIds);
	const linkedAt = new Map<string, string>();
	for (const link of links.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
		if (listed.has(link.user_id) && !linkedAt.has(link.user_id)) linkedAt.set(link.user_id, link.created_at);
	}
	const users = await rowsWhere<{ id: string; name: string | null; email: string | null }>(supabase, "users", "id, name, email", "id", [...linkedAt.keys()]);
	const byId = new Map(users.map((u) => [u.id, u]));

	return Response.json({
		users: [...linkedAt].map(([userId, at]) => ({
			userId,
			name: byId.get(userId)?.name ?? null,
			email: byId.get(userId)?.email ?? null,
			linkedAt: at,
			isSelf: userId === viewerId,
			pickable: pickable.has(userId),
		})),
	});
}

/** Whether this account is linked to the agency's connection and belongs to the agency. */
async function isOfAgency(userId: string, companyId: string): Promise<boolean> {
	const [conn] = await rowsWhere<Parameters<typeof belongsToAgency>[1]>(getServiceSupabase(), "ghl_connections", "user_id, company_id, user_type, access_token", "company_id", [companyId]);
	return !!conn && (await linkedToSubaccount(userId, companyId, null, "address")) && belongsToAgency(userId, conn);
}

/** The connections that locations of these had of their own before their agency's: some of their people are linked only there. */
async function ownConnectionsOfLocations(connectionIds: readonly string[]): Promise<string[]> {
	const supabase = getServiceSupabase();
	const locations = await rowsWhere<{ location_id: string }>(supabase, "ghl_locations", "location_id", "connection_id", connectionIds);
	return (await rowsWhere<{ id: string }>(supabase, "ghl_connections", "id", "company_id", locations.map((l) => `loc:${l.location_id}`))).map((c) => c.id);
}
