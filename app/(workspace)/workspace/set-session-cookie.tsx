import { signSessionCookieGrant } from "@/lib/auth/first-party-session";
import { SetSessionCookieClient } from "./set-session-cookie-client";

/**
 * Sets the ae_session cookie for the account this request was verified as.
 * A server component: it signs a short-lived grant for that account, and the
 * client half trades the grant for the cookie through a server action, which
 * never takes a bare user id (see `setSessionCookieAction`).
 *
 * `write` is false when the request already carried a good cookie for this
 * account (lib/auth/first-party-session.ts `sessionCookieNeedsWrite`): the action
 * re-renders the page, which made the editor load its template twice.
 */
export function SetSessionCookie({
	internalUserId,
	write = true,
	fromBox = false,
}: {
	internalUserId: string;
	write?: boolean;
	/** The request's cookie was made for a worker box: the one written here stays a box's. */
	fromBox?: boolean;
}) {
	return (
		<SetSessionCookieClient grant={write ? signSessionCookieGrant(internalUserId, Date.now(), { fromBox }) : null} />
	);
}
