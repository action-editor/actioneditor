import type { AppRequest } from "@/src/web/http";
import { isContainerFallbackEnabled } from "@/lib/mcp/fallback-policy";
import { dispatchBrowserJob, type RunningJobHandle } from "@/lib/mcp/relay";
import { McpToolError } from "@/lib/mcp/types";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { featureGateForRequest } from "@/lib/plan/entitlements-read";
import { hasOwnCloud } from "@/lib/fleet/own-cloud";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Editor export offload — render a size this device's encoder cannot write.
 *
 * `getEncodeCeiling` tells the export dialog which resolutions the machine in
 * front of us can really encode. Anything above that used to be accepted and
 * then quietly rescaled by the engine; now the picker labels it as a queued
 * render and sends it here, onto the same ladder every other browser job uses:
 * a `browser-editor` render box.
 *
 * It dispatches `template_render_video`, NOT `editor_export_video`. The latter
 * renders whatever is in the live project store of the tab that executes it, so
 * a render box — whose store is empty — would export an empty timeline.
 * `template_render_video` reloads the template from the database, which is why
 * the caller has to save before enqueuing.
 *
 * POST /api/editor/export/offload
 *   Body: { templateId, width?, height?, outputQuality?, format?, codec?,
 *           frameRate?, videoBitrate?, audioBitrate?, uncompressedSoundBits?,
 *           pipelineId?, title?, addToReviewQueue? }
 *   (an `experienceId` older clients send is ignored)
 *   → { available: false }                           (no render box configured)
 *   → { available: true, status: "running", jobId }   (poll /api/mcp/jobs/:jobId)
 *   → { available: true, status: "done", result }     (finished inside the hold)
 *
 * The person's own machine first: with a Hugging Face Space (or RunPod / Modal
 * machine) connected, the relay holds the render for it and wakes it
 * (holdForOwnCloud in lib/fleet/own-cloud.ts). That costs us nothing, so it is
 * not behind the plan's cloud gate or our own render boxes' switch.
 */

// dispatchBrowserJob may hold the connection until a box claims the job.
export const maxDuration = 60;

function isRunningHandle(v: unknown): v is RunningJobHandle {
	return (
		typeof v === "object" &&
		v !== null &&
		(v as { status?: unknown }).status === "running" &&
		typeof (v as { jobId?: unknown }).jobId === "string"
	);
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	const ownMachine = await hasOwnCloud(getServiceSupabase(), userId).catch(() => false);
	if (!ownMachine) {
		const upgrade = await featureGateForRequest(request, userId, "cloud_compute", "editor/export/offload");
		if (upgrade) return upgrade;

		// Without a configured render box there is nowhere to offload to, and the
		// only browser session is the tab that already said it cannot encode this
		// size. Say so plainly so the client can keep the export local (downscaled)
		// rather than show a queue that will never move.
		if (!isContainerFallbackEnabled()) {
			return Response.json({ available: false });
		}
	}

	let body: {
		templateId?: string;
		width?: number;
		height?: number;
		outputQuality?: string;
		format?: string;
		codec?: string;
		frameRate?: number;
		videoBitrate?: number;
		audioBitrate?: number;
		uncompressedSoundBits?: number;
		pipelineId?: string;
		title?: string;
		addToReviewQueue?: boolean;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	if (!body.templateId) {
		return Response.json({ error: "templateId required" }, { status: 400 });
	}

	const args: Record<string, unknown> = {
		templateId: body.templateId,
		// The point of this route is to NOT encode in the calling tab: it already
		// probed its encoder and came up short.
		preferContainer: true,
		// preferContainer alone still lets the tab claim it when no box is up.
		__workerOnly: true,
	};
	if (typeof body.width === "number") args.width = body.width;
	if (typeof body.height === "number") args.height = body.height;
	if (body.outputQuality) args.outputQuality = body.outputQuality;
	if (body.format) args.format = body.format;
	if (body.codec) args.codec = body.codec;
	if (typeof body.frameRate === "number") args.frameRate = body.frameRate;
	if (typeof body.videoBitrate === "number") args.videoBitrate = body.videoBitrate;
	if (typeof body.audioBitrate === "number") args.audioBitrate = body.audioBitrate;
	if (typeof body.uncompressedSoundBits === "number") args.uncompressedSoundBits = body.uncompressedSoundBits;
	if (body.pipelineId) args.pipelineId = body.pipelineId;
	if (body.title) args.title = body.title;
	// A one-off export from the Export menu is not a pipeline deliverable, so it
	// does not belong in the review queue unless the caller asks for it.
	args.addToReviewQueue = body.addToReviewQueue === true;

	try {
		const outcome = await dispatchBrowserJob({
			userId,
			tool: "template_render_video",
			args,
			// A full render is minutes long. Hand back a poll handle as soon as a
			// box claims it instead of holding the request open.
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
			// 503 means nothing could run it — same answer as "not configured",
			// so the client falls back to a local downscaled export.
			if (err.status === 503) return Response.json({ available: false });
			return Response.json({ error: err.message }, { status: err.status });
		}
		return Response.json(
			{ error: err instanceof Error ? err.message : "Offload failed" },
			{ status: 500 },
		);
	}
}
