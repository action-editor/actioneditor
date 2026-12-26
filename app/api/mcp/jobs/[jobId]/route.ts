import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { deleteOwnedMcpJobs } from "@/lib/mcp/job-delete";
import { isJobStage, progressForStatus } from "@/lib/mcp/job-progress";
import { readJobFollowingRetries, runsAgainSoon } from "@/lib/mcp/retry-chain";
import { progressWithVisionWait } from "@/lib/mcp/vision-wait-progress";
import { getServiceSupabase } from "@/lib/supabase/service";
import { hasExternalStamp } from "@/lib/generators/external-marker";
import {
	readHostJobFollowingRetries,
	hostCloudResponse,
	hostJobVisible,
	hostSessionForRead,
} from "@/integrations/hosts";

/**
 * GET /api/mcp/jobs/[jobId]
 * Signed-in user polls one of their own jobs (progress + result).
 *
 * With the host session header (integrations/hosts/cloud-gate.ts) the
 * cookie is not read: the session sees only jobs it started (billing
 * account's row tagged with its site and host user); any other job,
 * the account owner's included, is 404. A header that does not verify is 401.
 */

export async function GET(
	request: AppRequest,
	{ params }: { params: Promise<{ jobId: string }> },
) {
	const wp = await hostSessionForRead(request);
	if (wp && !wp.ok) return hostCloudResponse(wp);
	const userId = wp
		? wp.session.billingUserId
		: readSessionCookie((await cookies()).get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { jobId } = await params;
	if (!jobId) return Response.json({ error: "jobId required" }, { status: 400 });

	const supabase = getServiceSupabase();
	type JobRow = {
		id: string;
		tool: string;
		status: string;
		progress: unknown;
		args: unknown;
		user_id: string;
		result: unknown;
		error: string | null;
		created_at: string;
		updated_at: string;
		started_at: string | null;
		finished_at: string | null;
		attempts: number | null;
		instance_id: string | null;
	};
	const columns =
		"id, tool, status, progress, args, user_id, result, error, created_at, updated_at, started_at, finished_at, attempts, instance_id";
	// A retried job reports the retry; `jobId` below tells the client to switch.
	const read = () =>
		wp
			? readHostJobFollowingRetries<JobRow>(supabase, jobId, wp.session, columns)
			: readJobFollowingRetries<JobRow>(supabase, jobId, userId, columns);
	const first = await read();
	if (first.error) return Response.json({ error: first.error }, { status: 500 });
	if (!first.row) return Response.json({ error: "Not found" }, { status: 404 });
	let data = first.row;
	// A job on the person's own AI account: this read asks the vendor where it stands (at most
	// every ten seconds), so the file shows without waiting for the recovery poll.
	if (data.status === "running" && hasExternalStamp(data.args)) {
		try {
			const { settleExternalJob, EXTERNAL_STATUS_SETTLE_MS } = await import("@/lib/generators/external-job");
			const outcome = await settleExternalJob(supabase, data.id, { minIntervalMs: EXTERNAL_STATUS_SETTLE_MS });
			if (outcome !== "still_running") {
				const again = await read();
				if (again.row) data = again.row;
			}
		} catch (e) {
			console.warn("[mcp] external job not settled on read", data.id, e instanceof Error ? e.message : e);
		}
	}

	// A finished row never shows its last running stamp (settledJobProgress).
	const shown = await progressWithVisionWait(supabase, data, progressForStatus(data.status, data.progress));
	const progress =
		shown && typeof shown === "object" && !Array.isArray(shown) ? (shown as Record<string, unknown>) : null;
	const pct =
		typeof progress?.progress === "number" && Number.isFinite(progress.progress)
			? progress.progress
			: null;
	const done = data.status === "done";
	const failed = data.status === "error";
	const result =
		data.result && typeof data.result === "object" && !Array.isArray(data.result)
			? (data.result as Record<string, unknown>)
			: null;
	const value =
		typeof progress?.value === "number" && Number.isFinite(progress.value)
			? progress.value
			: null;
	const max =
		typeof progress?.max === "number" && Number.isFinite(progress.max) ? progress.max : null;

	return Response.json({
		jobId: data.id,
		tool: data.tool,
		status: data.status,
		done,
		failed,
		// About to be run once more under a new id: a poller waits for that job (lib/job/poll.ts jobIsOver).
		retrying: runsAgainSoon(data),
		progress: pct,
		message: typeof progress?.message === "string" ? progress.message : null,
		phase: typeof progress?.phase === "string" ? progress.phase : null,
		stage: isJobStage(progress?.stage) ? progress.stage : null,
		source: typeof progress?.source === "string" ? progress.source : null,
		value,
		max,
		// A Street Interview's voices and clips so far, by url.
		parts: Array.isArray(progress?.parts) ? progress.parts : null,
		error: data.error,
		result,
		url: typeof result?.url === "string" ? result.url : null,
		captionsUrl: typeof result?.captionsUrl === "string" ? result.captionsUrl : null,
		glbUrl: typeof result?.glbUrl === "string" ? result.glbUrl : null,
		objectId: typeof result?.objectId === "string" ? result.objectId : null,
		mediaId: typeof result?.mediaId === "string" ? result.mediaId : null,
		createdAt: data.created_at,
		startedAt: data.started_at,
		updatedAt: data.updated_at,
		finishedAt: data.finished_at,
	});
}

/**
 * DELETE /api/mcp/jobs/[jobId]
 * Cancel a pending, running, or paused job the signed-in user owns.
 * `cascade=1` (default) also cancels inferred dependents.
 * A host session cancels only a job it started, and never cascades
 * (the inferred dependents may be the account owner's own jobs).
 */
export async function DELETE(
	request: AppRequest,
	{ params }: { params: Promise<{ jobId: string }> },
) {
	const wp = await hostSessionForRead(request);
	if (wp && !wp.ok) return hostCloudResponse(wp);
	const userId = wp
		? wp.session.billingUserId
		: readSessionCookie((await cookies()).get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { jobId } = await params;
	if (!jobId) return Response.json({ error: "jobId required" }, { status: 400 });
	const cascadeParam = request.nextUrl.searchParams.get("cascade");
	const cascade = !wp && cascadeParam !== "0" && cascadeParam !== "false";

	try {
		if (wp) {
			const seen = await hostJobVisible(getServiceSupabase(), jobId, wp.session);
			if (seen.error) return Response.json({ error: seen.error }, { status: 500 });
			if (!seen.visible) {
				return Response.json(
					{ error: "Job not found, not yours, or already finished" },
					{ status: 404 },
				);
			}
		}
		const result = await deleteOwnedMcpJobs(getServiceSupabase(), {
			userId,
			jobId,
			cascade,
		});
		if (!result) {
			return Response.json(
				{ error: "Job not found, not yours, or already finished" },
				{ status: 404 },
			);
		}
		return Response.json(result);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Cancel failed" },
			{ status: 500 },
		);
	}
}
