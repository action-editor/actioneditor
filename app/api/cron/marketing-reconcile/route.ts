import type { AppRequest } from "@/src/web/http";
import { cronRefusal } from "@/lib/cron/auth";
import { reconcileDueMarketing } from "@/lib/marketing/reconcile-sweep";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Re-read marketing status from the providers that keep their own, by hand
 * (lib/marketing/reconcile-sweep.ts). The upkeep pass does a slice hourly
 * (lib/fleet/scheduled-upkeep.ts). Secured by CRON_SECRET.
 */

export const maxDuration = 300;

const BUDGET_MS = 240_000;

export async function GET(request: AppRequest) {
	const refused = cronRefusal(request);
	if (refused) return refused;
	try {
		return Response.json(await reconcileDueMarketing(getServiceSupabase(), { deadline: Date.now() + BUDGET_MS, rotate: false }));
	} catch (err) {
		return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
	}
}
