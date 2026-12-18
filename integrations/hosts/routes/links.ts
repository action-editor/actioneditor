import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { listMyLinks } from "../link";
import { jsonNoFrame, supabaseLinkDeps } from "../link-http";

/**
 * GET /api/hosts/links — the host users linked to the signed-in account.
 * Auth: first-party session cookie.
 * 200 { links: [{ connectionId, hostAppId, externalId, siteName, siteRevoked, ownAllowed, hostUserId,
 *        hostUserName, role, linkedAt (epoch ms | null), lastSeen (epoch ms) }] }
 * 401 unauthorized.
 */
export async function GET(request: AppRequest): Promise<Response> {
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	if (!userId) return jsonNoFrame({ error: "unauthorized" }, 401);
	try {
		return jsonNoFrame({ links: await listMyLinks(supabaseLinkDeps(), userId) });
	} catch (err) {
		console.error("[hosts/links] failed:", err instanceof Error ? err.message : "unknown");
		return jsonNoFrame({ error: "server_error" }, 500);
	}
}
