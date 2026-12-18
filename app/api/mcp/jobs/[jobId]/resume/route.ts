import { requireJobUserId } from "@/lib/mcp/job-route-auth";
import { resumeOwnedMcpJob } from "@/lib/mcp/job-pause";
import { getServiceSupabase } from "@/lib/supabase/service";

export async function POST(
	_request: Request,
	{ params }: { params: Promise<{ jobId: string }> },
) {
	const userId = await requireJobUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { jobId } = await params;
	if (!jobId) return Response.json({ error: "jobId required" }, { status: 400 });
	try {
		const result = await resumeOwnedMcpJob(getServiceSupabase(), { userId, jobId });
		if (!result) {
			return Response.json(
				{ error: "Job not found, not yours, or not paused" },
				{ status: 404 },
			);
		}
		return Response.json(result);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Resume failed" },
			{ status: 500 },
		);
	}
}
