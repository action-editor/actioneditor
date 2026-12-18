import { getUserForBearer, hasScope } from "@/lib/oauth/bearer";
import { listSiteLinks, unlinkBySiteOwner } from "../../link";
import { supabaseLinkDeps } from "../../link-http";

/**
 * The site owner's view of own-account links on one site, authorised as
 * /api/hosts/connections is: `Authorization: Bearer ae_at_…` with scope
 * `host:connect`, and the token's account must own the site.
 *
 * GET /api/hosts/connections/links?connectionId=…
 *   200 { connectionId, links: [{ hostUserId, hostUserName, role, linkedAt, lastSeen }] }
 *   The linked Action Editor account itself is not disclosed.
 * DELETE /api/hosts/connections/links  JSON { connectionId, hostUserId } (or the same as query)
 *   200 { connectionId, hostUserId, unlinked: true }
 * Both: 400 invalid_request, 401 unauthorized, 403 insufficient_scope,
 *   404 not_found (unknown site, another account's site, or no link).
 */
export async function GET(request: Request): Promise<Response> {
	const user = await getUserForBearer(request);
	const denied = authError(user);
	if (denied || !user) return denied as Response;
	try {
		const result = await listSiteLinks(supabaseLinkDeps(), {
			ownerUserId: user.userId,
			connectionId: new URL(request.url).searchParams.get("connectionId"),
		});
		if (!result.ok) return json({ error: result.error, message: result.message }, result.status);
		return json(result.value);
	} catch (err) {
		console.error("[hosts/connections/links] list failed:", err instanceof Error ? err.message : "unknown");
		return json({ error: "server_error" }, 500);
	}
}

export async function DELETE(request: Request): Promise<Response> {
	const user = await getUserForBearer(request);
	const denied = authError(user);
	if (denied || !user) return denied as Response;
	const q = new URL(request.url).searchParams;
	let connectionId: unknown = q.get("connectionId");
	let hostUserId: unknown = q.get("hostUserId");
	if (!connectionId || !hostUserId) {
		const body = (await request.json().catch(() => null)) as { connectionId?: unknown; hostUserId?: unknown } | null;
		connectionId = body?.connectionId;
		hostUserId = body?.hostUserId;
	}
	try {
		const result = await unlinkBySiteOwner(supabaseLinkDeps(), { ownerUserId: user.userId, connectionId, hostUserId });
		if (!result.ok) return json({ error: result.error, message: result.message }, result.status);
		return json({ ...result.value, unlinked: true });
	} catch (err) {
		console.error("[hosts/connections/links] unlink failed:", err instanceof Error ? err.message : "unknown");
		return json({ error: "server_error" }, 500);
	}
}

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function authError(user: Awaited<ReturnType<typeof getUserForBearer>>): Response | null {
	if (!user) {
		return Response.json(
			{ error: "unauthorized" },
			{ status: 401, headers: { "WWW-Authenticate": 'Bearer realm="action-editor"' } },
		);
	}
	if (!hasScope(user, "host:connect")) {
		return Response.json(
			{ error: "insufficient_scope", message: "The token needs the host:connect scope." },
			{
				status: 403,
				headers: {
					"WWW-Authenticate": 'Bearer realm="action-editor", error="insufficient_scope", scope="host:connect"',
				},
			},
		);
	}
	return null;
}
