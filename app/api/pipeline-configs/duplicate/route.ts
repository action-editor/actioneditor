import type { AppRequest } from "@/src/web/http";
import { duplicatePipeline, PipelineDuplicateError } from "@/lib/pipeline/duplicate";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";

/**
 * POST /api/pipeline-configs/duplicate  { pipelineId, name?, copyTemplates? }
 *   → 201 { config, was, copied, droppedFeedFiles, notes }
 *
 * Owner only. The copy has Auto generation off and After videos on "Leave in
 * review" (lib/pipeline/duplicate.ts says what is and is not copied).
 */
export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: { pipelineId?: unknown; name?: unknown; copyTemplates?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const pipelineId = typeof body.pipelineId === "string" ? body.pipelineId.trim() : "";
	if (!pipelineId) return Response.json({ error: "pipelineId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		const result = await duplicatePipeline(supabase, {
			pipelineId,
			actorUserId: userId,
			name: typeof body.name === "string" ? body.name : undefined,
			copyTemplates: body.copyTemplates === true,
		});
		const { data: config } = await supabase
			.from("pipeline_configs")
			.select("*")
			.eq("id", result.pipeline.id)
			.maybeSingle();
		return Response.json(
			{
				config: config ?? result.pipeline,
				was: result.was,
				copied: result.copied,
				droppedFeedFiles: result.droppedFeedFiles,
				notes: result.notes,
			},
			{ status: 201 },
		);
	} catch (err) {
		if (err instanceof PipelineDuplicateError) {
			return Response.json({ error: err.message }, { status: err.status });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Could not duplicate the pipeline" },
			{ status: 500 },
		);
	}
}
