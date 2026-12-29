import type { AppRequest } from "@/src/web/http";
import { openPlan } from "@/lib/pages/plan-access";
import { pipelineParts } from "@/lib/pages/plan-items";
import { planVideo } from "@/lib/pages/plan-pipeline";
import { serveStorageRead } from "@/lib/storage/serve-read";

type Context = { params: Promise<{ planId: string; queueId: string }> };

/**
 * GET /api/plan/:planId/video/:queueId: a video or picture of the pipeline the plan belongs to, for whoever
 * may see the plan, while its page shows the pipeline's videos and this one waits, is approved or scheduled.
 */
async function serve(request: AppRequest, { params }: Context, head: boolean): Promise<Response> {
	const { planId, queueId } = await params;
	const open = await openPlan(request, planId);
	if (open instanceof Response) return open;
	const shown = open.edit || pipelineParts(open.page.blocks).videos;
	return serveStorageRead(request, async () => (shown ? planVideo(open.db, open.page.pipelineId, queueId) : null), { head, notFound: "This clip isn't available", where: "plan/video" });
}

export const GET = (request: AppRequest, context: Context) => serve(request, context, false);
export const HEAD = (request: AppRequest, context: Context) => serve(request, context, true);
