import type { AppRequest } from "@/src/web/http";
import { MAX_CHOSEN, type Refused } from "@/lib/business/client-plan";
import { changeResearch, type ResearchChange, researchState } from "@/lib/business/client-plan-store";
import { openPlan } from "@/lib/pages/plan-access";
import { SiteAiError } from "@/lib/site-ai";

type Context = { params: Promise<{ planId: string }> };

/** The offered directions a price is asked for, by their number, such as "0,2". */
function pickedIn(request: AppRequest): number[] | undefined {
	const said = new URL(request.url).searchParams.get("chosen");
	return said === null ? undefined : said.split(",").flatMap((n) => (/^\d$/.test(n) ? [Number(n)] : [])).slice(0, MAX_CHOSEN);
}

/** Whoever may change the plan; without an account they can fill it in, and not have it made. */
async function handle(request: AppRequest, { params }: Context, change?: ResearchChange): Promise<Response> {
	const open = await openPlan(request, (await params).planId, "edit");
	if (open instanceof Response) return open;
	let refused: Refused | undefined;
	try {
		if (change) refused = await changeResearch(open.db, open.page.id, change);
	} catch (err) {
		if (err instanceof SiteAiError) return Response.json({ error: "Not a valid value.", problem: err.message }, { status: err.status });
		throw err;
	}
	return Response.json({ ...(await researchState(open.db, open.viewer, open.page.id, change ? undefined : pickedIn(request))), refused });
}

/**
 * What the research on a plan page starts from (lib/business/client-plan.ts).
 *
 * GET ?chosen=0,2 → ResearchState; `chosen`: what is ticked and not saved yet, for `usd` and `credit` to be about that
 * PATCH { website?, accounts?, goals?, chosen?, words?, industry?, area? } → ResearchState with `refused`:
 * the addresses it could not take, while the rest is kept. `accounts`: profiles and other public pages.
 *
 * Another value that is not one answers 400 with `problem`: industry or area.
 */
export const GET = (request: AppRequest, context: Context) => handle(request, context);

export async function PATCH(request: AppRequest, context: Context) {
	return handle(request, context, ((await request.json().catch(() => null)) ?? {}) as ResearchChange);
}
