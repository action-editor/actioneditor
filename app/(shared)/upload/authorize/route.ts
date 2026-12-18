import type { AppRequest } from "@/src/web/http";
import { verifyUploadToken } from "@/lib/upload/auth";

/**
 * GET /upload/authorize?token=...
 *
 * Entry point for a hosted upload link. The person opening it is not signed in
 * to the app (that's the point — an MCP client hands them a URL), so we verify
 * the signed token and only then redirect into /upload, forwarding the token as
 * `ut=`. Every call the upload page makes (reserve, part-target, complete) is
 * authorized by that token and the session the link is bound to.
 *
 * No session cookie is set. This route used to set a signed `ae_session`
 * cookie for the token's user, valid for 30 days and trusted by the rest of
 * the app, so anyone who opened a forwarded link was signed in as its owner,
 * including a browser the upload binding refuses. The upload page never needed
 * it.
 */
export async function GET(request: AppRequest) {
	const token = request.nextUrl.searchParams.get("token");
	const claims = verifyUploadToken(token);
	if (!claims || !token) {
		return Response.json({ error: "invalid_upload_token" }, { status: 401 });
	}

	const target = new URL("/upload", request.nextUrl.origin);
	target.searchParams.set("ut", token);

	return new Response(null, {
		status: 302,
		headers: {
			Location: target.toString(),
			"Cache-Control": "no-store",
		},
	});
}
