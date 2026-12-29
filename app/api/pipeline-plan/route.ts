import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { connectPlan, disconnectPlan, PlanLinkError, pipelineFromPlan, pipelinePlan } from "@/lib/pages/pipeline-plan";
import { PipelineAccessError } from "@/lib/pipeline/access";
import { getServiceSupabase } from "@/lib/supabase/service";

type Db = ReturnType<typeof getServiceSupabase>;

/** Runs for someone signed in; a refusal answers why, with `problem` for the box to say it in their language. */
async function forViewer(request: AppRequest, run: (db: Db, viewer: string) => Promise<Response>): Promise<Response> {
	const viewer = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	if (!viewer) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		return await run(getServiceSupabase(), viewer);
	} catch (err) {
		if (err instanceof PlanLinkError) return Response.json({ error: err.message, problem: err.problem }, { status: err.status });
		if (err instanceof PipelineAccessError) return Response.json({ error: err.message }, { status: err.status });
		throw err;
	}
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const body = async (request: AppRequest): Promise<Record<string, unknown>> => ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;

/**
 * The plan page a pipeline has (lib/pages/pipeline-plan.ts). Its link, password and end are changed on the
 * plan's own routes (/api/plan/:planId/page).
 *
 * GET ?pipelineId= → PipelinePlan, for whoever may see the pipeline
 * POST { pipelineId, plan, title?, claim? } → PipelinePlan: makes the page, or connects a plan of theirs with that name
 * POST { plan, newPipeline: true, claim? } → { pipelineId }: makes a pipeline for a plan of theirs
 * DELETE { pipelineId } → PipelinePlan: parts the two; the page stays its maker's
 *
 * A refusal answers `problem`: name, taken, elsewhere or pipeline.
 */
export const GET = (request: AppRequest) => forViewer(request, async (db, viewer) => Response.json(await pipelinePlan(db, viewer, request.nextUrl.searchParams.get("pipelineId") ?? "")));

export const POST = (request: AppRequest) =>
	forViewer(request, async (db, viewer) => {
		const { plan, title, claim, newPipeline, pipelineId } = await body(request);
		if (newPipeline === true) return Response.json({ pipelineId: await pipelineFromPlan(db, viewer, { plan, claim }) }, { status: 201 });
		await connectPlan(db, viewer, text(pipelineId), { plan, title: text(title), claim });
		return Response.json(await pipelinePlan(db, viewer, text(pipelineId)));
	});

export const DELETE = (request: AppRequest) =>
	forViewer(request, async (db, viewer) => {
		const pipelineId = text((await body(request)).pipelineId);
		await disconnectPlan(db, viewer, pipelineId);
		return Response.json(await pipelinePlan(db, viewer, pipelineId));
	});
