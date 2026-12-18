import type { AppRequest } from "@/src/web/http";
import { signState, verifyState } from "@/lib/ghl/sso";
import { requestOrigin } from "@/lib/oauth/metadata";
import { exchangeLinkCode, startLink } from "../../link";
import {
	fromOwnOrigin,
	htmlPage,
	isHttps,
	isTopLevelNavigation,
	jsonNoFrame,
	linkCookieHeaders,
	redirectNoFrame,
	supabaseLinkDeps,
	withCookies,
} from "../../link-http";

/**
 * POST /api/hosts/link/start — step b of own-account linking (integrations/hosts/link.ts).
 * Nothing is linked here. Nothing that can confirm a link is ever put in a URL:
 * the request is bound to the browser by the ae_host_link cookie.
 *
 * 1. JSON (from the editor, our own origin; the editor may be framed on the site):
 *      request  { token }  — a site-signed link token (purpose "link")
 *      200      { code, codeExpiresAt, action, site: { id, url, name }, hostUser: { id, role, name } }
 *      `code` is single use and good for 60 s (codeExpiresAt, epoch ms);
 *      `action` is the absolute URL of this route. The editor then submits a
 *      form, method POST, action `action`, one field `code`, target a NEW
 *      top-level window (window.open("", name) on the click, then
 *      form.target = name; or target="_blank" from a fresh click) — never into
 *      a frame. That post is variant 3. No cookie is set by the JSON answer.
 *      Errors: { error, message } with 400 malformed | invalid_request | visitor_cannot_link,
 *      401 unknown_site | site_revoked | bad_signature | wrong_purpose | wrong_audience
 *      | expired | not_yet_valid | lifetime_too_long | bad_claims | bad_public_key | replayed
 *      | wrong_site_url (the token's `url` is not the address the site is connected with),
 *      403 site_unverified (the site never proved it holds its key at its address, so no
 *      account can be linked to it) | linking_disabled | forbidden_origin, 500 server_error.
 *
 * 2. Form from wp-admin (application/x-www-form-urlencoded, a TOP-LEVEL post,
 *    any origin — the token is the proof and nothing changes yet):
 *      token=…  → 303 Location <origin>/host/link (no query) + Set-Cookie ae_host_link
 *      (Path=/host/link and Path=/api/hosts/link/confirm, HttpOnly, SameSite=Lax,
 *      Secure on https, Max-Age 600).
 *
 * 3. Form from the editor's new window: code=…  → same 303 + cookie. Origin
 *    must be ours; a code works once (409 code_used) and within 60 s
 *    (400 invalid_code).
 *
 * Form errors are an HTML page with the status above (plus 403 forbidden_origin,
 * 400 not_top_level when Sec-Fetch-Dest/Mode say the post went into a frame or a fetch).
 * Every answer: no-store, X-Frame-Options DENY, frame-ancestors 'none', no referrer.
 */
export async function POST(request: AppRequest): Promise<Response> {
	const origin = requestOrigin(request);
	const isForm = (request.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded");
	if (isForm) return startFromForm(request, origin);

	// JSON is for our own editor only.
	const from = request.headers.get("origin");
	if (from && from !== origin) return jsonNoFrame({ error: "forbidden_origin" }, 403);
	const body = (await request.json().catch(() => null)) as { token?: unknown } | null;
	const token = body?.token;
	if (typeof token !== "string" || !token) {
		return jsonNoFrame({ error: "invalid_request", message: "token is required." }, 400);
	}
	let outcome: Awaited<ReturnType<typeof startLink>>;
	try {
		outcome = await startLink(supabaseLinkDeps(), {
			token,
			audiences: [origin],
			nowMs: Date.now(),
			sign: signState,
			handoff: "code",
		});
	} catch (err) {
		console.error("[hosts/link/start] failed:", err instanceof Error ? err.message : "unknown");
		return jsonNoFrame({ error: "server_error" }, 500);
	}
	if (!outcome.ok) return jsonNoFrame({ error: outcome.error, message: outcome.message }, outcome.status);
	const { handoff, site, hostUser } = outcome.value;
	if (handoff.kind !== "code") return jsonNoFrame({ error: "server_error" }, 500);
	return jsonNoFrame({
		code: handoff.code,
		codeExpiresAt: handoff.expiresAt,
		action: `${origin}/api/hosts/link/start`,
		site,
		hostUser,
	});
}

async function startFromForm(request: AppRequest, origin: string): Promise<Response> {
	const fail = (status: number, message: string) => htmlPage(status, "Could not link", message);
	if (!isTopLevelNavigation(request.headers)) {
		return fail(400, "Open this in its own window, not inside another page. Press the button on your site again.");
	}
	const form = new URLSearchParams(await request.text().catch(() => ""));
	const token = form.get("token");
	const code = form.get("code");
	const deps = supabaseLinkDeps();
	const nowMs = Date.now();

	let cookie: string;
	let expiresAt: number;
	try {
		if (code) {
			// The editor's handoff: only from our own pages.
			if (!fromOwnOrigin(request)) return fail(403, "This request did not come from the Action Editor editor.");
			const r = await exchangeLinkCode(deps, { code, nowMs, sign: signState, verify: verifyState });
			if (!r.ok) return fail(r.status, r.message);
			({ cookie, expiresAt } = r.value);
		} else if (token) {
			const r = await startLink(deps, { token, audiences: [origin], nowMs, sign: signState, handoff: "cookie" });
			if (!r.ok) return fail(r.status, r.message);
			if (r.value.handoff.kind !== "cookie") return fail(500, "Something went wrong. Try again later.");
			({ cookie, expiresAt } = r.value.handoff);
		} else {
			return fail(400, "The link request was incomplete. Press the button on your site again.");
		}
	} catch (err) {
		console.error("[hosts/link/start] failed:", err instanceof Error ? err.message : "unknown");
		return fail(500, "Something went wrong. Try again later.");
	}
	return withCookies(
		redirectNoFrame(`${origin}/host/link`),
		linkCookieHeaders(cookie, (expiresAt - nowMs) / 1000, isHttps(request)),
	);
}
