import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { forkGroupSlotInDb } from "@/lib/bulk-generate/fork-group-slot-db";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	assertPipelineAccess,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import { getServiceSupabase } from "@/lib/supabase/service";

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
		ratioId?: string;
		templateId?: string;
	} | null;
	if (!body?.pipelineId || !body.groupId) {
		return Response.json(
			{ error: "pipelineId and groupId are required" },
			{ status: 400 },
		);
	}
	if (!body.ratioId && !body.templateId) {
		return Response.json(
			{ error: "ratioId or templateId is required" },
			{ status: 400 },
		);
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
		const result = await forkGroupSlotInDb({
			supabase,
			userId,
			pipelineId: body.pipelineId,
			groupId: body.groupId,
			ratioId: body.ratioId,
			templateId: body.templateId,
		});
		return Response.json({
			ok: true,
			templateId: result.templateId,
			ratioId: result.ratioId,
			forked: result.forked,
			templatesByRatio: result.templatesByRatio,
		});
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : String(e) },
			{ status: 400 },
		);
	}
}
