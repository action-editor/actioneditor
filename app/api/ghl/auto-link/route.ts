import type { AppRequest } from "@/src/web/http";
import { HIGHLEVEL_SSO_HEADER, highLevelSubaccount } from "@/lib/ghl/active-user";
import { linkUserToGhl } from "@/lib/ghl/link";
import { SESSION_COOKIE, readSessionCookie } from "@/lib/ghl/sso";
import { recordSubaccountUser } from "@/lib/ghl/subaccount-links";

/**
 * POST /api/ghl/auto-link
 *
 * Headers: `x-ghl-sso`: HighLevel's encrypted SSO payload.
 *
 * Idempotently records that the signed-in account (from the `ae_session`
 * cookie) has access to the GoHighLevel company / location the viewer is in.
 * Called from the Custom Page once HighLevel has answered its SSO handshake, so
 * the many-to-many link forms the first time someone opens the page after
 * signing in — no buttons to click.
 *
 * The subaccount comes only from HighLevel's payload, which only HighLevel and
 * we can make. A company or location id in the body or address is ignored: ids
 * are not secrets.
 *
 * It also notes that the account was signed in inside that very location (or
 * agency view). That lets the account use the location, or all of the agency's
 * (lib/ghl/location-access.ts), and lets a viewer there pick it later without
 * signing in (lib/ghl/subaccount-links.ts).
 */
export async function POST(request: AppRequest) {
	const raw = request.cookies.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) {
		return Response.json({ error: "Not signed in" }, { status: 401 });
	}

	const vouched = highLevelSubaccount(request.headers.get(HIGHLEVEL_SSO_HEADER), request.headers);
	if (!vouched) {
		return Response.json({ error: "proof_required" }, { status: 403 });
	}

	const result = await linkUserToGhl({
		userId,
		companyId: vouched.companyId,
		locationId: vouched.locationId,
	});
	if (!result.connectionId) {
		return Response.json({ error: "link_failed" }, { status: 500 });
	}
	// The account is signed in here, inside the place HighLevel names: it may use it, and be picked there.
	if (!(await recordSubaccountUser({ userId, ...vouched }))) {
		return Response.json({ error: "link_failed" }, { status: 500 });
	}

	return Response.json({
		linked: true,
		connectionId: result.connectionId,
		created: result.created,
	});
}
