import { requireJobUserId } from "@/lib/mcp/job-route-auth";
import { decorateQueueJob, loadLiveJobQueue } from "@/lib/mcp/job-queue-server";
import { getServiceSupabase } from "@/lib/supabase/service";

export async function GET() {
	const userId = await requireJobUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		const { items, rows } = await loadLiveJobQueue(getServiceSupabase(), userId);
		const byId = new Map(rows.map((r) => [r.id, r]));
		const jobs = items
			.map((item) => {
				const row = byId.get(item.id);
				return row ? decorateQueueJob(item, items, row) : null;
			})
			.filter((j): j is NonNullable<typeof j> => j !== null);
		return Response.json({ jobs });
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Failed to list jobs" },
			{ status: 500 },
		);
	}
}
