import { requireJobUserId } from "@/lib/mcp/job-route-auth";
import { reorderOwnedJobs } from "@/lib/mcp/job-queue-server";
import { getServiceSupabase } from "@/lib/supabase/service";

export async function POST(request: Request) {
	const userId = await requireJobUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: { orderedIds?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const orderedIds = Array.isArray(body.orderedIds)
		? body.orderedIds.filter((id): id is string => typeof id === "string")
		: null;
	if (!orderedIds) {
		return Response.json({ error: "orderedIds required" }, { status: 400 });
	}
	try {
		const result = await reorderOwnedJobs(getServiceSupabase(), {
			userId,
			orderedIds,
		});
		if (!result.ok) {
			return Response.json({ error: result.error }, { status: result.status });
		}
		return Response.json({ ok: true });
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Reorder failed" },
			{ status: 500 },
		);
	}
}
