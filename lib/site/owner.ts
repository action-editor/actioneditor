import type { AppRequest } from "@/src/web/http";
import { adminCookieFrom, adminSignInMissing } from "@/lib/admin/session";
import { isInstallOwner } from "@/lib/auth/admin";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The signed-in account when it owns this site (an `ADMIN_EMAILS` address,
 * lib/auth/admin.ts), else the response to send instead: 401 signed out, 403
 * for anyone else. On an install with a setup token the owner must also be
 * signed in at /admin (lib/admin/session.ts), else 403 with code admin_sign_in.
 */
export async function siteOwnerForRequest(
	request: AppRequest,
): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session;
	const { data } = await getServiceSupabase().from("users").select("email").eq("id", session.internalUserId).maybeSingle();
	if (!isInstallOwner(data as { email?: string | null } | null)) {
		return { ok: false, response: Response.json({ error: "Only the site's owner can do that." }, { status: 403 }) };
	}
	const missing = adminSignInMissing(adminCookieFrom(request.headers.get("cookie")), session.internalUserId);
	if (missing) return { ok: false, response: Response.json({ error: missing.message, code: missing.code }, { status: 403 }) };
	return { ok: true, userId: session.internalUserId };
}
