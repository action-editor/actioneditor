import type { AppRequest } from "@/src/web/http";
import { cronRefusal } from "@/lib/cron/auth";
import { refreshExpiringGhlTokens } from "@/lib/ghl/token-refresh-sweep";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Refresh HighLevel tokens that expire within six hours, by hand. The upkeep
 * pass does this hourly (lib/fleet/scheduled-upkeep.ts). Secured by CRON_SECRET.
 */
export async function GET(request: AppRequest) {
	const refused = cronRefusal(request);
	if (refused) return refused;
	const { left: _left, ...run } = await refreshExpiringGhlTokens(getServiceSupabase());
	return Response.json(run);
}
