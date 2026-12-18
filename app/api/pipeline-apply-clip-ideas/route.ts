import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import { applyClipIdeasToPipeline } from "@/lib/pipeline/agent/apply-clip-ideas";
import type { ClipIdeaForGroup } from "@/lib/bulk-generate/idea-template-groups";
import { getServiceSupabase } from "@/lib/supabase/service";

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function ideasFromBody(raw: unknown): ClipIdeaForGroup[] {
	if (!Array.isArray(raw)) return [];
	const out: ClipIdeaForGroup[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const r = item as Record<string, unknown>;
		const fileId = typeof r.fileId === "string" ? r.fileId.trim() : "";
		if (!fileId) continue;
		out.push({
			fileId,
			provider: typeof r.provider === "string" ? r.provider : undefined,
			sourceName: typeof r.sourceName === "string" ? r.sourceName : undefined,
			sourceUrl: typeof r.sourceUrl === "string" ? r.sourceUrl : undefined,
			sourceId: typeof r.sourceId === "string" ? r.sourceId : undefined,
			startSec: Number(r.startSec) || 0,
			endSec: Number(r.endSec) || 0,
			title: typeof r.title === "string" ? r.title : undefined,
			text: typeof r.text === "string" ? r.text : undefined,
			isFullVideo: r.isFullVideo === true,
		});
	}
	return out;
}

/**
 * Persist locally detected clip ideas as template groups, compose empty wraps,
 * and enqueue generate_run — same as a finished clip_generate_ideas job.
 */
export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { pipelineId?: string; ideas?: unknown; force?: boolean };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const pipelineId = (body.pipelineId ?? "").trim();
	if (!pipelineId) {
		return Response.json({ error: "pipelineId required" }, { status: 400 });
	}
	const ideas = ideasFromBody(body.ideas);
	if (ideas.length === 0) {
		return Response.json({ error: "ideas required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	try {
		await assertPipelineAccess(supabase, pipelineId, userId, "editor");
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}

	const out = await applyClipIdeasToPipeline({
		supabase,
		pipelineId,
		userId,
		ideas,
		force: body.force === true,
		enqueueGenerate: true,
	});
	return Response.json({
		ok: true,
		ready: out.ready,
		generateJobId: out.generateJobId,
		groupCount: out.bulkGenerate.groups?.length,
	});
}
