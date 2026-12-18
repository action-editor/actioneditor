import type { AppRequest } from "@/src/web/http";
import { json, MIN_PASSWORD_LENGTH, readAuthBody } from "@/lib/auth/app-route";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { freshSessionCookieValue, revokeSessions } from "@/lib/auth/session-revocation";
import {
	readSessionCookiePayload,
	SESSION_COOKIE,
	serializeSessionCookie,
	sessionCookieIsFromBox,
} from "@/lib/ghl/sso";

/**
 * POST /api/auth/password/set { password }
 *
 * Someone signed in (by code, link or Google) adds or changes a password for
 * next time. Authorised by the app cookie; the auth user comes from `users`.
 */

export async function POST(request: AppRequest): Promise<Response> {
	const userId = await getCookieUserId();
	if (!userId) return json(401, { error: "Sign in first." });
	// A worker box's page, or a session a recorder or OBS link opened, acts for the account
	// but is not the person: it may not set the password that outlives it.
	if (sessionCookieIsFromBox(request.cookies.get(SESSION_COOKIE)?.value)) {
		return json(403, { error: "box_session" });
	}
	const body = await readAuthBody(request);
	const password = typeof body.password === "string" ? body.password : "";
	if (password.length < MIN_PASSWORD_LENGTH) {
		return json(400, { error: `Use a password of at least ${MIN_PASSWORD_LENGTH} characters.` });
	}
	const service = getServiceSupabase();
	const { data, error } = await service
		.from("users")
		.select("auth_user_id")
		.eq("id", userId)
		.maybeSingle();
	if (error) {
		console.error("[app-auth] users lookup failed", error.message);
		return json(500, { error: "We could not look up your account." });
	}
	const authUserId = (data?.auth_user_id as string | null | undefined) ?? null;
	if (!authUserId) return json(400, { error: "This account did not sign in with email." });
	const { error: updateError } = await service.auth.admin.updateUserById(authUserId, { password });
	if (updateError) {
		console.warn("[app-auth] password set failed", updateError.message);
		return json(400, { error: updateError.message || "That password was not accepted." });
	}
	// A new password ends every other session (lib/auth/session-revocation.ts): a cookie
	// someone else took keeps no access. This device gets a fresh cookie, both copies, so it
	// stays signed in. The password is set either way; a failed revoke is logged, not shown.
	const revoked = await revokeSessions(service, { column: "id", value: userId });
	if (!revoked.ok) {
		console.warn("[app-auth] sessions not revoked after password set", revoked.reason, revoked.message ?? "");
		return json(200, { ok: true });
	}
	const payload = readSessionCookiePayload(request.cookies.get(SESSION_COOKIE)?.value);
	const headers = new Headers();
	if (payload && payload.userId === userId) {
		const fresh = freshSessionCookieValue(payload);
		headers.append("Set-Cookie", serializeSessionCookie(fresh));
		headers.append("Set-Cookie", serializeSessionCookie(fresh, { partitioned: true }));
	}
	return json(200, { ok: true }, headers);
}
