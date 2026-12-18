import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { readJobFollowingRetries } from "@/lib/mcp/retry-chain";
import { getServiceSupabase } from "@/lib/supabase/service";
import { dispatchBrowserJob, type RunningJobHandle } from "@/lib/mcp/relay";
import { McpToolError } from "@/lib/mcp/types";
import { featureGateForRequest } from "@/lib/plan/entitlements-read";
import { ownKeyAnswersTool } from "@/lib/llm/own-keys/job-gate";

/**
 * Clip-ideas cloud offload (first-party).
 *
 * On memory-constrained clients (notably iOS webviews) the in-browser
 * LLM can't reliably load — it OOM-jettisons the web process and white-screens.
 * This route lets such clients offload clip-idea generation to the always-on
 * SaladCloud render worker (which runs a larger GPU model) via the existing
 * `clip_generate_ideas` browser-relay tool, then poll for the result.
 *
 * The worker persists the ideas to external_media_transcripts.clip_analysis_json,
 * so once the job is done the client just refetches /api/external-transcripts.
 *
 * POST /api/clip-ideas/offload
 *   Body: { provider, fileId, maxClips?, sourceVideoUrl?, sourceVideoName? }
 *   (an `experienceId` older clients send is ignored: the page running the job
 *   uses the app's own)
 *   → { available: false }                              (offload not configured)
 *   → { available: true, status: "done", result }       (ran inline, already persisted)
 *   → { available: true, status: "running", jobId }      (poll GET below)
 *
 * GET /api/clip-ideas/offload?jobId=...
 *   → { status: "pending"|"running"|"done"|"error", progress?, result?, error? }
 */

// dispatchBrowserJob may hold the connection until the worker claims the job.
export const maxDuration = 60;

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

function isRunningHandle(v: unknown): v is RunningJobHandle {
	return (
		typeof v === "object" &&
		v !== null &&
		(v as { status?: unknown }).status === "running" &&
		typeof (v as { jobId?: unknown }).jobId === "string"
	);
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	// The account's own AI key answers this work on the server: no box, so no plan is asked for.
	const ownKey = await ownKeyAnswersTool(getServiceSupabase(), userId, "clip_generate_ideas").catch(() => false);
	const upgrade = ownKey ? null : await featureGateForRequest(request, userId, "cloud_compute", "clip-ideas/offload");
	if (upgrade) return upgrade;

	let body: {
		provider?: string;
		fileId?: string;
		maxClips?: number;
		maxClipsBrand?: number;
		minDurationSec?: number;
		maxDurationSec?: number;
		sourceVideoUrl?: string;
		sourceVideoName?: string;
		pipelineId?: string;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	if (!body.provider || !body.fileId) {
		return Response.json(
			{ error: "provider and fileId required" },
			{ status: 400 },
		);
	}

	const args: Record<string, unknown> = {
		provider: body.provider,
		fileId: body.fileId,
		// Force the always-on worker even if this (mobile) tab is "present":
		// the whole point is to NOT run the model in this web process.
		preferContainer: true,
	};
	if (typeof body.maxClips === "number") args.maxClips = body.maxClips;
	if (typeof body.maxClipsBrand === "number") {
		args.maxClipsBrand = body.maxClipsBrand;
	}
	if (typeof body.minDurationSec === "number") args.minDurationSec = body.minDurationSec;
	if (typeof body.maxDurationSec === "number") args.maxDurationSec = body.maxDurationSec;
	if (body.sourceVideoUrl) args.sourceVideoUrl = body.sourceVideoUrl;
	if (body.sourceVideoName) args.sourceVideoName = body.sourceVideoName;
	if (body.pipelineId) args.pipelineId = body.pipelineId;

	try {
		const outcome = await dispatchBrowserJob({
			userId,
			tool: "clip_generate_ideas",
			args,
			// Hand back a poll handle quickly rather than holding the request for
			// the whole (multi-minute) generation.
			handoff: true,
		});

		if (isRunningHandle(outcome)) {
			return Response.json({
				available: true,
				status: "running",
				jobId: outcome.jobId,
				progress: outcome.progress ?? null,
			});
		}

		// Ran inline and finished fast — ideas are already persisted.
		return Response.json({ available: true, status: "done", result: outcome });
	} catch (err) {
		if (err instanceof McpToolError) {
			// 503 = nothing could run it. Let the client fall back to heuristic.
			if (err.status === 503) return Response.json({ available: false });
			return Response.json({ error: err.message }, { status: err.status });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Offload failed" },
			{ status: 500 },
		);
	}
}

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const jobId = request.nextUrl.searchParams.get("jobId");
	if (!jobId) {
		return Response.json({ error: "jobId required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	// A retried job reports the retry, and `jobId` tells the client to switch.
	const {
		jobId: reportedJobId,
		row: data,
		error,
	} = await readJobFollowingRetries<{
		status: string;
		progress: unknown;
		result: unknown;
		error: string | null;
	}>(supabase, jobId, userId, "status, progress, result, error");
	if (error) return Response.json({ error }, { status: 500 });
	if (!data) return Response.json({ error: "Job not found" }, { status: 404 });

	return Response.json({
		jobId: reportedJobId,
		status: data.status,
		progress: data.progress ?? null,
		result: data.result ?? null,
		error: data.error ?? null,
	});
}
