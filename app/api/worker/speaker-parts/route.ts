import type { AppRequest } from "@/src/web/http";
import { authenticateWorker } from "@/lib/fleet/worker-auth";
import { workerJobAccess } from "@/lib/fleet/worker-job-access";
import { jobHoldingFile } from "@/lib/source/vision/persist";
import { momentsResumeSince } from "@/lib/source/vision/reindex";
import { loadSpeakerParts, SPEAKER_PART_TOOL } from "@/lib/source/vision/speaker-parts";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 30;

/**
 * GET /api/worker/speaker-parts?jobId=…&instanceId=…&provider=…&fileId=…
 * Authorization: Bearer <the box's control token>
 *
 * What an earlier run of a who-is-talking pass saved for a file a box's job
 * holds: the people counted and each separated piece of its sound, so the
 * box resumes inside the file (workers/ai-image-video/src/vision-dispatch.mjs). The
 * job must be a pending or running `source_index_speakers` job that holds
 * the file, is not another machine's and is a job this machine may serve
 * (worker-job-access.ts). A reindex reads only the parts it
 * wrote itself. The box saves parts through the job PATCH (`speakerPart`).
 *
 * 200 { ok: true, parts: { people, chunks } }; 400 without jobId, provider or
 * fileId; 401 without a valid token; 404 no such job; 409 a job that may not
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
	if (!jobId || !provider || !fileId) {
		return Response.json({ error: "jobId, provider and fileId required" }, { status: 400 });
	}
	const { data: job } = await supabase
		.from("mcp_jobs")
		.select("user_id, tool, args, status, instance_id, created_at")
		.eq("id", jobId)
		.maybeSingle();
	if (!job) return Response.json({ ok: false, error: "job not found" }, { status: 404 });
	// Only a job this machine may serve: a user's own machine reads only its owner's files.
	if (workerJobAccess(who, job) !== "ok") {
		return Response.json({ ok: false, error: "this machine may not read that job" }, { status: 403 });
	}
	const refused =
		job.status !== "pending" && job.status !== "running"
			? "the job is not running"
			: job.tool !== SPEAKER_PART_TOOL
				? "the job is not a speakers pass"
				: !jobHoldingFile([job], provider, fileId, SPEAKER_PART_TOOL)
					? "the job does not hold this file"
					: null;
	const heldBy = typeof job.instance_id === "string" ? job.instance_id.trim() : "";
	const caller = who.instanceId ?? "";
	if (refused || (heldBy && caller && heldBy !== caller)) {
		return Response.json({ ok: false, error: refused ?? "another machine holds the job" }, { status: 409 });
	}
	try {
		const parts = await loadSpeakerParts(supabase, { provider, fileId, createdSince: momentsResumeSince(job) });
		return Response.json({ ok: true, parts });
	} catch (e) {
		console.warn("[worker/speaker-parts] read failed", e);
		return Response.json({ ok: false, error: "speaker parts read failed" }, { status: 500 });
	}
}
