"use server";

import { cookies } from "@/src/web/request";
import {
	readSessionCookieGrant,
	sessionCookieGrantIsFromBox,
	sessionCookieGrantIssuedAt,
} from "@/lib/auth/first-party-session";
import { SESSION_REVOCATION_MAX_DELAY_MS, sessionIssuedAtIsRevoked } from "@/lib/auth/session-revocation";
import {
	signSessionCookie,
	SESSION_COOKIE,
	SESSION_COOKIE_MAX_AGE,
} from "@/lib/ghl/sso";

/**
 * Server action to set the ae_session cookie.
 * Called from the experience layout's client component on mount.
 *
 * It takes the grant the server signed for the account it verified on this
 * page load (`signSessionCookieGrant`), never a bare user id: anyone can call
 * a Server Action with any argument, and one that signed the id it was sent
 * gave a session for any account to anyone who knew the id.
 */
export async function setSessionCookieAction(grant: string) {
	const internalUserId = readSessionCookieGrant(grant);
	if (!internalUserId) return;
	// A grant signed for a worker box's session writes nothing: a box's cookie lasts an
	// hour and only its own page keeps it (lib/auth/box-session.ts). Written here it
	// became a 30-day box session.
	if (sessionCookieGrantIsFromBox(grant)) return;
	// Sign out everywhere (lib/auth/session-revocation.ts): a grant is good for 15 minutes,
	// and one taken just before (or, on a server instance still trusting its cached value,
	// just after) the account ended its sessions must not become a fresh cookie. Asked
	// afresh, and as if the grant were that much older; fails open, like the proxy check.
	if (await sessionIssuedAtIsRevoked(internalUserId, sessionCookieGrantIssuedAt(grant) - SESSION_REVOCATION_MAX_DELAY_MS)) {
		return;
	}
	const jar = await cookies();
	jar.set(SESSION_COOKIE, signSessionCookie(internalUserId), {
		path: "/",
		httpOnly: true,
		secure: true,
		sameSite: "none",
		// Partitioned (CHIPS), so the cookie also persists where the app is
		// embedded in another site's frame (mobile browsers drop it otherwise).
		partitioned: true,
		maxAge: SESSION_COOKIE_MAX_AGE,
	});
}
