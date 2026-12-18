import type { AppRequest } from "@/src/web/http";
import { HIGHLEVEL_SSO_HEADER, highLevelSubaccount } from "@/lib/ghl/active-user";
import { SESSION_COOKIE, readSessionCookie } from "@/lib/ghl/sso";
import { linkedToSubaccount, subaccountConnectionIds, subaccountUserIds } from "@/lib/ghl/subaccount-links";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/ghl/connected-users?companyId=...  (or ?locationId=...)
 *
 * Returns every account linked to a HighLevel company or location: the names and emails the
 * settings page's account picker shows. A HighLevel subaccount is a shared team workspace, so
 * anyone on the team may see it, but only the team: a location id is not a secret, and this
 * list used to go to anyone who sent one. The caller must be one of:
 *
 *  - a viewer inside that subaccount, proven by HighLevel's encrypted payload (the
 *    `x-ghl-sso` header). The subaccount is then the one HighLevel names, not the address's,
 *    and the list is only the accounts that viewer may pick: those that have been signed in
 *    inside that same location (or that agency's own view), not every account of the agency
 *    (lib/ghl/subaccount-links.ts). The payload is weak proof, so it shows no more than it opens;
 *  - an account signed in here that is itself linked to the subaccount asked about. It sees
 *    every account linked to the company, as before.
 *
 * Anyone else gets 403. When HighLevel does not answer the page's handshake and nobody is
 * signed in, the picker has nothing to show and the person signs in instead.
 *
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
	} else if (!sessionUserId || !(await linkedToSubaccount(sessionUserId, companyId, locationId))) {
		return Response.json({ error: "proof_required" }, { status: 403 });
	}

	const supabase = getServiceSupabase();
	const connectionIds = await subaccountConnectionIds(companyId, locationId);
	if (connectionIds.length === 0) {
		return Response.json({ users: [] });
	}

	const { data: rows } = await supabase
		.from("ghl_connection_users")
		.select("user_id, created_at")
		.in("connection_id", connectionIds)
		.order("created_at", { ascending: true });

	// HighLevel's word alone lists only the accounts it could also open.
	const pickable = vouched ? new Set(await subaccountUserIds(companyId, locationId)) : null;
	const listed = (rows ?? []).filter((r) => !pickable || pickable.has(r.user_id));

	const userIds = listed.map((r) => r.user_id);
	if (userIds.length === 0) {
		return Response.json({ users: [] });
	}

	const { data: users } = await supabase
		.from("users")
		.select("id, name, email")
		.in("id", userIds);

	const byId = new Map((users ?? []).map((u) => [u.id, u]));

	const result = listed.map((r) => {
		const u = byId.get(r.user_id);
		return {
			userId: r.user_id,
			name: u?.name ?? null,
			email: u?.email ?? null,
			linkedAt: r.created_at,
			isSelf: r.user_id === viewerId,
		};
	});

	return Response.json({ users: result });
}
