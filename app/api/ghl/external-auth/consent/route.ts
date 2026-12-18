import type { AppRequest } from "@/src/web/http";
import { isCrossSiteRequest } from "@/lib/auth/cross-site-guard";
import { sessionMayMintLinks } from "@/lib/auth/link-session";
import { isAllowedExtAuthRedirect, storeConsentedAuthCode } from "@/lib/ghl/external-auth";
import {
	checkConsentTicket,
	consentAuthCode,
	extAuthCallbackUrl,
	readExtAuthRequest,
} from "@/lib/ghl/external-auth-consent";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { requestOrigin } from "@/lib/oauth/metadata";
import { standaloneCss } from "@/lib/theme/standalone-page";

/**
 * POST /api/ghl/external-auth/consent  (public path: /api/ext-auth/consent)
 *
 * The answer from the HighLevel consent page (/oauth/highlevel), a form with:
 *   request   the signed request token GET /api/ext-auth/authorize made (HighLevel's
 *             redirect_uri and state, 10 minutes)
 *   ticket    signed by the page for the account it showed and this request
 *   decision  "approve" | "deny"
 *
 * Both answers need a post from this site (the cross-site guard in the proxy refuses a
 * cross-site post carrying the session cookie; this checks again) and a good request token.
 * Cancel → 303 to HighLevel with error=access_denied and HighLevel's state.
 * Allow also needs a full sign-in (not a box's or a link's short cookie: sessionMayMintLinks)
 * and the page's ticket for that same account; then the code is stored, bound to the
 * redirect_uri, and the browser goes 303 to HighLevel with code and state. A request is
 * answered with a code once: a second Allow finds its code already stored.
 */
export async function POST(request: AppRequest): Promise<Response> {
	// The form comes from our own consent page; refuse a post made from another site.
	const origin = request.headers.get("origin");
	if (isCrossSiteRequest(request) || (origin && origin !== requestOrigin(request))) {
		return htmlError("This request did not come from the consent page.", 403);
	}

	const form = new URLSearchParams(await request.text().catch(() => ""));
	const ext = readExtAuthRequest(form.get("request"));
	if (!ext) {
		return htmlError("This connection request expired or was changed. Start again from HighLevel.", 400);
	}
	if (!isAllowedExtAuthRedirect(ext.redirectUri)) {
		return htmlError("This redirect_uri is not a HighLevel address.", 400);
	}

	if (form.get("decision") !== "approve") {
		return redirect(extAuthCallbackUrl(ext, { error: "access_denied" }));
	}

	const cookie = request.cookies.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(cookie);
	if (!userId) return htmlError("You are not signed in. Start again from HighLevel.", 401);
	if (!sessionMayMintLinks(cookie)) {
		return htmlError("This sign-in cannot connect accounts. Sign in again, then start again from HighLevel.", 403);
	}
	if (!checkConsentTicket(form.get("ticket"), userId, ext)) {
		return htmlError("This consent form expired or was changed. Start again from HighLevel.", 400);
	}

	const code = consentAuthCode(ext);
	if (!code) return htmlError("Connecting is not configured on this server.", 503);
	let stored: Awaited<ReturnType<typeof storeConsentedAuthCode>>;
	try {
		stored = await storeConsentedAuthCode(userId, ext.redirectUri, code);
	} catch {
		return redirect(extAuthCallbackUrl(ext, { error: "server_error" }));
	}
	if (stored === "used") {
		return htmlError("This connection request was already answered. Start again from HighLevel.", 400);
	}
	return redirect(extAuthCallbackUrl(ext, { code }));
}

function redirect(location: string): Response {
	return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store" } });
}

function htmlError(message: string, status: number): Response {
	const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Connection failed</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><style>${standaloneCss("light")}</style></head>
<body>
<h1>Couldn't connect</h1>
<p>${escapeHtml(message)}</p>
</body></html>`;
	return new Response(html, {
		status,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"X-Frame-Options": "DENY",
			"Content-Security-Policy": "frame-ancestors 'none'",
		},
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
