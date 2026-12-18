import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { PipelineAccessError, resolvePipelineQueueActor } from "@/lib/pipeline/access";
import { normalizePipelineAgent } from "@/lib/pipeline/agent/settings";

/**
 * POST /api/upcoming/skip  { pipelineId, kind: "generate" | "post", at, skip }
 *
 * Skip one projected Auto generation or Auto post wake (skip: true), or undo
 * that (skip: false). `at` is the wake's hour start as /api/upcoming lists it.
 * Stored on agent.skipWakes; mintAgentWakes does not mint a skipped wake.
 * Editors of a shared pipeline may skip; the setting lives on the pipeline.
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const pipelineId = typeof body.pipelineId === "string" ? body.pipelineId : "";
	const kind = body.kind === "post" ? "post" : body.kind === "generate" ? "generate" : null;
	const atMs = typeof body.at === "string" ? Date.parse(body.at) : Number.NaN;
	const skip = body.skip !== false;
	if (!pipelineId || !kind || !Number.isFinite(atMs)) {
		return Response.json({ error: "pipelineId, kind (generate or post) and at are required" }, { status: 400 });
	}
	if (skip && atMs <= Date.now()) {
		return Response.json({ error: "That wake has already started." }, { status: 409 });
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
	const at = new Date(atMs).toISOString();
	const others = (agent.skipWakes ?? []).filter((s) => !(s.kind === kind && s.at === at));
	const next = normalizePipelineAgent({
		...agent,
		skipWakes: skip ? [...others, { kind, at }] : others,
	});

	const { error } = await supabase
		.from("pipeline_configs")
		.update({ generation_settings: { ...gen, agent: next }, updated_at: new Date().toISOString() })
		.eq("id", pipelineId);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ ok: true, skipWakes: next.skipWakes ?? [] });
}
