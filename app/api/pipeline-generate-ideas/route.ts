import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import { normalizePipelineAgent } from "@/lib/pipeline/agent/settings";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * One-off Generate Ideas Now: mint groups from ready sources and start
 * generate_run. Clip ideas need one transcript, not every selected video.
 * At most one source_transcribe is queued (the clip target, or the next
 * file after ideas). Same path as Auto / pipeline_plan_from_sources.
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { pipelineId?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const pipelineId = (body.pipelineId ?? "").trim();
	if (!pipelineId) {
		return Response.json({ error: "pipelineId required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	try {
		await assertPipelineAccess(supabase, pipelineId, userId, "editor");
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}

	const { data: existing } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.single();
	const gen = (existing?.generation_settings as Record<string, unknown>) ?? {};
	const { planPipeline } = await import("@/lib/pipeline/agent/dispatch");
	// Heuristic + compose. planDeck needs a box holding a planning model, and none does.
	const planned = await planPipeline({
		userId,
		pipelineId,
		agent: normalizePipelineAgent(gen.agent),
		gen,
		applyOnly: true,
	});
	const { commitPipelineSettings } = await import("@/lib/pipeline/agent/look-compose-sync");
	const saved = await commitPipelineSettings(
		supabase,
		pipelineId,
		planned.gen as Record<string, unknown>,
	);
	if (!saved) return Response.json({ error: "Could not save the plan" }, { status: 500 });
	return Response.json({
		ok: true,
		groupCount: (planned.gen.bulkGenerate as { groups?: unknown[] } | undefined)
			?.groups?.length,
		jobIds: planned.agent.workGraph?.jobIds ?? [],
	});
}
