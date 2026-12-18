import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { PipelineAccessError, resolvePipelineQueueActor } from "@/lib/pipeline/access";
import { normalizePipelineAgent } from "@/lib/pipeline/agent/settings";

/**
 * POST /api/upcoming/pause  { pipelineId, kind: "generate" | "post", paused }
 *
 * Hold a pipeline's Auto generation (kind "generate", which includes the
 * generate-before-each-post wakes) or Auto post (kind "post") until it is
 * resumed. The times and days are kept; `agent.pausedWakes` makes
 * mintAgentWakes mint no wake of that kind. Posts that already have a time
 * are not touched: each is paused on its own row. Editors of a shared
 * pipeline may pause; the setting lives on the pipeline.
 */

export async function POST(request: AppRequest) {
	const userId = readSessionCookie((await cookies()).get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const pipelineId = typeof body.pipelineId === "string" ? body.pipelineId : "";
	const kind = body.kind === "post" ? "post" : body.kind === "generate" ? "generate" : null;
	if (!pipelineId || !kind || typeof body.paused !== "boolean") {
		return Response.json({ error: "pipelineId, kind (generate or post) and paused are required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	try {
		await resolvePipelineQueueActor(supabase, pipelineId, userId, "editor");
	} catch (e) {
		if (e instanceof PipelineAccessError) return Response.json({ error: e.message }, { status: e.status });
		throw e;
	}

	const { data: cfg, error: readErr } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	if (readErr) return Response.json({ error: readErr.message }, { status: 500 });
	if (!cfg) return Response.json({ error: "Pipeline not found" }, { status: 404 });

	const gen = (cfg.generation_settings ?? {}) as Record<string, unknown>;
	const agent = normalizePipelineAgent(gen.agent);
	const next = normalizePipelineAgent({
		...agent,
		pausedWakes: { ...(agent.pausedWakes ?? {}), [kind]: body.paused },
	});

	const { error } = await supabase
		.from("pipeline_configs")
		.update({ generation_settings: { ...gen, agent: next }, updated_at: new Date().toISOString() })
		.eq("id", pipelineId);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ ok: true, pausedWakes: next.pausedWakes ?? {} });
}
