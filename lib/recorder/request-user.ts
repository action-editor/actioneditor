/**
 * Who a request coming from the standalone recorder page is acting as.
 *
 * Normally the recorder has the first-party `ae_session` cookie that
 * /recorder/authorize set for it. In an iOS webview the pop-out lands in Safari, where
 * that cookie can be dropped — so the signed recorder token the page carries in
 * its URL is the fallback credential.
 *
 * The token is not a widening of authority: /recorder/authorize mints a full
 * session cookie from that same token, so anything its holder can reach here
 * they could already reach with the cookie. Per-project permission is still
 * enforced by `assertProjectAccess` at every call site.
 */

import { cookies } from "@/src/web/request";
import { RECORDER_TOKEN_HEADER } from "@/lib/auth/api-headers";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { verifyRecorderToken } from "@/lib/recorder/auth";

export { RECORDER_TOKEN_HEADER };

export async function resolveRecorderRequestUser(
	request: Request,
): Promise<string | null> {
	const cookieStore = await cookies();
	const cookieUser = readSessionCookie(
		cookieStore.get(SESSION_COOKIE)?.value,
	);
	if (cookieUser) return cookieUser;

	const claims = verifyRecorderToken(
		request.headers.get(RECORDER_TOKEN_HEADER),
	);
	return claims?.userId ?? null;
}
