import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { StorylineAccessError } from "@/lib/storyline/access";
import { pinStorylineToPipeline } from "@/lib/storyline";
import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";

export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const pipelineId = typeof body.pipelineId === "string" ? body.pipelineId : "";
	if (!pipelineId) {
		return Response.json({ error: "pipelineId is required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	try {
		await assertPipelineAccess(supabase, pipelineId, userId, "editor");
		return Response.json(
			await pinStorylineToPipeline(supabase, {
				userId,
				storylineId: id,
				pipelineId,
			}),
		);
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		const err = e instanceof StorylineAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? (e instanceof Error ? e.message : "Failed") },
			{ status: err?.status ?? 400 },
		);
	}
}
