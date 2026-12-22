/** GET /api/fredirect/connect?next=/path: sends the signed-in person to fRedirect's Connect page. */
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { safeNextPath } from "@/lib/site/account-pages";
import { fredirectConnectUrl } from "../connection";
import { signFredirectState } from "../state";

export async function GET(request: AppRequest) {
	const next = safeNextPath(request.nextUrl.searchParams.get("next"), "/app/settings");
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	if (!userId) {
		const login = new URL("/login", request.url);
		login.searchParams.set("next", `${request.nextUrl.pathname}${request.nextUrl.search}`);
		return Response.redirect(login);
	}
	const appOrigin = request.nextUrl.origin;
	let state: string;
	try {
		state = signFredirectState({ userId, next, origin: appOrigin });
	} catch {
		return back(request, next, "failed");
	}
	const url = fredirectConnectUrl({ appOrigin, state });
	if (!url) return back(request, next, "unavailable");
	return Response.redirect(url);
}

function back(request: AppRequest, next: string, flag: string): Response {
	const url = new URL(next, request.url);
	url.searchParams.set("fredirect", flag);
	return Response.redirect(url);
}
