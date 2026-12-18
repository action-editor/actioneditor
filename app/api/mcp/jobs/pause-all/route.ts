import { requireJobUserId } from "@/lib/mcp/job-route-auth";
import { pauseAllOwnedMcpJobs } from "@/lib/mcp/job-pause";
import { getServiceSupabase } from "@/lib/supabase/service";

export async function POST() {
	const userId = await requireJobUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		const result = await pauseAllOwnedMcpJobs(getServiceSupabase(), { userId });
		return Response.json(result);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Pause all failed" },
			{ status: 500 },
		);
	}
}
