import type { AppRequest } from "@/src/web/http";
import { authenticateWorker } from "@/lib/fleet/worker-auth";
import { workerJobAccess } from "@/lib/fleet/worker-job-access";
import { listMoments, workerMomentsRefusal } from "@/lib/source/vision/moments";
import { momentsResumeSince } from "@/lib/source/vision/reindex";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 30;

/**
 * GET /api/worker/moments?jobId=…&instanceId=…&provider=…&fileId=…&model=…
 * Authorization: Bearer <the box's control token>
 *
 * The moments already saved for a file a box's job holds, so a scene
 * timeline on a library file (media_understand with `file`) or a moments
 * pass (source_index_moments) resumes where an earlier run stopped
 * (workers/ai-image-video/src/moments.mjs existingMomentFrames). The job must be
 * pending or running, hold the file, and not be another machine's
 * (workerMomentsRefusal), and be a job this machine may serve
 * (worker-job-access.ts). `model` narrows to one model's moments.
 *
 * 200 { ok: true, moments: MomentRow[] } (time order); 400 without jobId,
 * provider or fileId; 401 without a valid token; 403 another user's job on a
 * machine that may not serve them; 404 no such job; 409 a job that may not
 * read this file.
 */
export async function GET(req: AppRequest) {
	const supabase = getServiceSupabase();
	const who = await authenticateWorker(req, supabase);
	if (!who) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}
	const params = req.nextUrl.searchParams;
	const jobId = (params.get("jobId") ?? "").trim();
	const provider = (params.get("provider") ?? "").trim();
	const fileId = (params.get("fileId") ?? "").trim();
	const model = (params.get("model") ?? "").trim();
	if (!jobId || !provider || !fileId) {
		return Response.json({ error: "jobId, provider and fileId required" }, { status: 400 });
	}
	const { data: job } = await supabase
		.from("mcp_jobs")
		.select("user_id, tool, args, status, instance_id, created_at")
		.eq("id", jobId)
		.maybeSingle();
	const refused = workerMomentsRefusal(job, {
		provider,
		fileId,
		instanceId: who.instanceId,
	});
	if (refused) return Response.json({ ok: false, error: refused.error }, { status: refused.status });
	// Only a job this machine may serve: a user's own machine reads only its owner's files.
	if (job && workerJobAccess(who, job) !== "ok") {
		return Response.json({ ok: false, error: "this machine may not read that job" }, { status: 403 });
	}
	try {
		const since = momentsResumeSince(job);
		const moments = await listMoments(supabase, {
			provider,
			fileId,
			...(model ? { model } : {}),
			...(since ? { createdSince: since } : {}),
		});
		return Response.json({ ok: true, moments });
	} catch (e) {
		console.warn("[worker/moments] read failed", e);
		return Response.json({ ok: false, error: "moments read failed" }, { status: 500 });
	}
}
