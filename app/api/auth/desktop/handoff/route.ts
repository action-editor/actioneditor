import type { AppRequest } from "@/src/web/http";
import { originOf } from "@/lib/auth/app-route";
import { handoffPage, makeDesktopSignInCode } from "@/lib/auth/desktop-sign-in";
import { personSessionRefusal } from "@/lib/auth/person-session";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/ghl/sso";
import { isSignInChallenge } from "@/lib/desktop/sign-in-link";

/**
 * GET /api/auth/desktop/handoff?challenge
 *
 * Where the browser lands after Google sign-in that the desktop app started
 * (lib/desktop/sign-in-link.ts). Signed in: a page that opens
 * `actioneditor://sign-in?code=…`, the code binding this account to the
 * app's challenge. Not signed in: the sign-in page first, then back here.
 *
 * The code becomes a full 30-day sign-in in the app (`exchange`), so only the
 * person's own sign-in gets one: a worker box's session (or a recorder or OBS
 * link's) is answered 403 (lib/auth/person-session.ts).
 */

export async function GET(request: AppRequest): Promise<Response> {
	const challenge = request.nextUrl.searchParams.get("challenge");
	if (!isSignInChallenge(challenge)) return new Response("Bad request", { status: 400 });
	const refused = personSessionRefusal(request.cookies.get(SESSION_COOKIE)?.value);
	if (refused) return refused;
	const session = await getSessionUserForRequest(request);
	if (!session.ok) {
		const back = `${request.nextUrl.pathname}?challenge=${challenge}`;
		return Response.redirect(new URL(`/login?next=${encodeURIComponent(back)}`, originOf(request)).toString(), 302);
	}
	return new Response(handoffPage(makeDesktopSignInCode(session.internalUserId, challenge)), {
		status: 200,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
			"X-Frame-Options": "DENY",
		},
	});
}
