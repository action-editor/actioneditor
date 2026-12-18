import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { isLinked, LINK_COOKIE, learnSourceOn, remoteUnlockUrl, startLink } from "@/lib/learn/link";
import { learnPopupPage } from "@/lib/learn/page";
import { unlockProductParam } from "@/lib/learn/types";
import { requestOrigin } from "@/lib/oauth/metadata";

/**
 * GET /api/ae/link/start[?product=access_<id>] — opened in a popup. Sends the
 * member to Action Editor to sign in and allow this site to read their
 * training and community (scope `learn`, PKCE). With `product`, the popup goes
 * on to pay for that Action Editor product once linked. Someone not signed in
 * here signs in first, in the popup.
 */
export async function GET(request: AppRequest) {
	const origin = requestOrigin(request);
	if (!learnSourceOn(origin)) return learnPopupPage("Not available", "This site does not show Action Editor's training.", { status: 404 });
	const product = unlockProductParam(request.nextUrl.searchParams.get("product"));
	const session = await getSessionUserForRequest(request).catch(() => null);
	if (!session?.ok) {
		const here = `/api/ae/link/start${product ? `?product=${encodeURIComponent(product)}` : ""}`;
		return Response.redirect(`${origin}/login?next=${encodeURIComponent(here)}`, 302);
	}
	if (await isLinked(session.internalUserId)) {
		if (product) return Response.redirect(remoteUnlockUrl(product), 302);
		return learnPopupPage("Already linked", "Your Action Editor account is already linked to this site.", { close: true });
	}
	try {
		const { url, cookie } = await startLink(session.internalUserId, origin, product);
		return new Response(null, {
			status: 302,
			headers: {
				Location: url,
				"Cache-Control": "no-store",
				"Set-Cookie": `${LINK_COOKIE}=${cookie}; Path=/api/ae/link; Max-Age=900; HttpOnly; Secure; SameSite=Lax`,
			},
		});
	} catch (e) {
		console.error("[learn] start", e);
		return learnPopupPage("Action Editor could not be reached", "Try again in a minute.", { status: 502 });
	}
}
