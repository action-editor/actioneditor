import type { AppRequest } from "@/src/web/http";
import { switchWeekly, weeklyState } from "@/lib/business/plan-readings";
import { openPlan } from "@/lib/pages/plan-access";
import { SiteAiError } from "@/lib/site-ai";

type Context = { params: Promise<{ planId: string }> };

async function handle(request: AppRequest, { params }: Context, change?: { usd: number | null }): Promise<Response> {
	const open = await openPlan(request, (await params).planId, "own");
	if (open instanceof Response) return open;
	const { db, page } = open;
	// A plan is somebody's own only when they are signed in.
	const viewer = open.viewer as string;
	try {
		if (change) await switchWeekly(db, viewer, page.id, change.usd);
	} catch (err) {
		if (err instanceof SiteAiError) return Response.json({ error: "Not a valid value.", problem: err.message }, { status: err.status });
		throw err;
	}
	return Response.json(await weeklyState(db, viewer, page.id));
}

/**
 * The weekly readings of a plan's numbers (lib/business/plan-readings.ts), for the plan's own people.
 *
 * GET → WeeklyState
 * PUT { usd } → WeeklyState: on, using at most so many US dollars of their Apify credit in 30 days; null: off
 *
 * A refused value answers 400 with `problem`: usd, or apify when they have no key.
 */
export const GET = (request: AppRequest, context: Context) => handle(request, context);

export async function PUT(request: AppRequest, context: Context) {
	const body = (await request.json().catch(() => null)) as { usd?: unknown } | null;
	if (body?.usd !== null && typeof body?.usd !== "number") return Response.json({ error: "Not a valid value.", problem: "usd" }, { status: 400 });
	return handle(request, context, { usd: body.usd });
}
