/** GET /api/fredirect/callback: fRedirect's Connect page returns here with a one-time code. */
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { safeNextPath } from "@/lib/site/account-pages";
import { getServiceSupabase } from "@/lib/supabase/service";
import { finishFredirectConnect } from "../connection";
import { readFredirectState } from "../state";

function back(request: AppRequest, next: string, flag: string): Response {
	const url = new URL(safeNextPath(next, "/app/settings"), request.url);
	url.searchParams.set("fredirect", flag);
	return Response.redirect(url);
}

export async function GET(request: AppRequest) {
	const state = readFredirectState(request.nextUrl.searchParams.get("state"));
	const next = safeNextPath(state?.next, "/app/settings");
	if (!state) return back(request, next, "failed");
	// The browser that started must still be signed in as the same account.
	if (readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value) !== state.userId) return back(request, next, "failed");
	if (request.nextUrl.searchParams.get("error")) return back(request, next, "denied");
	const code = request.nextUrl.searchParams.get("code")?.trim();
	if (!code) return back(request, next, "failed");
	try {
		const done = await finishFredirectConnect(getServiceSupabase(), { userId: state.userId, code, appOrigin: state.origin });
		if (!done.ok) {
			console.error("[fredirect] connect:", done.error);
			return back(request, next, "failed");
		}
	} catch (e) {
		console.error("[fredirect] connect:", e instanceof Error ? e.message : e);
		return back(request, next, "failed");
	}
	return back(request, next, "connected");
}
