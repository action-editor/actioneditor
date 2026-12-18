import type { AppRequest } from "@/src/web/http";
import { readPersonSession } from "@/lib/auth/person-session";
import { verifyState, SESSION_COOKIE } from "@/lib/ghl/sso";
import { authorizationRedirect, checkConsentTicket, pickAuthorizeParams } from "@/lib/oauth/consent";
import { requestOrigin } from "@/lib/oauth/metadata";
import { appOAuthServer } from "@/lib/oauth/server-instance";
import { standaloneCss } from "@/lib/theme/standalone-page";

/**
 * GET /api/oauth/authorize?response_type=code&client_id&redirect_uri&scope?&state?
 *     &code_challenge&code_challenge_method=S256&resource?
 *
 * Unknown client or unregistered redirect_uri → 400 HTML page (never redirected).
 * Other request errors → 302 to redirect_uri?error=…&state&iss.
 * Valid → 302 to /oauth/consent with the same parameters. Consent is always
 * asked: no client is auto-approved.
 *
 * POST /api/oauth/authorize (form from /oauth/consent): the same parameters plus
 * `ticket` (signed by the consent page for this user and these parameters) and
 * `decision` ("approve" | "deny"). Needs the signed-in session cookie.
 * → 303 to redirect_uri?code=…&state&iss, or ?error=access_denied&state&iss.
 */
export async function GET(request: AppRequest): Promise<Response> {
	const params = pickAuthorizeParams(request.nextUrl.searchParams);
	let check: Awaited<ReturnType<ReturnType<typeof appOAuthServer>["checkAuthorizeRequest"]>>;
	try {
		check = await appOAuthServer().checkAuthorizeRequest(params);
	} catch {
		return htmlError("The authorization server is unavailable. Try again later.", 503);
	}
	if (!check.ok && !check.redirect) return htmlError(check.description, 400);
	if (!check.ok) {
		return redirect(
			authorizationRedirect(check.redirectUri, requestOrigin(request), check.state, {
				error: check.error,
				description: check.description,
			}),
			302,
		);
	}
	return redirect(`${requestOrigin(request)}/oauth/consent?${params.toString()}`, 302);
}

export async function POST(request: AppRequest): Promise<Response> {
	const issuer = requestOrigin(request);
	// The form comes from our own consent page; refuse a post made from another site.
	const origin = request.headers.get("origin");
	if (origin && origin !== issuer) return htmlError("This request did not come from the consent page.", 403);

	const form = new URLSearchParams(await request.text().catch(() => ""));
	const params = pickAuthorizeParams(form);
	// The person's own sign-in: a worker box's session never grants an app access
	// to the account (lib/auth/person-session.ts).
	const userId = readPersonSession(request.cookies.get(SESSION_COOKIE)?.value);
	if (!userId) return htmlError("You are not signed in. Start again from the app that sent you here.", 401);
	if (!checkConsentTicket(verifyState, form.get("ticket"), userId, params)) {
		return htmlError("This consent form expired or was changed. Start again from the app that sent you here.", 400);
	}

	const server = appOAuthServer();
	let check: Awaited<ReturnType<typeof server.checkAuthorizeRequest>>;
	try {
		check = await server.checkAuthorizeRequest(params);
	} catch {
		return htmlError("The authorization server is unavailable. Try again later.", 503);
	}
	if (!check.ok && !check.redirect) return htmlError(check.description, 400);
	if (!check.ok) {
		return redirect(
			authorizationRedirect(check.redirectUri, issuer, check.state, {
				error: check.error,
				description: check.description,
			}),
			303,
		);
	}
	const req = check.request;
	if (form.get("decision") !== "approve") {
		return redirect(
			authorizationRedirect(req.redirectUri, issuer, req.state, {
				error: "access_denied",
				description: "The user declined.",
			}),
			303,
		);
	}
	try {
		const code = await server.issueCode(userId, req);
		return redirect(authorizationRedirect(req.redirectUri, issuer, req.state, { code }), 303);
	} catch {
		return redirect(
			authorizationRedirect(req.redirectUri, issuer, req.state, {
				error: "server_error",
				description: "Could not issue an authorization code.",
			}),
			303,
		);
	}
}

function redirect(location: string, status: 302 | 303): Response {
	return new Response(null, { status, headers: { Location: location, "Cache-Control": "no-store" } });
}

function htmlError(message: string, status: number): Response {
	const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Authorization failed</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><style>${standaloneCss("light")}</style></head>
<body>
<h1>Could not connect this app</h1>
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
