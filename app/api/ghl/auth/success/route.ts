import type { AppRequest } from "@/src/web/http";
import { escapeHtml } from "@/lib/posting/oauth-popup-page";
import { standaloneCss } from "@/lib/theme/standalone-page";

/**
 * A HighLevel location id as HighLevel writes them: letters and digits (20 today). Anything
 * else in the address is not shown at all.
 */
const LOCATION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The page is built from the address, and the proxy's content policy does not cover /api:
 * it sets its own. Nothing may run or load here but the inline stylesheet, and nobody may
 * frame it (it opens as the top-level page the OAuth callback redirects to).
 */
const HTML_HEADERS = {
	"Content-Type": "text/html; charset=utf-8",
	"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
	"Cache-Control": "no-store",
} as const;

/**
 * GET /api/ghl/auth/success
 *
 * Simple success page after GHL OAuth completes. `locationId` comes from the address, which
 * anyone can write: it is shown only when it has the shape of an id, and escaped even then.
 */
export async function GET(request: AppRequest) {
	const given = request.nextUrl.searchParams.get("locationId") ?? "";
	const locationId = LOCATION_ID.test(given) ? given : "";
	const pending = request.nextUrl.searchParams.get("pending") === "true";

	const html = pending
		? `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>App Installed</title>
<style>${standaloneCss("light")}</style></head>
<body class="center">
<h1 class="ok">Action Editor Installed</h1>
<p>The app has been installed on your GoHighLevel account.</p>
<p>To complete setup, open <strong>Action Editor</strong> from your HighLevel sidebar and sign in.</p>
<p>You can close this window.</p>
</body></html>`
		: `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>GHL Connected</title>
<style>${standaloneCss("light")}</style></head>
<body class="center">
<h1 class="ok">GoHighLevel Connected</h1>
<p>${locationId ? `Sub-account <code>${escapeHtml(locationId)}</code> has` : "Your sub-account has"} been connected successfully.</p>
<p>You can close this window and return to the app.</p>
</body></html>`;

	return new Response(html, { headers: HTML_HEADERS });
}
