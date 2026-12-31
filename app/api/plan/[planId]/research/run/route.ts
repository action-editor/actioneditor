import type { AppRequest } from "@/src/web/http";
import { ADD_STEPS, CLIENT_STEPS } from "@/lib/business/client-plan";
import { researchState, runResearchStep } from "@/lib/business/client-plan-store";
import { announcePlans } from "@/lib/business/plan-mail";
import { languageToWrite } from "@/lib/i18n/locales";
import { OwnKeyAccountError } from "@/lib/llm/own-keys";
import { openPlan } from "@/lib/pages/plan-access";
import { SiteAiError } from "@/lib/site-ai";
import { waitUntil } from "@/lib/util/wait-until";

/**
 * POST { step: one of CLIENT_STEPS or ADD_STEPS, locale, apify? } → ResearchState with `failed`, the accounts whose posts
 * could not be read. One step of making a plan page's research, for someone with an account, on their own
 * Claude and Apify keys or the site's (ResearchState.claude), or with `apify: false` without the Apify one;
 * each takes up to a few minutes. A key that cannot be used answers `key: true`; `problem` names what is missing or wrong: pages,
 * industry, running, or used, when the one the site gives was had.
 */
export async function POST(request: AppRequest, { params }: { params: Promise<{ planId: string }> }) {
	const open = await openPlan(request, (await params).planId, "edit");
	if (open instanceof Response) return open;
	const { db, viewer, page } = open;
	if (!viewer) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { step?: unknown; locale?: unknown; apify?: unknown } | null;
	const step = [...CLIENT_STEPS, ...ADD_STEPS].find((s) => s === body?.step);
	if (!step) return Response.json({ error: "Say which step." }, { status: 400 });
	try {
		const failed = await runResearchStep(db, viewer, page.id, step, languageToWrite(body?.locale), body?.apify !== false);
		if (step === "plan") waitUntil(announcePlans(db, viewer));
		return Response.json({ ...(await researchState(db, viewer, page.id)), failed });
	} catch (err) {
		// The person's own key: they are told what is wrong with it.
		if (err instanceof OwnKeyAccountError) return Response.json({ error: err.message, key: true }, { status: err.status });
		if (err instanceof SiteAiError) return Response.json({ error: err.message, problem: err.message }, { status: err.status });
		console.warn("[business] research failed:", err instanceof Error ? err.message : err);
		return Response.json({ error: "The research did not finish." }, { status: 502 });
	}
}
