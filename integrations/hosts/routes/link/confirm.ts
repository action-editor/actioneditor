import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, verifyState, SESSION_COOKIE } from "@/lib/ghl/sso";
import { requestOrigin } from "@/lib/oauth/metadata";
import { confirmLink } from "../../link";
import {
	clearLinkCookieHeaders,
	fromOwnOrigin,
	htmlPage,
	isHttps,
	LINK_COOKIE,
	supabaseLinkDeps,
	withCookies,
} from "../../link-http";

/**
 * POST /api/hosts/link/confirm — step d of own-account linking (integrations/hosts/link.ts),
 * the form on /host/link.
 * Cookies: the first-party session, and ae_host_link (the bound ticket, set by
 *   /api/hosts/link/start in this browser; never read from the form).
 * Form fields: ticket (confirm ticket, signed for the signed-in account and this
 *   browser's bound ticket), decision ("approve" | anything else = cancel),
 *   site (the site's host typed by the person; required to approve).
 * Origin must be ours.
 * Answers an HTML page (no-store, X-Frame-Options DENY, frame-ancestors 'none'):
 *   200 linked / cancelled (both clear ae_host_link); 400 invalid_ticket (also
 *   when the cookie is missing: another browser) | site_not_typed (cookie kept,
 *   with a link back to /host/link); 401 not signed in;
 *   403 forbidden_origin | wrong_account | site_unverified (the site never proved it
 *   holds its key at its address, so no account can be linked to it) | linking_disabled
 *   | owner_account_needs_manage;
 *   404 unknown_site; 409 already_used | link_changed; 410 site_revoked; 500.
 *   site_unverified and wrong_site_url (a token whose `url` is not the site's connected
 *   address; refused at /api/hosts/link/start) also clear ae_host_link.
 */
export async function POST(request: AppRequest): Promise<Response> {
	if (!fromOwnOrigin(request)) {
		return htmlPage(403, "Could not link", "This request did not come from the Action Editor link page.");
	}
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	if (!userId) {
		return htmlPage(401, "Could not link", "You are not signed in. Press the button on your site again.");
	}
	const form = new URLSearchParams(await request.text().catch(() => ""));
	const secure = isHttps(request);

	let outcome: Awaited<ReturnType<typeof confirmLink>>;
	try {
		outcome = await confirmLink(supabaseLinkDeps(), {
			linkCookie: request.cookies.get(LINK_COOKIE)?.value ?? null,
			confirmTicket: form.get("ticket"),
			userId,
			decision: form.get("decision"),
			typedSite: form.get("site"),
			nowMs: Date.now(),
			verify: verifyState,
		});
	} catch (err) {
		console.error("[hosts/link/confirm] failed:", err instanceof Error ? err.message : "unknown");
		return htmlPage(500, "Could not link", "Something went wrong. Try again later.");
	}
	if (!outcome.ok) {
		if (outcome.error === "site_not_typed") {
			return htmlPage(outcome.status, "Not linked yet", outcome.message, {
				href: `${requestOrigin(request)}/host/link`,
				label: "Back to the link page",
			});
		}
		const res = htmlPage(outcome.status, "Could not link", outcome.message);
		// A request that cannot go on any more is dropped from this browser.
		return ["already_used", "link_changed", "site_revoked", "linking_disabled", "unknown_site", "site_unverified", "wrong_site_url"].includes(outcome.error)
			? withCookies(res, clearLinkCookieHeaders(secure))
			: res;
	}

	const { status, site, hostUser } = outcome.value;
	const back = { href: site.url, label: `Back to ${site.name ?? site.url}` };
	if (status === "cancelled") {
		return withCookies(
			htmlPage(200, "Not linked", "Nothing was changed. You can close this window.", back),
			clearLinkCookieHeaders(secure),
		);
	}
	return withCookies(
		htmlPage(
			200,
			"Linked",
			`User ${hostUser.name ?? `#${hostUser.id}`} now uses this Action Editor account on ${site.url}. Close this window and open the editor from your site again. You can unlink it any time from your account's linked sites.`,
			back,
		),
		clearLinkCookieHeaders(secure),
	);
}
