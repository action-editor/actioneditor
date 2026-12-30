import type { AppRequest } from "@/src/web/http";
import { LENGTHS } from "@/lib/business/idea-video";
import { ideaVideos, saveDraft, writeScripts } from "@/lib/business/idea-video-store";
import { DEFAULT_LOCALE, isLocale } from "@/lib/i18n/locales";
import { OwnKeyAccountError } from "@/lib/llm/own-keys";
import { type OpenPlan, openPlan } from "@/lib/pages/plan-access";
import { SiteAiError } from "@/lib/site-ai";

type Params = { params: Promise<{ planId: string }> };

async function asEditor(request: AppRequest, params: Params["params"]): Promise<(OpenPlan & { viewer: string }) | Response> {
	const open = await openPlan(request, (await params).planId, "edit");
	if (open instanceof Response) return open;
	return open.viewer ? { ...open, viewer: open.viewer } : Response.json({ error: "Unauthorized" }, { status: 401 });
}

/**
 * The videos of a plan's ideas (lib/business/idea-video.ts), for those who may change the plan.
 * GET → IdeaVideos.
 * POST { opening?, length?, locale } → IdeaVideos. Claude writes the script of one idea in place of the one it
 * has, or of every idea without one. Takes a minute or two. `key: true`: the person's own key cannot be used;
 * `problem`: "key" when there is none to use, "idea" when the plan has no such idea.
 * PATCH { opening, draft } → { draft } as it was kept.
 */
export async function GET(request: AppRequest, { params }: Params) {
	const open = await asEditor(request, params);
	if (open instanceof Response) return open;
	return Response.json(await ideaVideos(open.db, open.viewer, open.page));
}

export async function POST(request: AppRequest, { params }: Params) {
	const open = await asEditor(request, params);
	if (open instanceof Response) return open;
	const { db, viewer, page, id } = open;
	const body = (await request.json().catch(() => null)) as { opening?: unknown; length?: unknown; locale?: unknown } | null;
	const locale = isLocale(body?.locale) ? body.locale : DEFAULT_LOCALE;
	try {
		await writeScripts(db, viewer, page.id, id, {
			...(typeof body?.opening === "string" ? { opening: body.opening } : {}),
			length: LENGTHS.find((l) => l === body?.length) ?? 30,
			language: new Intl.DisplayNames(["en"], { type: "language" }).of(locale) ?? "English",
		});
		return Response.json(await ideaVideos(db, viewer, page));
	} catch (err) {
		if (err instanceof OwnKeyAccountError) return Response.json({ error: err.message, key: true }, { status: err.status });
		if (err instanceof SiteAiError) return Response.json({ error: err.message, problem: err.message }, { status: err.status });
		console.warn("[business] scripts failed:", err instanceof Error ? err.message : err);
		return Response.json({ error: "The script was not finished." }, { status: 502 });
	}
}

export async function PATCH(request: AppRequest, { params }: Params) {
	const open = await asEditor(request, params);
	if (open instanceof Response) return open;
	const body = (await request.json().catch(() => null)) as { opening?: unknown; draft?: unknown } | null;
	const draft = typeof body?.opening === "string" ? await saveDraft(open.db, open.page.id, body.opening, body.draft) : null;
	return draft ? Response.json({ draft }) : Response.json({ error: "Send an idea of this plan and its draft." }, { status: 400 });
}
