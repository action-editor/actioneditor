import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { GENERATE_RUN_TOOLS, runSaveFirstVerdict, saveFirstVerdict } from "@/lib/mcp/save-first";
import { saveRunTemplatesFirst, saveSessionHoldersFirst } from "@/lib/mcp/save-first-relay";
import { TEMPLATE_LOADING_RENDER_TOOLS } from "@/lib/mcp/visible-editor";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The in-app Director's render of a saved template in its own tab saves the
 * template's sessions in the user's other pages first, as the relay does for a
 * render it places (lib/mcp/save-first.ts). Answers once those saves have
 * landed or the bound has passed, so the tab's render loads the saved copy
 * after them.
 *
 * POST { tool, templateId, deviceId } → SaveFirstVerdict. `deviceId` is the
 * page asking: it saves its own session itself, so it is not sent a save.
 *
 * A Generate run a page starts (its Generate button, or the in-app Director's
 * generate_* call; packages/actioneditor-editor/editor/generate/save-before-generate.ts)
 * asks the same for every template it renders, as the relay does before it
 * queues one (saveRunTemplatesFirst): POST { tool: a generate_* tool,
 * pipelineId, groupId?, slots?, groupIds?, importIds?, csv?, templateIds?,
 * deviceId } → SaveFirstVerdict with `outcomes`, each page's, for the run's
 * page to word. The templates are the ones the pipeline's saved settings give
 * for those arguments, and the ones the page names (`templateIds`, from the
 * settings it has open, which may be newer).
 */
export async function POST(request: AppRequest) {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const tool = typeof body?.tool === "string" ? body.tool : "";
	if (GENERATE_RUN_TOOLS.has(tool)) {
		const args = generateRunArgs(body ?? {});
		const templateIds = Array.isArray(body?.templateIds)
			? body.templateIds.filter((id): id is string => typeof id === "string" && !!id.trim())
			: [];
		if (!args.pipelineId && templateIds.length === 0) {
			return Response.json({ error: "pipelineId or templateIds is required" }, { status: 400 });
		}
		const outcomes = await saveRunTemplatesFirst({
			supabase: getServiceSupabase(),
			userId,
			tool,
			args,
			templateIds,
			skipDeviceId: typeof body?.deviceId === "string" ? body.deviceId : null,
		});
		return Response.json({ ...runSaveFirstVerdict(tool, outcomes), outcomes: outcomes ?? [] });
	}
	const templateId = typeof body?.templateId === "string" ? body.templateId.trim() : "";
	if (!TEMPLATE_LOADING_RENDER_TOOLS.has(tool) || !templateId) {
		return Response.json({ error: "tool (a template_render_* tool) and templateId are required" }, { status: 400 });
	}
	const outcomes = await saveSessionHoldersFirst({
		supabase: getServiceSupabase(),
		userId,
		templateId,
		skipDeviceId: typeof body?.deviceId === "string" ? body.deviceId : null,
	});
	return Response.json(saveFirstVerdict(tool, templateId, outcomes));
}

/** A Generate run's arguments, the ones its templates follow from (generateRunTemplateIds); nothing else is read. */
function generateRunArgs(body: Record<string, unknown>): Record<string, unknown> {
	const args: Record<string, unknown> = {};
	for (const key of ["pipelineId", "groupId"]) {
		const value = body[key];
		if (typeof value === "string" && value.trim()) args[key] = value.trim();
	}
	for (const key of ["slots", "groupIds", "importIds"]) {
		if (Array.isArray(body[key])) args[key] = body[key];
	}
	// A CSV's rows stand in for the group's, so their forks are not rendered:
	// the CSV's text, or true from a page that has imported it.
	if (body.csv === true || (typeof body.csv === "string" && body.csv.trim())) args.csv = true;
	return args;
}
