import type { AppRequest } from "@/src/web/http";
import { linkSessionSetCookie } from "@/lib/auth/link-session";
import { SESSION_COOKIE } from "@/lib/ghl/sso";
import { verifyRecorderToken } from "@/lib/recorder/auth";

/**
 * GET /recorder/authorize?token=...&modes=...
 *
 * Entry point for the standalone recorder when the editor opens it as a
 * top-level tab (an iOS WKWebView escapes window.open into Safari, where the
 * iframe-partitioned ae_session cookie is unavailable). The editor mints a short-lived recorder token (see
 * lib/recorder/auth.ts) and links here; we verify it and, only on success, set
 * a first-party ae_session cookie for the token's user that lasts no longer
 * than the token and is marked like a box's (lib/auth/link-session.ts), then
 * redirect into /recorder so its uploads authenticate as the logged-in user.
 *
 * The cookie is HttpOnly + signed (can't be forged), and this route refuses to
 * set it without a valid recorder token. Inert unless a signing secret is set.
 */
export async function GET(request: AppRequest) {
	const params = request.nextUrl.searchParams;
	const claims = verifyRecorderToken(params.get("token"));
	if (!claims) {
		return Response.json({ error: "invalid_recorder_token" }, { status: 401 });
	}

	const target = new URL("/recorder", request.nextUrl.origin);
	const modes = params.get("modes");
	if (modes) target.searchParams.set("modes", modes);
	// Forward the project/folder binding so the recorder can persist the
	// recording into the editor's current project (appears in the Assets panel).
	if (claims.projectId) target.searchParams.set("projectId", claims.projectId);
	if (claims.folderId) target.searchParams.set("folderId", claims.folderId);
	// A voice-clone link is mic-only with a minimum take; the flag comes from the
	// signed claims so the page can't be talked out of it by editing the URL.
	if (claims.voiceClone) {
		target.searchParams.set("purpose", "voice-clone");
		target.searchParams.set("modes", "mic");
	}
	// Carry the (still-valid) token forward so the recorder can authenticate its
	// uploads via header even if Safari drops the first-party cookie we just set.
	const token = params.get("token");
	if (token) target.searchParams.set("rt", token);

	const headers = new Headers({ Location: target.toString(), "Cache-Control": "no-store" });
	const cookie = linkSessionSetCookie({
		userId: claims.userId,
		linkExpiresAt: claims.exp,
		currentCookie: request.cookies.get(SESSION_COOKIE)?.value,
	});
	if (cookie) headers.set("Set-Cookie", cookie);
	return new Response(null, { status: 302, headers });
}
