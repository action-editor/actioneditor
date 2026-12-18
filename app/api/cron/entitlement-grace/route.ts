import type { AppRequest } from "@/src/web/http";
import { cronRefusal } from "@/lib/cron/auth";
import { endRunOutGrace } from "@/lib/plan/entitlement-grace-sweep";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * End downgrade grace months that have run out, by hand
 * (lib/plan/entitlement-grace-sweep.ts). The upkeep pass does this hourly
 * (lib/fleet/scheduled-upkeep.ts). Secured by CRON_SECRET.
 */

export const maxDuration = 300;

const BUDGET_MS = 240_000;

export async function GET(request: AppRequest) {
	const refused = cronRefusal(request);
	if (refused) return refused;
	try {
		return Response.json(await endRunOutGrace(getServiceSupabase(), { deadline: Date.now() + BUDGET_MS }));
	} catch (err) {
		return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
	}
}
