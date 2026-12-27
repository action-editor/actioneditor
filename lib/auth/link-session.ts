import { readSessionCookiePayload, sessionCookieIsShortLived } from "@/lib/ghl/sso";

/**
 * True when this `ae_session` value may mint something that works without a sign-in (a
 * recorder link, an OBS player link, a HighLevel connection code): a good, full-length sign-in
 * that is not a worker box's. What it mints lasts on its own, for hours or days, so a box's
 * session or another short-lived one makes none: it would outlive the session it came from.
 *
 * A link opens no session either (app/(embeds)/recorder/authorize and live/obs/authorize set no
 * cookie). Its signed token is all it has, and only the routes its page needs read that token
 * (lib/recorder/request-user.ts, lib/livestream/obs-ctx.ts).
 */
export function sessionMayMintLinks(cookieValue: string | null | undefined, now: number = Date.now()): boolean {
	const payload = readSessionCookiePayload(cookieValue, now);
	if (!payload) return false;
	return payload.from !== "box" && !sessionCookieIsShortLived(payload);
}
