/**
 * Cross-site request forgery guard for the app's API. proxy.ts runs it
 * (through `updateSession` in lib/supabase/middleware.ts), and src/server.ts
 * runs proxy.ts for every request before a route answers.
 *
 * The session cookie (`ae_session`) is `SameSite=None; Secure` on purpose:
 * the HighLevel pages run inside HighLevel's frame. So a browser attaches it
 * to a request any other website makes, a form post or a no-cors fetch
 * included, and the cookie alone cannot tell our pages from someone else's.
 * The browser's own Sec-Fetch-Site (or, from older browsers, Origin) can.
 *
 * Nothing here imports anything with side effects, so it can be unit tested
 * (test/cross-site-guard.test.ts) and loaded by the proxy on any runtime.
 */

import { FIRST_PARTY_SESSION_COOKIE } from "@/lib/site/account-pages";

/** The session cookie the API trusts (the same name as `SESSION_COOKIE` in lib/ghl/sso.ts). */
export const GUARDED_SESSION_COOKIE = FIRST_PARTY_SESSION_COOKIE;

/** What the guard reads of a request. An AppRequest (src/web/http.ts) fits. */
export type GuardedRequest = {
	method: string;
	headers: { get(name: string): string | null };
	nextUrl: { pathname: string; host: string };
	cookies: { get(name: string): { value: string } | undefined };
};

/**
 * /api/ghl writes HighLevel's servers make (no browser, no session cookie):
 * the install webhook, which checks HighLevel's signature, and the external
 * auth token exchange, which checks the client secret. Listed with the
 * neutral public addresses src/site-rules.ts sends to them.
 */
export const GHL_SERVER_TO_SERVER: ReadonlySet<string> = new Set([
	"/api/ghl/webhooks",
	"/api/ghl/external-auth/token",
	"/api/ghl/external-auth/refresh",
	"/api/ext-hooks",
	"/api/ext-auth/token",
	"/api/ext-auth/refresh",
]);

/**
 * GET routes that change something for the signed-in person. A page on
 * another site can load these with an <img> or a link, and the browser sends
 * the session cookie along, so they are guarded like writes.
 */
export const STATE_CHANGING_GETS: ReadonlySet<string> = new Set([
	"/api/auth/logout",
	// `?regenerate=1` replaces a template group's ingest token.
	"/api/pipeline-merge-ingest",
	// The editor page's job poll claims and leases the person's jobs.
	"/api/mcp/jobs",
]);

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Whether a request was sent by a page on another site. Browsers send
 * Sec-Fetch-Site (`same-origin`, `same-site` and `none` — typed, bookmarked or
 * opened by the browser itself — are ours); older ones only Origin, compared
 * with the host asked. `Origin: null` is a sandboxed frame, a file or a
 * redirect chain through another site: cross-site. Neither header (a server,
 * curl, a worker machine) is not a browser and gets no cookie from anyone's
 * browser.
 */
export function isCrossSiteRequest(request: Pick<GuardedRequest, "headers" | "nextUrl">): boolean {
	const site = request.headers.get("sec-fetch-site");
	const origin = request.headers.get("origin");
	if (site === "cross-site") return true;
	// `same-site` only says the two hosts share a registrable domain. On a
	// shared domain that is not a public suffix (an install on
	// `<name>.vibepreview.app` beside everyone else's) a stranger's site is
	// "same-site" too, so it must also be our own host, with or without `www.`.
	if (site === "same-site") return !origin || !sameHostOrWww(origin, request.nextUrl.host);
	if (site) return false;
	if (!origin || origin === "null") return origin === "null";
	return !sameHostOrWww(origin, request.nextUrl.host);
}

function sameHostOrWww(origin: string, host: string): boolean {
	const bare = (h: string) => h.toLowerCase().replace(/^www\./, "");
	try {
		return bare(new URL(origin).host) === bare(host);
	} catch {
		return false;
	}
}

/** `//api//x/` → `/api/x`: the form routing matches, so a doubled or trailing slash cannot step around a rule. */
function normalPath(pathname: string): string {
	const collapsed = pathname.replace(/\/{2,}/g, "/");
	return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

export type CrossSiteVerdict = { refuse: false } | { refuse: true; reason: "ghl-cross-site-write" | "cross-site-with-session" };

/**
 * The guard's decision. A request is refused when all of these hold:
 *  - it is under /api/,
 *  - it is a write (not GET/HEAD/OPTIONS), or one of STATE_CHANGING_GETS,
 *  - a page on another site sent it (isCrossSiteRequest),
 *  - it carries the session cookie, i.e. ambient credentials could sign it in.
 * Without the cookie nothing can be forged against a visitor, so webhooks,
 * API-key, OAuth and MCP bearer clients, worker machines and the desktop app
 * pass. HighLevel's server-to-server writes always pass.
 *
 * /api/ghl/* keeps its stricter rule from before: a cross-site write there is
 * refused with or without the cookie (only our own pages call those routes).
 */
export function crossSiteVerdict(request: GuardedRequest): CrossSiteVerdict {
	const path = normalPath(request.nextUrl.pathname);
	if (!path.startsWith("/api/")) return { refuse: false };
	if (GHL_SERVER_TO_SERVER.has(path)) return { refuse: false };

	const method = request.method.toUpperCase();
	const write = !SAFE_METHODS.has(method);
	const guardedGet = (method === "GET" || method === "HEAD") && STATE_CHANGING_GETS.has(path);
	if (!write && !guardedGet) return { refuse: false };
	if (!isCrossSiteRequest(request)) return { refuse: false };

	if (write && path.startsWith("/api/ghl/")) return { refuse: true, reason: "ghl-cross-site-write" };
	if (request.cookies.get(GUARDED_SESSION_COOKIE)?.value) {
		return { refuse: true, reason: "cross-site-with-session" };
	}
	return { refuse: false };
}

/** The body of the 403 a refused request gets. */
export const CROSS_SITE_REFUSAL = { error: "Cross-site requests are not accepted here." } as const;
