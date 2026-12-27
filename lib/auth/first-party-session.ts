import { cookies } from "@/src/web/request";
import {
	readSessionCookie,
	readSessionCookiePayload,
	sessionCookieIsShortLived,
	signState,
	verifyState,
	SESSION_COOKIE,
} from "@/lib/ghl/sso";

/** True when this browser already has a first-party `ae_session` cookie. */
export async function hasFirstPartySession(): Promise<boolean> {
	const jar = await cookies();
	return Boolean(readSessionCookie(jar.get(SESSION_COOKIE)?.value));
}

/** Internal `users.id` from the first-party session cookie, or null. */
export async function readFirstPartyInternalUserId(): Promise<string | null> {
	const jar = await cookies();
	return readSessionCookie(jar.get(SESSION_COOKIE)?.value);
}

/** The session cookie lasts 30 days; one with less than this left is written again. */
export const SESSION_COOKIE_RENEW_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether the experience layout should write the session cookie on this load.
 *
 * The write is a Server Action, and a Server Action that sets a cookie
 * re-renders the page: the editor got its template a second time on every
 * signed-in load. So it is written only when this request did not carry a
 * good cookie for this account: none, another account's, one without an
 * expiry, one in the shape from before session cookies were marked (so it is
 * replaced before that shape stops being read), or one that runs out within a
 * week (renewing keeps an account that opens the editor at least weekly
 * signed in, as writing on every load did). Never for a worker box's cookie.
 */
export function sessionCookieNeedsWrite(
	cookieValue: string | null | undefined,
	internalUserId: string,
	now: number = Date.now(),
): boolean {
	const data = readSessionCookiePayload(cookieValue, now);
	if (!data || !internalUserId || data.userId !== internalUserId) return true;
	// A worker box's cookie is never written again from here, whatever its
	// length or shape: it lasts an hour and only the box's own page keeps it
	// (lib/auth/box-session.ts). Writing it here made a 30-day box session.
	if (data.from === "box") return false;
	if (data.legacy) return true;
	// A cookie signed for less than a sign-in's 30 days (HighLevel's word alone gives seven,
	// lib/ghl/active-user.ts) keeps its own end: writing it again would make it a full one.
	if (sessionCookieIsShortLived(data)) return false;
	return data.exp - now < SESSION_COOKIE_RENEW_WITHIN_MS;
}

/** How long a page's grant to write the session cookie stays good. */
export const SESSION_COOKIE_GRANT_TTL_MS = 15 * 60 * 1000;

type SessionCookieGrant = { sessionCookieFor: string; exp: number; fromBox?: true };

/**
 * A signed note that the server verified this account on this page load,
 * which the page trades for the session cookie (`setSessionCookieAction`).
 *
 * A Server Action is a public endpoint: anyone can call it with any argument.
 * The action used to sign whatever user id it was sent, which handed a 30-day
 * session for any account to anyone who knew its id; now it takes only this.
 * The grant has no `userId`, so it does not pass as a session cookie itself.
 * Null when it cannot be signed (no GHL_SHARED_SECRET), and the cookie is then
 * not written, as before.
 */
export function signSessionCookieGrant(
	internalUserId: string,
	now: number = Date.now(),
	options: { fromBox?: boolean } = {},
): string | null {
	if (!internalUserId) return null;
	try {
		return signState({
			sessionCookieFor: internalUserId,
			exp: now + SESSION_COOKIE_GRANT_TTL_MS,
			// The account was verified from a worker box's cookie: the cookie written from
			// this grant stays a box's (see `SessionCookiePayload.from` in lib/ghl/sso.ts).
			...(options.fromBox ? { fromBox: true as const } : {}),
		} satisfies SessionCookieGrant);
	} catch {
		return null;
	}
}

/** The account a grant was signed for; null for a bare id, a forged or stale grant, or anything else. */
export function readSessionCookieGrant(grant: unknown, now: number = Date.now()): string | null {
	if (typeof grant !== "string") return null;
	const data = verifyState<Partial<SessionCookieGrant>>(grant);
	if (!data || typeof data.sessionCookieFor !== "string" || !data.sessionCookieFor) return null;
	if (typeof data.exp !== "number" || now > data.exp) return null;
	return data.sessionCookieFor;
}

/**
 * When a grant was signed: its `exp` less {@link SESSION_COOKIE_GRANT_TTL_MS}. Read it only
 * after `readSessionCookieGrant`; 0 (the oldest time there is) for anything that is not a grant.
 */
export function sessionCookieGrantIssuedAt(grant: unknown): number {
	if (typeof grant !== "string") return 0;
	const exp = verifyState<Partial<SessionCookieGrant>>(grant)?.exp;
	return typeof exp === "number" && Number.isFinite(exp) ? exp - SESSION_COOKIE_GRANT_TTL_MS : 0;
}

/** Whether a good grant was signed for a worker box's session. Read it only after `readSessionCookieGrant`. */
export function sessionCookieGrantIsFromBox(grant: unknown): boolean {
	if (typeof grant !== "string") return false;
	return verifyState<Partial<SessionCookieGrant>>(grant)?.fromBox === true;
}
