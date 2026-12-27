/**
 * Who a request from the standalone recorder page acts as, and the one place a recorder link's
 * token stands in for a sign-in.
 *
 * A link opens no session (app/(embeds)/recorder/authorize): the page sends the link's signed
 * token in the `x-recorder-token` header, and a route takes it only by asking here instead of
 * reading the cookie. Those are the routes that list the places a take can go, make a folder,
 * upload, and file the take. A route that does more must not ask here: tools, the editor,
 * deleting, moving and sharing answer the `ae_session` cookie alone, and that is what keeps
 * whoever holds a link away from the rest of the account. Reach is still checked at each route.
 */

import { cookies } from "@/src/web/request";
import { RECORDER_TOKEN_HEADER } from "@/lib/auth/api-headers";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { readRecorderToken } from "@/lib/recorder/auth";

export { RECORDER_TOKEN_HEADER };

/**
 * The account behind a request that may carry a recorder link. The link comes before the
 * cookie: it can be opened in a browser signed in as somebody else, and the take belongs to
 * the account the link was made for. Past its end a link lets nobody in, but the same
 * account's own sign-in may still save a take that ran longer than the link lasts.
 */
export function recorderRequestUser(input: {
	/** The {@link RECORDER_TOKEN_HEADER} value, when the request has one. */
	token?: string | null;
	/** The `ae_session` value, when the browser has one. */
	cookie?: string | null;
}): string | null {
	const signedIn = readSessionCookie(input.cookie);
	if (!input.token) return signedIn;
	const link = readRecorderToken(input.token);
	if (!link) return null;
	return Date.now() <= link.exp || signedIn === link.userId ? link.userId : null;
}

export async function resolveRecorderRequestUser(
	request: Request,
): Promise<string | null> {
	const cookieStore = await cookies();
	return recorderRequestUser({
		token: request.headers.get(RECORDER_TOKEN_HEADER),
		cookie: cookieStore.get(SESSION_COOKIE)?.value,
	});
}

/** True when a recorder link is asking, so a route that answers a signed-in person with more can answer it with less. */
export function fromRecorderLink(request: Request): boolean {
	return Boolean(request.headers.get(RECORDER_TOKEN_HEADER));
}
