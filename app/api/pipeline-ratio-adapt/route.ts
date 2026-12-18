import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	adaptPipelineRatios,
	type AdaptMode,
} from "@/lib/template/components/adapt-ratio";

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as {
		pipelineId?: string;
		groupId?: string;
		mode?: AdaptMode;
		ratio?: string;
		fromRatio?: string;
		skipRatio?: string;
		updateScenes?: boolean;
		sourceTemplateId?: string;
	} | null;
	if (!body?.pipelineId) {
		return Response.json({ error: "pipelineId is required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	try {
		await assertPipelineAccess(supabase, body.pipelineId, userId, "editor");
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
	try {
		const result = await adaptPipelineRatios({
			userId,
			pipelineId: body.pipelineId,
			groupId: body.groupId,
			mode: body.mode,
			ratio: body.ratio,
			fromRatio: body.fromRatio,
			skipRatio: body.skipRatio,
			updateScenes: body.updateScenes,
			sourceTemplateId: body.sourceTemplateId,
		});
		return Response.json({
			ok: true,
			bulkGenerate: result.bulk,
			group: result.group,
			templatesByRatio: result.templatesByRatio,
			adapted: result.adapted,
			confidence: result.confidence,
		});
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : String(e) },
			{ status: 400 },
		);
	}
}
