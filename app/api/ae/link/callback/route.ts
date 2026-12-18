import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { finishLink, LINK_COOKIE, remoteUnlockUrl } from "@/lib/learn/link";
import { learnPopupPage } from "@/lib/learn/page";

const CLEAR = `${LINK_COOKIE}=; Path=/api/ae/link; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

/**
 * GET /api/ae/link/callback?code&state&iss — Action Editor's answer. Keeps the
 * member's tokens, then either goes on to pay for the product the popup was
 * opened for, or says it is linked and closes.
 */
export async function GET(request: AppRequest) {
	const session = await getSessionUserForRequest(request).catch(() => null);
	if (!session?.ok) return learnPopupPage("Signed out", "Sign in to this site again, then link your account.", { status: 401 });
	let result: Awaited<ReturnType<typeof finishLink>>;
	try {
		result = await finishLink(session.internalUserId, request.cookies.get(LINK_COOKIE)?.value, request.nextUrl.searchParams);
	} catch (e) {
		console.error("[learn] callback", e);
		result = { ok: false, message: "Action Editor could not be reached. Try again in a minute." };
	}
	const page = result.ok
		? result.product
			? new Response(null, { status: 302, headers: { Location: remoteUnlockUrl(result.product) } })
			: learnPopupPage("Linked", "Your Action Editor account is linked. Its training and community open here now.", { close: true })
		: learnPopupPage("Not linked", result.message, { status: 400 });
	const headers = new Headers(page.headers);
	headers.append("Set-Cookie", CLEAR);
	headers.set("Cache-Control", "no-store");
	return new Response(page.body, { status: page.status, headers });
}
