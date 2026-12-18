import { getUserForBearer, hasScope } from "@/lib/oauth/bearer";
import { siteProofDeps } from "../proof";
import { connectHost, disconnectHost } from "../connections";
import { createSupabaseHostStore } from "../supabase-store";

/**
 * POST /api/hosts/connections — connect, re-key or update a "site_key" host
 * connection, such as a WordPress site (integrations/hosts/apps.ts).
 * Auth: `Authorization: Bearer ae_at_…`, an OAuth token with scope
 * `host:connect` (a personal API key is refused: site connections belong to
 * grants the account can see and revoke). The token says which account is
 * connecting and nothing about the site: what proves the site is the pull
 * proof or a rotation signature (rules in integrations/hosts/connections.ts, wire format
 * in integrations/hosts/proof.ts). This route may make ONE outbound GET to
 * the host app's proof URL (WordPress: `{site_url}/?rest_route=/action-editor/v1/proof`;
 * 5 s, no redirects, public addresses only).
 * Body (JSON): { host_app: "wordpress", site_url, public_key (base64 raw Ed25519, 32 bytes), name?,
 *   account_mode?: "site" | "site_plus_own" | "own",
 *   site_billing?: boolean (default false: the owner pays for nobody's cloud work),
 *   role_policy?: { [role]: { monthlyCredits?: number } },
 *   proof_nonce?: string (22–128 of [A-Za-z0-9_-]; enables the pull proof),
 *   rotation_signature?: base64url (re-key a verified site with its current key) }
 * 201 (new) / 200 (updated): { connectionId, hostAppId, externalId, name, accountMode, siteBilling, rolePolicy,
 *   ownerChanged, verified, proofError, rekeyed, linksCleared }
 * 400 invalid_*, 401 unauthorized, 403 insufficient_scope | oauth_required |
 *   invalid_rotation_signature, 409 proof_required | site_verified_elsewhere | conflict
 *
 * DELETE /api/hosts/connections?connectionId=… (or JSON { connectionId }) — disconnect; owner only.
 * 200 { connectionId, revoked: true }; 404 when not this account's site.
 */
export async function POST(request: Request): Promise<Response> {
	const user = await getUserForBearer(request);
	if (!user) return Response.json({ error: "unauthorized" }, { status: 401, headers: bearerHeader() });
	if (!hasScope(user, "host:connect")) {
		return Response.json(
			{ error: "insufficient_scope", message: "The token needs the host:connect scope." },
			{ status: 403, headers: bearerHeader("insufficient_scope", "host:connect") },
		);
	}
	if (!user.clientId) {
		return Response.json(
			{ error: "oauth_required", message: "Connect a site with an OAuth grant, not a personal API key." },
			{ status: 403 },
		);
	}
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return Response.json({ error: "invalid_request", message: "Body must be a JSON object." }, { status: 400 });
	}
	try {
		const result = await connectHost(createSupabaseHostStore(), {
			userId: user.userId,
			body,
			now: Date.now(),
			// http and loopback addresses only for a local development server.
			proof: siteProofDeps({ allowLoopback: process.env.NODE_ENV === "development" }),
		});
		if (!result.ok) return Response.json({ error: result.error, message: result.message }, { status: result.status });
		const { site, created, ownerChanged, verified, proofError, rekeyed, linksCleared } = result.value;
		return Response.json(
			{
				connectionId: site.id,
				hostAppId: site.hostAppId,
				externalId: site.externalId,
				name: site.name,
				accountMode: site.accountMode,
				siteBilling: site.siteBilling,
				rolePolicy: site.rolePolicy,
				ownerChanged,
				verified,
				proofError,
				rekeyed,
				linksCleared,
			},
			{ status: created ? 201 : 200 },
		);
	} catch (err) {
		console.error("[hosts/connections] connect failed:", err instanceof Error ? err.message : "unknown");
		return Response.json({ error: "server_error" }, { status: 500 });
	}
}

export async function DELETE(request: Request): Promise<Response> {
	const user = await getUserForBearer(request);
	if (!user) return Response.json({ error: "unauthorized" }, { status: 401, headers: bearerHeader() });
	if (!hasScope(user, "host:connect")) {
		return Response.json(
			{ error: "insufficient_scope" },
			{ status: 403, headers: bearerHeader("insufficient_scope", "host:connect") },
		);
	}
	let connectionId: unknown = new URL(request.url).searchParams.get("connectionId");
	if (!connectionId) {
		const body = (await request.json().catch(() => null)) as { connectionId?: unknown } | null;
		connectionId = body?.connectionId;
	}
	try {
		const result = await disconnectHost(createSupabaseHostStore(), {
			userId: user.userId,
			connectionId,
			now: Date.now(),
		});
		if (!result.ok) return Response.json({ error: result.error, message: result.message }, { status: result.status });
		return Response.json({ connectionId: result.value.connectionId, revoked: true });
	} catch (err) {
		console.error("[hosts/connections] disconnect failed:", err instanceof Error ? err.message : "unknown");
		return Response.json({ error: "server_error" }, { status: 500 });
	}
}

function bearerHeader(error?: string, scope?: string): Record<string, string> {
	const parts = ['realm="action-editor"'];
	if (error) parts.push(`error="${error}"`);
	if (scope) parts.push(`scope="${scope}"`);
	return { "WWW-Authenticate": `Bearer ${parts.join(", ")}` };
}
