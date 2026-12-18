/**
 * HTTP pieces shared by the own-account link routes (app/api/hosts/link*):
 * headers that keep the answers out of frames and referrers, the same-origin
 * check for cookie-authenticated writes, the result page for form posts, and
 * the stores wired to Supabase.
 */

import { requestOrigin } from "@/lib/oauth/metadata";
import type { LinkDeps } from "./link";
import { createSupabaseHostLinkStore } from "./link-store";
import { createSupabaseHostStore } from "./supabase-store";
import { standaloneCss } from "@/lib/theme/standalone-page";

export const NO_FRAME_HEADERS: Record<string, string> = {
	"Cache-Control": "no-store",
	"X-Frame-Options": "DENY",
	"Content-Security-Policy": "frame-ancestors 'none'",
	"Referrer-Policy": "no-referrer",
};

export function supabaseLinkDeps(): LinkDeps {
	return { sites: createSupabaseHostStore(), links: createSupabaseHostLinkStore() };
}

/**
 * Whether a cookie-authenticated write came from our own pages. Browsers send
 * Origin on every POST/DELETE; when it is missing, Sec-Fetch-Site must say
 * same-origin. A request with neither is refused.
 */
export function fromOwnOrigin(request: { url: string; headers: Headers }): boolean {
	const origin = request.headers.get("origin");
	if (origin) return origin === requestOrigin(request);
	return request.headers.get("sec-fetch-site") === "same-origin";
}

export function jsonNoFrame(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: NO_FRAME_HEADERS });
}

function escapeHtml(str: string): string {
	return str
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** A small result page for a form post (never framed). `back` must be an http(s) URL we trust. */
export function htmlPage(status: number, title: string, message: string, back?: { href: string; label: string }): Response {
	let link = "";
	if (back && /^https?:\/\//.test(back.href)) {
		link = `<p><a href="${escapeHtml(back.href)}" rel="noreferrer">${escapeHtml(back.label)}</a></p>`;
	}
	const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><style>${standaloneCss("light")}</style></head>
<body>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
${link}
</body></html>`;
	return new Response(html, { status, headers: { ...NO_FRAME_HEADERS, "Content-Type": "text/html; charset=utf-8" } });
}

/**
 * The cookie that holds a link request's bound ticket (integrations/hosts/link.ts).
 * Set twice, once per path that reads it, so it is sent nowhere else:
 * the confirm page and the confirm route. HttpOnly, SameSite=Lax (sent on the
 * 303's top-level GET and the login round trip, not on cross-site posts),
 * Secure on https (left off on http://localhost, where Safari refuses it).
 */
export const LINK_COOKIE = "ae_host_link";
export const LINK_COOKIE_PATHS = ["/host/link", "/api/hosts/link/confirm"] as const;

/** Set-Cookie values for the bound ticket; `maxAgeSec` 0 clears it. */
export function linkCookieHeaders(value: string, maxAgeSec: number, secure: boolean): string[] {
	const v = /^[A-Za-z0-9._-]*$/.test(value) ? value : "";
	return LINK_COOKIE_PATHS.map(
		(path) =>
			`${LINK_COOKIE}=${v}; Path=${path}; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`,
	);
}

export const clearLinkCookieHeaders = (secure: boolean) => linkCookieHeaders("", 0, secure);

export function isHttps(request: { url: string; headers: Headers }): boolean {
	return requestOrigin(request).startsWith("https:");
}

/** Append Set-Cookie headers to a response we built (its headers are mutable). */
export function withCookies(response: Response, setCookies: readonly string[]): Response {
	for (const c of setCookies) response.headers.append("Set-Cookie", c);
	return response;
}

/**
 * Whether a form post is a top-level navigation, the only kind whose cookie is
 * first-party. Browsers without Fetch Metadata send neither header: allowed.
 */
export function isTopLevelNavigation(headers: Headers): boolean {
	const dest = headers.get("sec-fetch-dest");
	const mode = headers.get("sec-fetch-mode");
	return (dest === null || dest === "document") && (mode === null || mode === "navigate");
}

export function redirectNoFrame(location: string): Response {
	return new Response(null, { status: 303, headers: { ...NO_FRAME_HEADERS, Location: location } });
}
