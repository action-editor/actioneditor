import {
	readSessionCookiePayload,
	SESSION_COOKIE_MAX_AGE,
	serializeSessionCookie,
	sessionCookieIsShortLived,
	signSessionCookie,
} from "@/lib/ghl/sso";

/**
 * The session cookie a link opens (a recorder link, an OBS browser-source link): for the
 * link's account, good no longer than the link itself, and marked like a worker box's
 * (`from: "box"`), so the routes that answer only the person (their own AI keys) refuse it
 * and anything made from it stays marked. Neither page uses those routes.
 *
 * A link used to open a full 30-day session for whoever held it. Now a 2-hour recorder link
 * opens at most 2 hours, and the experience layout does not stretch such a cookie
 * (`sessionCookieNeedsWrite` in lib/auth/first-party-session.ts).
 *
 * Null when the browser already holds a good cookie for the same account that lasts at least
 * as long: that one is left alone, so opening the recorder does not shorten or mark the
 * person's own sign-in.
 */
export function linkSessionSetCookie(input: {
	userId: string;
	/** Epoch ms the link stops being good. */
	linkExpiresAt: number;
	/** The `ae_session` value the request carried, if any. */
	currentCookie?: string | null;
	now?: number;
}): string | null {
	const now = input.now ?? Date.now();
	const current = readSessionCookiePayload(input.currentCookie, now);
	if (current && current.userId === input.userId && current.exp >= input.linkExpiresAt) return null;
	const lifetimeSeconds = Math.min(SESSION_COOKIE_MAX_AGE, Math.floor((input.linkExpiresAt - now) / 1000));
	if (lifetimeSeconds < 1) return null;
	return serializeSessionCookie(signSessionCookie(input.userId, { fromBox: true, lifetimeSeconds }), {
		maxAge: lifetimeSeconds,
	});
}

/**
 * True when this `ae_session` value may mint a new link (a recorder token, an OBS player
 * link): a good, full-length sign-in that is not a worker box's. Those links are made from
 * the person's own editor session; a short-lived cookie a link opened, or a box's, must not
 * mint a link that outlives it (the new link would open a fresh session of its own).
 */
export function sessionMayMintLinks(cookieValue: string | null | undefined, now: number = Date.now()): boolean {
	const payload = readSessionCookiePayload(cookieValue, now);
	if (!payload) return false;
	return payload.from !== "box" && !sessionCookieIsShortLived(payload);
}
