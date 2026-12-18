/**
 * Who a "your own AI key" route is answering: the account in the signed `ae_session` cookie,
 * and nothing else.
 *
 *  - The cookie only. An MCP key and a recorder or upload token are not read, so support
 *    tooling that acts as a user through one of those never reaches a key.
 *  - A guest has no account and no cookie, and gets 401.
 *  - The account id is never taken from the request's body or address.
 *
 *  - A worker box's page is refused (403 `box_session`). A box signs in through
 *    `/worker/authorize`, whose cookie says it was made for a box, and so does anything made
 *    from that cookie (a renewal, a recorder or OBS link). The page on a box already keeps
 *    off the keys (`ownKeyAllowedHere` in lib/llm/own-keys/page.ts); this is the server
 *    saying the same, so a box that called these routes itself is not answered either.
 *
 * Server only.
 */

import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { SESSION_COOKIE, sessionCookieIsFromBox } from "@/lib/ghl/sso";

export async function ownKeyRouteUser(
	request: AppRequest,
): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
	if (sessionCookieIsFromBox(request.cookies.get(SESSION_COOKIE)?.value)) {
		return { ok: false, response: Response.json({ error: "box_session" }, { status: 403 }) };
	}
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session;
	return { ok: true, userId: session.internalUserId };
}
