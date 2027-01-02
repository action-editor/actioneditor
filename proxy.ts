import { type AppRequest, AppResponse } from "@/src/web/http";
import { APP_PATH_HEADER, appPathFromRoutePath, routePathFromAppPath } from "@/lib/experience/app";
import { frontDoorPath, isActionEditorSurface } from "@/sites";
import { siteForwardUrl } from "@/lib/site/forward-hosts";
import { desktopRequestVerdict } from "@/lib/desktop/proxy-rules";
import {
	applySecurityHeaders,
	cspModeFromEnv,
	newCspNonce,
	type PageSecurityOptions,
	setNonceRequestHeaders,
	wantsNonce,
} from "@/lib/site/security-headers";
import { siteSettings } from "@/lib/site/settings";
import { REF_COOKIE, REF_PARAM, refCookieForVisit } from "@/lib/affiliates/types";
import { updateSession } from "@/lib/supabase/middleware";

/** A one-time code as Supabase Auth writes it: a UUID. */
const AUTH_CODE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function getHost(request: AppRequest): string {
	return request.headers.get("host")?.replace(/:\d+$/, "").toLowerCase() ?? "";
}

export async function proxy(request: AppRequest) {
	const page = pageSecurity(request);
	const response = await route(request);
	// Who may frame the page, the content policy and the other page headers,
	// on every answer (lib/site/security-headers.ts): the rewrites below
	// answer with their own response, not the one updateSession set them on.
	// Keyed on the address asked for (/app/…, not the /workspace/… it is
	// served from).
	applySecurityHeaders(response.headers, request.nextUrl.pathname, page);
	// A referral link (`?ref=<code>`, lib/affiliates): the first one a visitor
	// opens is kept for 60 days, read when they make an account or start an
	// access checkout.
	if (!request.nextUrl.pathname.startsWith("/api/")) {
		const refCookie = refCookieForVisit({
			method: request.method,
			ref: request.nextUrl.searchParams.get(REF_PARAM),
			existing: request.cookies.get(REF_COOKIE)?.value,
			secure: request.nextUrl.protocol === "https:",
		});
		if (refCookie) response.headers.append("Set-Cookie", refCookie);
	}
	return response;
}

/**
 * This request's content policy settings, and its nonce on the request
 * itself (`x-nonce`), before anything below passes the request's headers on:
 * every branch that serves a page forwards them (`{ request }`), so the
 * renderer of either build reads the nonce the response's policy names.
 * Report-only unless `CSP_ENFORCE=1` (lib/site/security-headers.ts).
 */
function pageSecurity(request: AppRequest): PageSecurityOptions {
	const options: PageSecurityOptions = {
		mode: cspModeFromEnv(process.env),
		dev: process.env.NODE_ENV === "development",
		desktop: process.env.PUBLIC_DESKTOP === "1",
		nonce: null,
		originTrials: siteSettings().originTrialTokens,
	};
	if (wantsNonce(request.nextUrl.pathname, options)) options.nonce = newCspNonce();
	try {
		setNonceRequestHeaders(request.headers, options.nonce ?? null);
	} catch (err) {
		// Headers a runtime will not let us change: no nonce, rather than no
		// page (the policy falls back to 'self' 'unsafe-inline' scripts).
		console.warn("[csp] request headers are read-only; page served without a nonce", err);
		options.nonce = null;
	}
	return options;
}

async function route(request: AppRequest) {
	const { pathname, searchParams } = request.nextUrl;

	// The desktop app's bundled copy: one page (the guest editor) on a loopback
	// address, with no API behind it. Nothing below applies to it.
	if (process.env.PUBLIC_DESKTOP === "1") {
		const verdict = desktopRequestVerdict({
			host: request.headers.get("host"),
			pathname,
			port: process.env.PORT,
		});
		if (verdict === "forbidden") return new AppResponse("Forbidden", { status: 403 });
		if (verdict === "not-found") return new AppResponse("Not found", { status: 404 });
		if (verdict === "guest") return AppResponse.redirect(new URL("/guest", request.url));
		return AppResponse.next();
	}

	const host = getHost(request);

	// Another domain pointed at this site forwards its pages to the site's own
	// address (/admin → Site, lib/site/forward-hosts.ts). What stays on each host
	// (callbacks, worker pages, embeds) is listed there.
	const forward = siteForwardUrl({
		host,
		pathname,
		search: request.nextUrl.search,
		method: request.method,
		fetchDest: request.headers.get("sec-fetch-dest"),
	});
	if (forward) return AppResponse.redirect(forward, 307);

	// The link in an email the database sends itself leads to the "Site URL" of the database's own settings
	// when this site names no address (lib/auth/app.ts emailCallbackUrl). That is the front page, with a
	// one-time code, or with the reason there is none.
	if (pathname === "/" && (AUTH_CODE.test(searchParams.get("code") ?? "") || searchParams.has("error_code"))) {
		const dest = new URL("/api/auth/callback", request.url);
		dest.search = request.nextUrl.search;
		return AppResponse.redirect(dest, 307);
	}

	// The site's front door is the guest editor: the live editor with
	// nobody signed in. With guest mode off it is the sign-up card.
	if (
		isActionEditorSurface(host, searchParams.get("site")) &&
		pathname === "/"
	) {
		const dest = new URL(frontDoorPath(), request.url);
		dest.search = request.nextUrl.search;
		// The request's headers go on with it: the page's nonce (pageSecurity above).
		return AppResponse.rewrite(dest, { request });
	}

	// The app's pages. The route is /workspace/…; the address people see is
	// /app/… (lib/experience/app.ts).
	// An old address that carried an install id (a bookmark, an old link), or
	// the route's own /workspace/… address, moves to its /app form. Only for
	// reads: a form post to the route address is served.
	if (request.method === "GET" || request.method === "HEAD") {
		const appPath = appPathFromRoutePath(pathname);
		if (appPath) {
			const dest = new URL(appPath, request.url);
			dest.search = request.nextUrl.search;
			return AppResponse.redirect(dest, 307);
		}
	}
	const routePath = routePathFromAppPath(pathname);
	if (routePath) {
		const dest = new URL(routePath, request.url);
		dest.search = request.nextUrl.search;
		// The session refresh writes its cookies on its own response; carry
		// them onto the rewrite so a page load still renews the session.
		const session = await updateSession(request);
		// The page asked for, so the app layout can send a signed-out visitor
		// to sign in and back here (app/(workspace)/workspace/layout.tsx).
		// Always set here, so a client cannot supply its own.
		const headers = new Headers(request.headers);
		headers.set(APP_PATH_HEADER, `${pathname}${request.nextUrl.search}`);
		const response = AppResponse.rewrite(dest, { request: { headers } });
		for (const cookie of session.cookies.getAll()) response.cookies.set(cookie);
		return response;
	}

	return updateSession(request);
}
