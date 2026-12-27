import { createServerClient } from "@supabase/ssr";
import { AppResponse, type AppRequest } from "@/src/web/http";
import { CROSS_SITE_REFUSAL, crossSiteVerdict } from "@/lib/auth/cross-site-guard";
import { BOX_SESSION_REFUSAL, boxSessionVerdict } from "@/lib/auth/person-session";
import { WORKFLOW_MACHINE_REFUSAL, workflowMachineVerdict } from "@/lib/auth/workflow-machine-session";
import { clearRevokedSessionCookie, dropRevokedSessionCookie } from "@/lib/auth/session-revocation";
import { applySecurityHeaders } from "@/lib/site/security-headers";

export { isCrossSiteRequest } from "@/lib/auth/cross-site-guard";

export async function updateSession(request: AppRequest): Promise<AppResponse> {
	// Cross-site request forgery: a write to /api/ (or a GET that changes
	// something) sent by another site's page with the session cookie on it is
	// refused, for both builds (lib/auth/cross-site-guard.ts). First, so no
	// early return below can step around it.
	if (crossSiteVerdict(request).refuse) {
		return AppResponse.json(CROSS_SITE_REFUSAL, { status: 403 });
	}
	// A worker box's session (or a link's) asking for what only the person may:
	// API keys, connections, billing, the account itself (lib/auth/person-session.ts).
	// Here for the same reason: every route, both builds, before any early return.
	if (boxSessionVerdict(request).refuse) {
		return AppResponse.json(BOX_SESSION_REFUSAL, { status: 403 });
	}
	// A HighLevel workflow machine's page asking for an upload that takes no save stamp:
	// its files go where the step's stamp says, or nowhere (lib/auth/workflow-machine-session.ts).
	if (workflowMachineVerdict(request).refuse) {
		return AppResponse.json(WORKFLOW_MACHINE_REFUSAL, { status: 403 });
	}
	// Sign out everywhere (lib/auth/session-revocation.ts): a session cookie
	// signed before its account's `sessions_valid_after` is taken off this
	// request, so no route or page below sees it (as if it had expired), and
	// the browser is told to drop it. Before the early returns below.
	if (await dropRevokedSessionCookie(request)) {
		return clearRevokedSessionCookie(await updateSession(request));
	}
	// PayPal and BeeHiiv webhooks: called by those services, no session.
	if (
		request.nextUrl.pathname === "/api/paypal/webhook" ||
		request.nextUrl.pathname.startsWith("/api/beehiiv/")
	) {
		return AppResponse.next({ request });
	}
	// GHL Custom Page: framed by HighLevel (lib/site/security-headers.ts), no
	// Supabase session needed.
	if (request.nextUrl.pathname.startsWith("/ext/")) {
		const response = AppResponse.next({ request });
		applySecurityHeaders(response.headers, request.nextUrl.pathname);
		return response;
	}
	// HighLevel API routes: only our own pages call them (same origin, so no
	// CORS headers). A write another site's page makes was refused above, with
	// or without the session cookie.
	if (request.nextUrl.pathname.startsWith("/api/ghl/")) {
		return AppResponse.next({ request });
	}
	const path = request.nextUrl.pathname;
	const response = AppResponse.next({ request });
	// Who may frame this page, and the other page headers
	// (lib/site/security-headers.ts): this site only by default; never for the
	// OAuth consent screen and the page that links a WordPress user to an
	// account (a hostile page could get a signed-in person to press Allow).
	// Set here, on the response the session refresh below also writes its
	// cookies to, so nothing else changes. Nothing for API routes.
	applySecurityHeaders(response.headers, path);

	try {
		const supabaseUrl = process.env.PUBLIC_SUPABASE_URL;
		const supabaseAnonKey = process.env.PUBLIC_SUPABASE_ANON_KEY;
		if (!supabaseUrl || !supabaseAnonKey) return response;

		const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
			cookies: {
				getAll() {
					return request.cookies.getAll();
				},
				setAll(cookiesToSet) {
					cookiesToSet.forEach(({ name, value, options }) =>
						response.cookies.set(name, value, options),
					);
				},
			},
		});
		await supabase.auth.getSession();
	} catch {
		// Session refresh failed; continue without session
	}

	return response;
}
