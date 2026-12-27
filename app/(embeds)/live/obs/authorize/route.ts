import type { AppRequest } from "@/src/web/http";
import { verifyObsPlayerToken } from "@/lib/livestream/obs-player-auth";

/**
 * GET /live/obs/authorize?token=...
 *
 * What an OBS browser-source link opens: the signed token (lib/livestream/obs-player-auth.ts)
 * is checked and the player opens with it. Nobody is signed in by it: no cookie is set. The
 * player's own routes read the token (lib/livestream/obs-ctx.ts), so whoever holds a link can
 * play that playlist, skip in it and read a template of the account by its id, which is how the
 * player loads the ones it plays. Nothing else in the account answers them.
 */
export async function GET(request: AppRequest) {
	const token = request.nextUrl.searchParams.get("token");
	const claims = verifyObsPlayerToken(token);
	if (!claims || !token) {
		return Response.json({ error: "invalid_obs_player_token" }, { status: 401 });
	}
	const target = new URL("/live/obs/player", request.nextUrl.origin);
	target.searchParams.set("ot", token);
	return new Response(null, {
		status: 302,
		headers: { Location: target.toString(), "Cache-Control": "no-store" },
	});
}
