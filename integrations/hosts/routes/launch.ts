import type { AppRequest } from "@/src/web/http";
import { requestOrigin } from "@/lib/oauth/metadata";
import { handleHostLaunch } from "../launch";
import { createSupabaseHostStore } from "../supabase-store";

/**
 * POST /api/hosts/launch — called same-origin by the /host/editor page.
 * Body (JSON): { token } — a launch token signed by the site (integrations/hosts/launch-token.ts).
 *
 * 200: { hostAppId, connectionId, externalId, label, tier: "free" | "site" | "own", requestedTier,
 *        hostUser: { id, role, caps }, linked, payer, session,
 *        sessionToken?, sessionHeader?: "x-ae-host-session", sessionExpiresAt? }
 *   No tier sets a cookie or signs anyone in to Action Editor. A signed-in
 *   host user gets `sessionToken`, a host session
 *   (integrations/hosts/session.ts) the editor sends in `sessionHeader`; only
 *   routes that call requireHostSession accept it.
 * 400 { error: "malformed" | "invalid_request" }
 * 401 { error: "unknown_site" | "site_revoked" | "bad_signature" | "wrong_audience"
 *        | "expired" | "not_yet_valid" | "lifetime_too_long" | "bad_claims"
 *        | "bad_public_key" | "replayed" | "wrong_app" | "wrong_site_url" }
 * 403 when posted from another origin.
 */
export async function POST(request: AppRequest): Promise<Response> {
	const origin = requestOrigin(request);
	try {
		return await handleHostLaunch(request, {
			store: createSupabaseHostStore(),
			audiences: [origin],
			origin,
			nowMs: Date.now(),
		});
	} catch (err) {
		console.error("[hosts/launch] failed:", err instanceof Error ? err.message : "unknown");
		return Response.json({ error: "server_error" }, { status: 500, headers: { "Cache-Control": "no-store" } });
	}
}
