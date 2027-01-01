import type { AppRequest } from "@/src/web/http";
import { redirectWithCookies, startOAuthBinding } from "@/lib/auth/oauth-browser-binding";
import { GHL_OAUTH_STATE_TTL_MS, signGhlOAuthState } from "@/lib/ghl/oauth-state";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";

/**
 * GET /api/ghl/auth/start
 *
 * Initiates the GHL OAuth flow. The user is redirected to GHL's location
 * chooser so they can authorize Action Editor for one or more
 * sub-accounts.
 *
 * This is a fallback path — the primary "Connect GoHighLevel" button on the
 * app side first tries our own location picker (backed by an existing
 * Company-level token) and only opens this OAuth flow when there is no Company
 * connection the account may pick from. Once the app goes Live in the HL Marketplace, this
 * page will work for all users. While it's still in Draft, only whitelisted
 * locations can complete the flow.
 *
 * The install URL is the one the developer portal shows under "Install link":
 * `marketplace.gohighlevel.com/v2/oauth/chooselocation` with `version_id`.
 * The older `marketplace.leadconnectorhq.com/oauth/chooselocation?appVersionId=`
 * form stopped resolving the app in 2026 ("No integration found with the id",
 * `error.noAppVersionIdFound`) even with the right id.
 *
 * Only the signed-in account (the session cookie) can start the flow; anyone
 * else is sent to sign in and back. The account rides in an HMAC-signed,
 * short-lived `state`, which the callback verifies before linking anything:
 * an unsigned id in the URL would let anyone link a HighLevel to any account.
 * The state also names a one-time cookie set here (lib/auth/oauth-browser-binding.ts),
 * so the callback links only in the browser that started, signed in as the same
 * account: a chooser address passed to somebody else connects nothing.
 */
export async function GET(request: AppRequest) {
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	if (!userId) {
		const login = new URL("/login", request.nextUrl.origin);
		login.searchParams.set("next", "/api/ghl/auth/start");
		return Response.redirect(login.toString(), 302);
	}

	const clientId = process.env.GHL_CLIENT_ID;
	const redirectUri = process.env.GHL_REDIRECT_URI;
	if (!clientId || !redirectUri) {
		return Response.json(
			{ error: "GHL OAuth not configured" },
			{ status: 500 },
		);
	}

	// The version id of the Draft version is the app id (the client id's prefix);
	// a published version has its own 24-char id.
	const versionId = process.env.GHL_APP_VERSION_ID || clientId.split("-")[0];

	// `{ k: "ghl_oauth", u, exp }`: never `userId`, or the state would pass as a session cookie.
	const binding = startOAuthBinding("ghl", GHL_OAUTH_STATE_TTL_MS / 1000);
	const state = signGhlOAuthState(userId, Date.now(), binding.stateValue);

	// Charging a location's wallet is for workflow runs only (integrations/highlevel-workflows/paid.ts, run-fee.ts).
	// HighLevel refuses an install link that names a permission the app itself does not have, so only a site
	// that has a meter for them asks for it.
	await refreshSiteSettings();
	const { workflowPaidMeter, workflowPaidMeters, workflowPaidRunMeter } = siteSettings();
	const charges = workflowPaidMeter || workflowPaidMeters || workflowPaidRunMeter ? " charges.readonly charges.write" : "";

	const params = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: redirectUri,
		// workflows.write: telling a paused workflow step to carry on was refused without it (2026-12-27).
		scope: `medias.readonly medias.write socialplanner/post.readonly socialplanner/post.write socialplanner/account.readonly socialplanner/oauth.readonly socialplanner/oauth.write oauth.readonly oauth.write locations.readonly contacts.readonly contacts.write conversations.readonly conversations.write conversations/message.readonly conversations/message.write workflows.readonly workflows.write${charges}`,
		state,
		version_id: versionId,
	});

	return redirectWithCookies(`https://marketplace.gohighlevel.com/v2/oauth/chooselocation?${params}`, [binding.cookie]);
}
