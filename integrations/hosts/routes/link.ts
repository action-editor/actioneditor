import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { unlinkByUser } from "../link";
import { fromOwnOrigin, jsonNoFrame, supabaseLinkDeps } from "../link-http";

/**
 * DELETE /api/hosts/link — the signed-in account removes one of its links.
 * Auth: first-party session cookie; Origin must be ours.
 * Body (JSON) { connectionId, hostUserId } or ?connectionId=…&hostUserId=….
 * 200 { connectionId, hostUserId, unlinked: true }; 400 invalid_request; 401 unauthorized;
 * 403 forbidden_origin; 404 not_found (no such link on this account).
 * The next launch from that site with tier "own" falls back to free.
 */
export async function DELETE(request: AppRequest): Promise<Response> {
	if (!fromOwnOrigin(request)) return jsonNoFrame({ error: "forbidden_origin" }, 403);
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	if (!userId) return jsonNoFrame({ error: "unauthorized" }, 401);
	const q = request.nextUrl.searchParams;
	let connectionId: unknown = q.get("connectionId");
	let hostUserId: unknown = q.get("hostUserId");
	if (!connectionId || !hostUserId) {
		const body = (await request.json().catch(() => null)) as { connectionId?: unknown; hostUserId?: unknown } | null;
		connectionId = body?.connectionId;
		hostUserId = body?.hostUserId;
	}
	try {
		const result = await unlinkByUser(supabaseLinkDeps(), { userId, connectionId, hostUserId });
		if (!result.ok) return jsonNoFrame({ error: result.error, message: result.message }, result.status);
		return jsonNoFrame({ ...result.value, unlinked: true });
	} catch (err) {
		console.error("[hosts/link] unlink failed:", err instanceof Error ? err.message : "unknown");
		return jsonNoFrame({ error: "server_error" }, 500);
	}
}
