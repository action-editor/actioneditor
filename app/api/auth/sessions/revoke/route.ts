import type { AppRequest } from "@/src/web/http";
import { json } from "@/lib/auth/app-route";
import { freshSessionCookieValue, revokeSessions } from "@/lib/auth/session-revocation";
import {
	readSessionCookiePayload,
	SESSION_COOKIE,
	serializeSessionCookie,
	sessionCookieIsShortLived,
} from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/auth/sessions/revoke — "Sign out everywhere".
 *
 * Every session cookie of the signed-in account signed before now stops working
 * (`users.sessions_valid_after`, enforced in proxy.ts through
 * lib/auth/session-revocation.ts; other server instances catch up within a minute).
 * This device stays signed in: the answer carries a fresh cookie, both copies (first-party
 * and the Partitioned one HighLevel's frame uses), so neither old copy is left to be refused.
 *
 * Only the person: a worker box's page, or a session a recorder or OBS link opened, acts for
 * the account but may not end its other sessions (and must not get a fresh cookie from it).
 * Normal sign-out (/api/auth/logout) still ends only this device's session.
 */

export async function POST(request: AppRequest): Promise<Response> {
	const payload = readSessionCookiePayload(request.cookies.get(SESSION_COOKIE)?.value);
	if (!payload) return json(401, { error: "Unauthorized" });
	if (payload.from === "box" || sessionCookieIsShortLived(payload)) {
		return json(403, { error: "box_session" });
	}
	const service = getServiceSupabase();
	const { data: user, error: lookupError } = await service
		.from("users")
		.select("id")
		.eq("id", payload.userId)
		.maybeSingle();
	if (lookupError) {
		console.error("[sessions-revoke] users lookup failed", lookupError.message);
		return json(500, { error: "We could not look up your account." });
	}
	if (!user) return json(401, { error: "Unauthorized" });

	const result = await revokeSessions(service, { column: "id", value: payload.userId });
	if (!result.ok) {
		if (result.reason === "unavailable") {
			return json(503, { error: "Signing out everywhere is not available yet." });
		}
		console.error("[sessions-revoke] write failed", result.message);
		return json(500, { error: "We could not sign out your other sessions." });
	}

	// Signed after the write, so it is not "before" it.
	const fresh = freshSessionCookieValue(payload);
	const headers = new Headers();
	headers.append("Set-Cookie", serializeSessionCookie(fresh));
	headers.append("Set-Cookie", serializeSessionCookie(fresh, { partitioned: true }));
	return json(200, { ok: true, sessionsValidAfter: new Date(result.validAfter).toISOString() }, headers);
}
