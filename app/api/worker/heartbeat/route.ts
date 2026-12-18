import type { AppRequest } from "@/src/web/http";
import { authorizedWorkerRequest } from "@/lib/fleet/worker-auth";
import { writeWorkerHeartbeat } from "@/lib/fleet/worker-heartbeat";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/worker/heartbeat
 *
 * Cheap last-seen UPDATE. No mcp_jobs scan, no scheduler, no runtime pack.
 * Pending drain still writes last_seen so old images stay fresh.
 */
export async function GET(req: AppRequest) {
	const supabase = getServiceSupabase();
	if (!(await authorizedWorkerRequest(req, supabase))) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}
	await writeWorkerHeartbeat(supabase, req);
	return Response.json({ ok: true });
}
