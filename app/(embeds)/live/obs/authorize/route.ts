import type { AppRequest } from "@/src/web/http";
import { linkSessionSetCookie } from "@/lib/auth/link-session";
import { SESSION_COOKIE } from "@/lib/ghl/sso";
import { verifyObsPlayerToken } from "@/lib/livestream/obs-player-auth";

export async function GET(request: AppRequest) {
	const token = request.nextUrl.searchParams.get("token");
	const claims = verifyObsPlayerToken(token);
	if (!claims || !token) {
		return Response.json({ error: "invalid_obs_player_token" }, { status: 401 });
	}
	const target = new URL("/live/obs/player", request.nextUrl.origin);
	target.searchParams.set("ot", token);
	const headers = new Headers({ Location: target.toString(), "Cache-Control": "no-store" });
	const cookie = linkSessionSetCookie({
		userId: claims.userId,
		linkExpiresAt: claims.exp,
		currentCookie: request.cookies.get(SESSION_COOKIE)?.value,
	});
	if (cookie) headers.set("Set-Cookie", cookie);
	return new Response(null, { status: 302, headers });
}
