import type { AppRequest } from "@/src/web/http";
import { redirectWithCookies, startOAuthBinding } from "@/lib/auth/oauth-browser-binding";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { signState } from "@/lib/ghl/sso";
import { safeReturnPath } from "@/lib/storage/connections";
import { googleDriveApp, googleDriveAuthorizeUrl, googleDriveRedirectUri } from "../../connect";

/**
 * GET /api/google-drive/auth/start?return_to=/path
 *
 * Sends the signed-in person to Google's sign-in page for this install's
 * app. Who is connecting, where to return and the redirect address travel in
 * a signed state, so the callback trusts nothing the browser could change.
 * The state also names a one-time cookie set here (lib/auth/oauth-browser-binding.ts):
 * the callback finishes only in the browser that started, signed in as the same account.
 */

/** As long as the callback accepts the state. */
const BINDING_MAX_AGE_S = 15 * 60;

export async function GET(request: AppRequest) {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return session.response;
	const app = googleDriveApp();
	if (!app) return new Response("Google Drive sign-in is not set up on this site.", { status: 501 });

	const redirectUri = googleDriveRedirectUri(request.nextUrl.origin);
	const binding = startOAuthBinding("google_drive", BINDING_MAX_AGE_S);
	let state: string;
	try {
		state = signState({
			k: "google_drive",
			u: session.internalUserId,
			r: safeReturnPath(request.nextUrl.searchParams.get("return_to")),
			ru: redirectUri,
			t: Date.now(),
			n: binding.stateValue,
		});
	} catch {
		return new Response("This site is missing the secret that sign-in to Google Drive needs.", { status: 501 });
	}
	return redirectWithCookies(googleDriveAuthorizeUrl({ clientId: app.clientId, redirectUri, state }), [binding.cookie]);
}
