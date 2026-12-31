import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { mayUseSubaccount } from "@/lib/ghl/location-access";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Resolve the signed-in account for a request coming from the GHL Custom Page.
 *
 * Auth model:
 *   - The `ae_session` HTTP-only cookie is the source of truth for "who is
 *     logged in in this browser" (set by OAuth callback / set-active-user,
 *     HMAC-signed so it cannot be forged client-side).
 *   - If the caller passes a `locationId` or `companyId`, we additionally
 *     verify the account may use that location, whatever company stands beside
 *     it (lib/ghl/location-access.ts), or is linked to that company.
 *
 * Returns `{ ok: true, internalUserId }` on success, or `{ ok: false, response }`
 * with a ready-to-return Response on failure (401 / 403).
 */
export async function getInternalUserForGhl(
	request: AppRequest,
	ctx: { locationId?: string | null; companyId?: string | null } = {},
): Promise<
	| { ok: true; internalUserId: string }
	| { ok: false; response: Response }
> {
	const raw = request.cookies.get(SESSION_COOKIE)?.value;
	const internalUserId = readSessionCookie(raw);
	if (!internalUserId) {
		return { ok: false, response: Response.json({ error: "Unauthorized" }, { status: 401 }) };
	}

	const { locationId, companyId } = ctx;
	if (!locationId && !companyId) {
		// Cookie-only trust: no GHL context to cross-check against.
		return { ok: true, internalUserId };
	}

	// A place we hold no connection for is nobody's: refused, never cookie-only trust.
	if (!(await mayUseSubaccount(getServiceSupabase(), internalUserId, companyId ?? null, locationId ?? null))) {
		return { ok: false, response: Response.json({ error: "Forbidden" }, { status: 403 }) };
	}

	return { ok: true, internalUserId };
}

/**
 * Convenience wrapper that reads `locationId` / `companyId` from the request
 * query string. Use in API routes where the client sends `?locationId=...&companyId=...`.
 */
export async function getInternalUserForGhlFromQuery(request: AppRequest) {
	const locationId = request.nextUrl.searchParams.get("locationId");
	const companyId = request.nextUrl.searchParams.get("companyId");
	return getInternalUserForGhl(request, { locationId, companyId });
}
