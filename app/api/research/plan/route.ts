import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { planOfSteer } from "@/lib/business/client-plan-store";
import { makePlan, planState } from "@/lib/business/plan-store";
import { DEFAULT_LOCALE, isLocale } from "@/lib/i18n/locales";
import { SiteAiError } from "@/lib/site-ai";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The person's own content plan (lib/business/plan.ts). Nobody else can read it.
 *
 * GET → PlanState
 * GET ?steer=<a pipeline's agent.steerList id> → { plan }: theirs, or what is on the plan page of a
 *     pipeline they are in; null when it is neither
 * POST { locale } → PlanState, after Claude has made a new plan in that language on the site's key.
 *     It takes a few minutes; `running` says so to a page that asks meanwhile.
 */
export async function GET(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const steer = request.nextUrl.searchParams.get("steer");
	if (steer !== null) return Response.json({ plan: await planOfSteer(getServiceSupabase(), userId, steer) });
	return Response.json(await planState(getServiceSupabase(), userId));
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { locale?: unknown } | null;
	const locale = isLocale(body?.locale) ? body.locale : DEFAULT_LOCALE;
	const db = getServiceSupabase();
	try {
		await makePlan(db, userId, new Intl.DisplayNames(["en"], { type: "language" }).of(locale) ?? "English");
	} catch (err) {
		if (err instanceof SiteAiError) return Response.json({ error: err.message }, { status: err.status });
		// The site's key, not the person's: what Anthropic said about it is for the log.
		console.warn("[business] plan failed:", err instanceof Error ? err.message : err);
		return Response.json({ error: "The plan did not finish." }, { status: 502 });
	}
	return Response.json(await planState(db, userId));
}
