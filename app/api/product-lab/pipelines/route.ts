import type { AppRequest } from "@/src/web/http";
import { absorbDeprecatedPreset } from "@/lib/bulk-generate/absorb-preset";
import { assertPipelineAccess, listSharedPipelines, PipelineAccessError } from "@/lib/pipeline/access";
import { requireProductLabUser } from "@/lib/product-lab/auth";
import { addVideoGroups, videoGroupsOf } from "@/lib/product-lab/pipeline-groups";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Product Lab's pipeline picker.
 *
 * GET  → the caller's pipelines (owned + shared) with their video template groups.
 * POST { pipelineId, names: string[] } → one new video template group per name
 *      on that pipeline (editor access), returned with ids.
 */

export async function GET() {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("pipeline_configs")
		.select("id, name, generation_settings")
		.eq("user_id", userId)
		.order("sort_order", { ascending: true })
		.order("created_at", { ascending: true });
	if (error) return Response.json({ error: error.message }, { status: 500 });

	const pipelines = (data ?? []).map((row) => ({
		id: String(row.id),
		name: String(row.name ?? "Untitled pipeline"),
		role: "owner" as string,
		groups: videoGroupsOf(row.generation_settings),
	}));
	const seen = new Set(pipelines.map((p) => p.id));
	try {
		const shared = (await listSharedPipelines(supabase, userId)).filter((s) => !seen.has(s.id));
		if (shared.length) {
			const { data: rows } = await supabase
				.from("pipeline_configs")
				.select("id, name, generation_settings")
				.in(
					"id",
					shared.map((s) => s.id),
				);
			const roleById = new Map(shared.map((s) => [s.id, s.role]));
			for (const row of rows ?? []) {
				pipelines.push({
					id: String(row.id),
					name: String(row.name ?? "Untitled pipeline"),
					role: roleById.get(String(row.id)) ?? "viewer",
					groups: videoGroupsOf(row.generation_settings),
				});
			}
		}
	} catch (e) {
		console.warn("[product-lab/pipelines] shared pipelines", e);
	}
	return Response.json({ pipelines });
}

export async function POST(request: AppRequest) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const pipelineId = typeof body.pipelineId === "string" ? body.pipelineId.trim() : "";
	const names = Array.isArray(body.names)
		? body.names
				.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
				.map((n) => n.trim().slice(0, 120))
				.slice(0, 12)
		: [];
	if (!pipelineId) return Response.json({ error: "pipelineId required" }, { status: 400 });
	if (!names.length) return Response.json({ error: "names required" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		await assertPipelineAccess(supabase, pipelineId, userId, "editor");
	} catch (e) {
		if (e instanceof PipelineAccessError) return Response.json({ error: e.message }, { status: e.status });
		throw e;
	}
	const { data: existing, error: readError } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.single();
	if (readError) return Response.json({ error: readError.message }, { status: 500 });
	const gen = (existing?.generation_settings as Record<string, unknown>) ?? {};
	const added = addVideoGroups(gen, names);
	if ("error" in added) return Response.json({ error: added.error }, { status: 400 });
	const { error } = await supabase
		.from("pipeline_configs")
		.update({
			generation_settings: absorbDeprecatedPreset({ ...gen, bulkGenerate: added.bulkGenerate }).gen,
			updated_at: new Date().toISOString(),
		})
		.eq("id", pipelineId);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({
		created: added.created,
		groups: videoGroupsOf({ bulkGenerate: added.bulkGenerate }),
	});
}
