import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { forkPipelineRowInDb, unforkPipelineRowInDb } from "@/lib/bulk-generate/fork-row-db";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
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
		rowId?: string;
		ratioId?: string;
		unfork?: boolean;
	} | null;
	if (!body?.pipelineId || !body.rowId) {
		return Response.json({ error: "pipelineId and rowId are required" }, { status: 400 });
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
		if (body.unfork) {
			const result = await unforkPipelineRowInDb({
				supabase,
				pipelineId: body.pipelineId,
				groupId: body.groupId,
				rowId: body.rowId,
			});
			return Response.json({ ok: true, rowId: result.rowId });
		}
		const result = await forkPipelineRowInDb({
			supabase,
			userId,
			pipelineId: body.pipelineId,
			groupId: body.groupId,
			rowId: body.rowId,
			ratioId: body.ratioId,
		});
		return Response.json({
			ok: true,
			rowId: result.rowId,
			templatesByRatio: result.templatesByRatio,
			templates: result.templates,
		});
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : String(e) },
			{ status: 400 },
		);
	}
}
