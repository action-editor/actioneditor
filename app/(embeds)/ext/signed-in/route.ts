import type { AppRequest } from "@/src/web/http";
import { sessionExpToKeep, signActiveUserGrant } from "@/lib/ghl/active-user";
import { readSessionCookiePayload, SESSION_COOKIE } from "@/lib/ghl/sso";
import { standaloneCss } from "@/lib/theme/standalone-page";

/**
 * GET /ext/signed-in
 *
 * Where the app's own login lands when it was opened as a popup from the
 * HighLevel settings page (`handleSignIn`). The login set the `ae_session`
 * cookie on this window; the settings iframe cannot see that cookie
 * (HighLevel partitions it), so this page hands the user id back through an
 * "account-link-result" message, and the iframe plants its own partitioned
 * cookie via /api/ghl/set-active-user.
 *
 * The message carries a short-lived grant signed for that account
 * (lib/ghl/active-user.ts), which is what set-active-user accepts: the id alone
 * is not proof of anything. The grant is as good as a sign-in for ten minutes, so
 * it is posted only to a window of this same site (the settings frame that opened
 * the popup), never to whatever page happened to open this address.
 */
export async function GET(request: AppRequest) {
	const cookieValue = request.cookies.get(SESSION_COOKIE)?.value;
	const session = readSessionCookiePayload(cookieValue);
	const userId = session?.userId ?? null;
	// A link's short session or a box's keeps its end through the grant (lib/ghl/active-user.ts).
	const grant = session
		? signActiveUserGrant(session.userId, { fromBox: session.from === "box", sessionExp: sessionExpToKeep(session) })
		: null;
	const result = userId
		? { type: "account-link-result", success: true, userId, grant }
		: { type: "account-link-result", error: "not_signed_in" };
	const text = userId
		? "Signed in. This window will close..."
		: "Sign-in did not complete. Close this window and try again.";
	const html = `<!DOCTYPE html>
<html><head><title>Action Editor</title>
<style>${standaloneCss("light")}</style>
</head>
<body class="center">
<p>${text}</p>
<script>
if (window.opener) {
  window.opener.postMessage(${JSON.stringify(result).replace(/</g, "\\u003c")}, window.location.origin);
  setTimeout(() => window.close(), 1000);
} else {
  document.querySelector("p").textContent += " You can close this tab.";
}
</script>
</body></html>`;
	return new Response(html, {
		headers: { "Content-Type": "text/html", "Cache-Control": "no-store" },
	});
}
