import { handleHostSessionRequest, type HostUsageReader } from "../session";
import { createSupabaseHostStore } from "../supabase-store";
import { createSupabaseHostUsageStore, readHostUsage, HostUsageUnavailableError } from "../usage";

/**
 * GET /api/hosts/session — the reference route for the host
 * session (integrations/hosts/session.ts). Auth: header `X-AE-Host-Session`
 * only; an Action Editor login cookie or API key is not accepted here.
 * 200 { connectionId, hostUserId, role, caps, tier, billingUserId, payer, expiresAt,
 *       monthlyCap, creditsUsedThisMonth, creditsRemaining, usageSource }
 *       usageSource "ledger": credits summed from host_usage
 *       (integrations/hosts/usage.ts); "stub": that table is not there yet
 *       (a database older than supabase/schema.sql), so 0 is reported.
 * 401 { error: "unauthorized" } — missing, forged, expired, revoked site,
 *       re-keyed site, or a tier the site no longer allows.
 */
export async function GET(request: Request): Promise<Response> {
	try {
		let usageSource = "ledger";
		const store = createSupabaseHostUsageStore();
		const readUsage: HostUsageReader = async ({ connectionId, hostUserId, monthStartMs }) => {
			try {
				return await readHostUsage({ connectionId, hostUserId, since: monthStartMs }, { store });
			} catch (err) {
				// Before the migration: answer as the stub did rather than 500.
				if (err instanceof HostUsageUnavailableError && err.missing) {
					usageSource = "stub";
					return 0;
				}
				throw err;
			}
		};
		return await handleHostSessionRequest(request, {
			store: createSupabaseHostStore(),
			readUsage,
			// Read after the usage is (the handler spreads it into the answer last).
			get usageSource() {
				return usageSource;
			},
		});
	} catch (err) {
		console.error("[hosts/session] failed:", err instanceof Error ? err.message : "unknown");
		return Response.json({ error: "server_error" }, { status: 500, headers: { "Cache-Control": "no-store" } });
	}
}
