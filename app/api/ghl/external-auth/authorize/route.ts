import type { AppRequest } from "@/src/web/http";
import { isAllowedExtAuthRedirect } from "@/lib/ghl/external-auth";
import { CONSENT_PAGE_PATH, signExtAuthRequest } from "@/lib/ghl/external-auth-consent";
import { standaloneCss } from "@/lib/theme/standalone-page";

/**
 * GET /api/ghl/external-auth/authorize  (public path: /api/ext-auth/authorize)
 *
 * Entry point for GoHighLevel's "External Authentication" / Custom Auth flow.
 * GHL redirects the user here when they click "Connect to Action Editor"
 * on the External Connection tab.
 *
 * GHL's request looks like:
 *   GET /api/ext-auth/authorize
 *     ?redirect_uri=https://services.leadconnectorhq.com/oauth/clients/.../callback
 *     &state=<ghl-state>
 *     &response_type=code
 *
 * Nothing is minted here. `redirect_uri` and `state` are signed into a
 * 10-minute request token (lib/ghl/external-auth-consent.ts) and the browser
 * goes to the consent page, /oauth/highlevel, which sends a signed-out visitor
 * to sign in first and then asks the person. Allow and Cancel post to
 * /api/ext-auth/consent. The address is relative, so the page opens on the
 * host HighLevel called.
 */
export async function GET(request: AppRequest) {
	const { searchParams } = request.nextUrl;
	const ghlRedirectUri = searchParams.get("redirect_uri");
	const ghlState = searchParams.get("state");

	if (!ghlRedirectUri || !ghlState) {
		return errorResponse("Missing redirect_uri or state from HighLevel.");
	}
	// The code is for HighLevel's own callback and nowhere else (see isAllowedExtAuthRedirect).
	if (!isAllowedExtAuthRedirect(ghlRedirectUri)) {
		return errorResponse("This redirect_uri is not a HighLevel address.");
	}

	let token: string;
	try {
		token = signExtAuthRequest({ redirectUri: ghlRedirectUri, state: ghlState });
	} catch {
		return errorResponse("Connecting is not configured on this server.", 503);
	}

	return new Response(null, {
		status: 302,
		headers: {
			Location: `${CONSENT_PAGE_PATH}?request=${encodeURIComponent(token)}`,
			"Cache-Control": "no-store",
		},
	});
}

function errorResponse(message: string, status = 400): Response {
	const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Connection failed</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><style>${standaloneCss("light")}</style></head>
<body>
<h1>Couldn't connect</h1>
<p>${escapeHtml(message)}</p>
</body></html>`;
	return new Response(html, {
		status,
		headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
	});
}

function escapeHtml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}
