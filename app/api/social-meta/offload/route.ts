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
 * Social-copy offload. A tab whose content-writing model is under 3B posts
 * the same prompt here. The job goes to Qwen 3.5 9B on the image editor.
 *
 * POST /api/social-meta/offload
 * GET  /api/social-meta/offload?jobId=...
 */

export const maxDuration = 60;

/** The options the tab's generateSocialMeta takes (packages/actioneditor-editor/services/mcp-relay-handlers.ts). */
const SOCIAL_META_ARG_KEYS = [
	"queueItemId",
	"platforms",
	"transcript",
	"durationSec",
	"sourceName",
	"suggestedPlatform",
	"clipTitle",
	"versionsPerPlatform",
	"aiSettings",
	"requiredTextRules",
	"targetPlatforms",
	"brandCopy",
	"agentCta",
	"claimTone",
	"visual",
	"aspectRatio",
	"grounding",
] as const;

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
	const ownKey = await ownKeyAnswersTool(getServiceSupabase(), userId, "generate_social_meta").catch(() => false);
	const upgrade = ownKey ? null : await featureGateForRequest(request, userId, "cloud_compute", "social-meta/offload");
	if (upgrade) return upgrade;

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const transcript = typeof body.transcript === "string" ? body.transcript : "";
	const queueItemId = typeof body.queueItemId === "string" ? body.queueItemId : "";
	if (!transcript.trim() && !queueItemId) {
		return Response.json({ error: "transcript or queueItemId required" }, { status: 400 });
	}

	// Only what generate_social_meta reads: internal flags (`__workerOnly`,
	// `__trial`, `instanceId`) must not be settable from a request body.
	const args: Record<string, unknown> = {
		inline: queueItemId ? body.inline === true : true,
		preferContainer: true,
	};
	for (const key of SOCIAL_META_ARG_KEYS) {
		if (body[key] !== undefined) args[key] = body[key];
	}

	try {
		const outcome = await dispatchBrowserJob({
			userId,
			tool: "generate_social_meta",
			args,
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
		return Response.json({ available: true, status: "done", result: outcome });
	} catch (err) {
		if (err instanceof McpToolError) {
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
